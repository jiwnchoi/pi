import type {
  AgentBeforeSettleEvent,
  CompactionResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type CachedCompactionPluginConfig,
  loadPluginConfig,
  resolveCompactionConfig,
} from "../lib/config.ts";
import { type CompactionPreparation, prepareBackgroundCompaction } from "../lib/preparation.ts";
import {
  BASE_RETRY_DELAY_MS,
  type ProviderPrefixSnapshot,
  captureProviderPrefix,
  summarize,
} from "../lib/summarize.ts";

export type { CachedCompactionPluginConfig } from "../lib/config.ts";

interface BackgroundCompaction {
  controller: AbortController;
  sessionId: string;
  branchIds: string[];
  promise: Promise<CompactionResult | undefined>;
  result?: CompactionResult;
}

export interface CreateCachedCompactionOptions {
  configPath?: string;
  retryDelayMs?: number;
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(undefined);
      },
    );
  });
}

export function createCachedCompaction(options: CreateCachedCompactionOptions = {}) {
  const retryDelayMs = options.retryDelayMs ?? BASE_RETRY_DELAY_MS;

  return function (pi: ExtensionAPI) {
    let background: BackgroundCompaction | undefined;
    let applying = false;
    let awaitingThreshold = false;
    let fallback = false;
    let disposed = false;
    let lastProviderPrefix: ProviderPrefixSnapshot | undefined;

    function reset() {
      background?.controller.abort();
      background = undefined;
      applying = false;
    }

    function isValid(ctx: ExtensionContext) {
      if (!background) return false;
      const branch = ctx.sessionManager.getBranch();
      return (
        background.sessionId === ctx.sessionManager.getSessionId() &&
        background.branchIds.every((id, index) => branch[index]?.id === id) &&
        !branch
          .slice(background.branchIds.length)
          .some((entry) => entry.type === "compaction" || entry.type === "context_edit")
      );
    }

    function takeReady(ctx: ExtensionContext) {
      if (!background) return;
      if (!isValid(ctx)) {
        reset();
        return;
      }
      const result = background.result;
      if (result) reset();
      return result;
    }

    function applyWhenIdle(ctx: ExtensionContext) {
      if (!background?.result || applying || awaitingThreshold || !ctx.isIdle()) return;
      if (!isValid(ctx)) {
        reset();
        return;
      }
      applying = true;
      ctx.compact({
        onError: (error) => {
          if (disposed) return;
          reset();
          fallback = true;
          const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
          ctx.ui.notify(
            `Background compaction could not be applied${detail}; normal compaction will retry.`,
            "warning",
          );
        },
      });
    }

    function startBackground(
      preparation: CompactionPreparation,
      branchEntries: SessionEntry[],
      pluginConfig: CachedCompactionPluginConfig,
      ctx: ExtensionContext,
    ) {
      const controller = new AbortController();
      const job: BackgroundCompaction = {
        controller,
        sessionId: ctx.sessionManager.getSessionId(),
        branchIds: branchEntries.map((entry) => entry.id),
        promise: Promise.resolve(undefined),
      };
      background = job;

      job.promise = summarize(
        preparation,
        branchEntries,
        controller.signal,
        undefined,
        pi,
        pluginConfig,
        ctx,
        retryDelayMs,
        lastProviderPrefix,
      )
        .then((outcome) => {
          if (background !== job || controller.signal.aborted) return undefined;
          if (!isValid(ctx)) {
            reset();
            return undefined;
          }
          if (!outcome.result) {
            reset();
            fallback = true;
            const detail = outcome.error ? ` (${outcome.error})` : "";
            ctx.ui.notify(
              `Background compaction failed${detail}; normal compaction will retry.`,
              "warning",
            );
            return undefined;
          }
          job.result = outcome.result;
          applyWhenIdle(ctx);
          return outcome.result;
        })
        .catch((err) => {
          if (background !== job) return undefined;
          reset();
          fallback = true;
          const detail = err instanceof Error && err.message ? ` (${err.message})` : "";
          ctx.ui.notify(
            `Background compaction failed${detail}; normal compaction will retry.`,
            "warning",
          );
          return undefined;
        });
    }

    function maybeStartBackground(ctx: ExtensionContext) {
      if (background || fallback || disposed || !ctx.model) return;
      const usage = ctx.getContextUsage?.();
      if (!usage || usage.tokens === null || usage.contextWindow <= 0) return;

      const pluginConfig = loadPluginConfig(options.configPath);
      const config = resolveCompactionConfig(
        pi,
        ctx.model,
        usage.contextWindow,
        pluginConfig.triggerRatio,
      );
      if (!config.enabled || config.backgroundThreshold <= 0) return;
      if (usage.tokens <= config.backgroundThreshold) return;

      const branchEntries = ctx.sessionManager.getBranch();
      const preparation = prepareBackgroundCompaction(branchEntries, config, usage.tokens);
      if (!preparation) return;

      startBackground(preparation, branchEntries, pluginConfig, ctx);
    }

    function applyAtBoundary(
      event: Pick<AgentBeforeSettleEvent, "entries">,
      ctx: ExtensionContext,
    ) {
      if (
        event.entries.some((entry) => entry.type === "compaction" || entry.type === "context_edit")
      ) {
        reset();
        return;
      }
      const result = takeReady(ctx);
      if (!result) return;
      return {
        entries: [
          ...event.entries,
          {
            type: "compaction" as const,
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
            usage: result.usage,
            details: result.details,
          },
        ],
      };
    }

    pi.on("session_before_compact", async (event, ctx) => {
      if (applying) {
        const result = takeReady(ctx);
        if (result) return { compaction: result };
        return { cancel: true };
      }

      const pluginConfig = loadPluginConfig(options.configPath);

      if (event.reason !== "threshold") {
        reset();
        fallback = false;
        const outcome = await summarize(
          event.preparation,
          event.branchEntries,
          event.signal,
          event.customInstructions,
          pi,
          pluginConfig,
          ctx,
          retryDelayMs,
          lastProviderPrefix,
        );
        return outcome.result ? { compaction: outcome.result } : undefined;
      }

      if (background && !isValid(ctx)) reset();
      const ready = takeReady(ctx);
      if (ready) return { compaction: ready };

      if (background) {
        const activeJob = background;
        awaitingThreshold = true;
        try {
          await waitWithSignal(activeJob.promise, event.signal);
        } finally {
          awaitingThreshold = false;
        }
        if (event.signal.aborted) return;
        const readyAfterWait = takeReady(ctx);
        if (readyAfterWait) return { compaction: readyAfterWait };
        fallback = false;
        return;
      }

      if (fallback) {
        fallback = false;
        return;
      }

      if (!ctx.model || event.signal.aborted) return;

      const outcome = await summarize(
        event.preparation,
        event.branchEntries,
        event.signal,
        event.customInstructions,
        pi,
        pluginConfig,
        ctx,
        retryDelayMs,
        lastProviderPrefix,
      );
      return outcome.result ? { compaction: outcome.result } : undefined;
    });

    pi.on("before_provider_request", (event, ctx) => {
      if (!ctx.model) return;
      const modelKey = `${ctx.model.provider}/${ctx.model.id}`;
      const captured = captureProviderPrefix(
        event.payload,
        ctx.sessionManager.getSessionId(),
        modelKey,
      );
      if (captured) lastProviderPrefix = captured;
    });
    pi.on("turn_end", (event: TurnEndEvent, ctx) => {
      const applied = applyAtBoundary(event, ctx);
      if (applied) return applied;
      if (
        !event.entries.some(
          (entry) => entry.type === "compaction" || entry.type === "context_edit",
        ) &&
        event.outcome !== "aborted"
      ) {
        maybeStartBackground(ctx);
      }
      return undefined;
    });
    pi.on("agent_before_settle", applyAtBoundary);
    pi.on("agent_settled", (_event, ctx) => applyWhenIdle(ctx));
    pi.on("session_tree", () => {
      reset();
      fallback = false;
      lastProviderPrefix = undefined;
    });
    pi.on("model_select", () => {
      reset();
      fallback = false;
      lastProviderPrefix = undefined;
    });
    pi.on("session_compact", () => {
      reset();
      fallback = false;
    });
    pi.on("session_shutdown", () => {
      disposed = true;
      lastProviderPrefix = undefined;
      reset();
    });
  };
}

export default createCachedCompaction();
