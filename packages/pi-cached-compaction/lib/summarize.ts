import { type AssistantMessage, type Context, type Tool, uuidv7 } from "@earendil-works/pi-ai";
import type {
  CompactionResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { CachedCompactionPluginConfig } from "./config.ts";
import { type CompactionPreparation, buildCachedPrefixMessages } from "./preparation.ts";

const MIN_SUMMARY_MAX_TOKENS = 4096;
const SUMMARY_WINDOW_RATIO = 0.032;
const MAX_TRANSIENT_RETRIES = 2;
export const BASE_RETRY_DELAY_MS = 1000;

const TRANSIENT_ERROR_PATTERN =
  /\b(429|500|502|503|504|529)\b|overloaded|rate.?limit|timeout|timed out|terminated|socket|econnreset|fetch failed|temporarily unavailable/i;

const CODEX_COMPACTION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Do not call any tools. Respond with the handoff summary text only. Be concise, structured, and focused on helping the next LLM seamlessly continue the work.`;

const SPLIT_TURN_NOTE =
  "\n\nNote: The summarized history ends mid-turn. Preserve the exact current state of the in-progress turn, what has already been tried, and what remains so the next LLM can seamlessly continue from the retained tail.";

export interface SummarizeOutcome {
  result?: CompactionResult;
  error?: string;
  cacheHitPercent?: number;
}

export interface ProviderPrefixSnapshot {
  sessionId: string;
  modelKey: string;
  topTools?: unknown;
  topSystem?: unknown;
  topInstructions?: unknown;
  topToolChoice?: unknown;
  topReasoning?: unknown;
  topInclude?: unknown;
  topInputSystemItem?: unknown;
  topMessagesSystemItem?: unknown;
  configTools?: unknown;
  configSystemInstruction?: unknown;
  configToolConfig?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSystemRoleItem(item: unknown): boolean {
  return isPlainRecord(item) && (item.role === "developer" || item.role === "system");
}

export function captureProviderPrefix(
  payload: unknown,
  sessionId: string,
  modelKey: string,
): ProviderPrefixSnapshot | undefined {
  if (!isPlainRecord(payload)) return undefined;
  const config = isPlainRecord(payload.config) ? payload.config : undefined;
  const snapshot: ProviderPrefixSnapshot = { sessionId, modelKey };
  let captured = false;

  if ("tools" in payload) {
    snapshot.topTools = payload.tools;
    captured = true;
  }
  if ("system" in payload) {
    snapshot.topSystem = payload.system;
    captured = true;
  }
  if ("instructions" in payload) {
    snapshot.topInstructions = payload.instructions;
    captured = true;
  }
  if ("tool_choice" in payload) {
    snapshot.topToolChoice = payload.tool_choice;
    captured = true;
  }
  if ("reasoning" in payload) {
    snapshot.topReasoning = payload.reasoning;
    captured = true;
  }
  if ("include" in payload) {
    snapshot.topInclude = payload.include;
    captured = true;
  }
  if (Array.isArray(payload.input) && isSystemRoleItem(payload.input[0])) {
    snapshot.topInputSystemItem = payload.input[0];
    captured = true;
  }
  if (Array.isArray(payload.messages) && isSystemRoleItem(payload.messages[0])) {
    snapshot.topMessagesSystemItem = payload.messages[0];
    captured = true;
  }
  if (config) {
    if ("tools" in config) {
      snapshot.configTools = config.tools;
      captured = true;
    }
    if ("systemInstruction" in config) {
      snapshot.configSystemInstruction = config.systemInstruction;
      captured = true;
    }
    if ("toolConfig" in config) {
      snapshot.configToolConfig = config.toolConfig;
      captured = true;
    }
  }

  return captured ? snapshot : undefined;
}

export function applyProviderPrefix(
  payload: unknown,
  snapshot: ProviderPrefixSnapshot | undefined,
): unknown {
  if (!snapshot || !isPlainRecord(payload)) return undefined;
  const next: Record<string, unknown> = { ...payload };
  let changed = false;

  if (snapshot.topTools !== undefined && "tools" in next) {
    next.tools = snapshot.topTools;
    changed = true;
  }
  if (snapshot.topSystem !== undefined && "system" in next) {
    next.system = snapshot.topSystem;
    changed = true;
  }
  if (snapshot.topInstructions !== undefined && "instructions" in next) {
    next.instructions = snapshot.topInstructions;
    changed = true;
  }
  if (snapshot.topToolChoice !== undefined) {
    next.tool_choice = snapshot.topToolChoice;
    changed = true;
  }
  if (snapshot.topReasoning !== undefined && !("reasoning" in next)) {
    next.reasoning = snapshot.topReasoning;
    changed = true;
  }
  if (snapshot.topInclude !== undefined && !("include" in next)) {
    next.include = snapshot.topInclude;
    changed = true;
  }
  if (snapshot.topInputSystemItem !== undefined && Array.isArray(next.input)) {
    if (isSystemRoleItem(next.input[0])) {
      next.input = [snapshot.topInputSystemItem, ...next.input.slice(1)];
    } else {
      next.input = [snapshot.topInputSystemItem, ...next.input];
    }
    changed = true;
  }
  if (snapshot.topMessagesSystemItem !== undefined && Array.isArray(next.messages)) {
    if (isSystemRoleItem(next.messages[0])) {
      next.messages = [snapshot.topMessagesSystemItem, ...next.messages.slice(1)];
    } else {
      next.messages = [snapshot.topMessagesSystemItem, ...next.messages];
    }
    changed = true;
  }

  if (isPlainRecord(next.config)) {
    const nextConfig: Record<string, unknown> = { ...next.config };
    let configChanged = false;
    if (snapshot.configTools !== undefined) {
      nextConfig.tools = snapshot.configTools;
      configChanged = true;
    }
    if (snapshot.configSystemInstruction !== undefined) {
      nextConfig.systemInstruction = snapshot.configSystemInstruction;
      configChanged = true;
    }
    if (snapshot.configToolConfig !== undefined) {
      nextConfig.toolConfig = snapshot.configToolConfig;
      configChanged = true;
    }
    if (configChanged) {
      next.config = nextConfig;
      changed = true;
    }
  }

  return changed ? next : undefined;
}

function getActiveToolDefinitions(pi: ExtensionAPI): Tool[] | undefined {
  const activeNames = pi.getActiveTools?.();
  const allTools = pi.getAllTools?.();
  if (!activeNames || !allTools || activeNames.length === 0) return undefined;
  const byName = new Map(allTools.map((tool) => [tool.name, tool]));
  const definitions: Tool[] = [];
  for (const name of activeNames) {
    const info = byName.get(name);
    if (info) {
      definitions.push({
        name: info.name,
        description: info.description,
        parameters: info.parameters,
      });
    }
  }
  return definitions.length > 0 ? definitions : undefined;
}

function computeSummaryMaxTokens(
  reserveTokens: number,
  model: NonNullable<ExtensionContext["model"]>,
): number {
  const windowShare =
    model.contextWindow > 0 ? Math.floor(model.contextWindow * SUMMARY_WINDOW_RATIO) : 0;
  const desired = Math.max(Math.floor(0.8 * reserveTokens), MIN_SUMMARY_MAX_TOKENS, windowShare);
  return model.maxTokens > 0 ? Math.min(desired, model.maxTokens) : desired;
}

function isTransientError(message: string | undefined): boolean {
  return typeof message === "string" && TRANSIENT_ERROR_PATTERN.test(message);
}

function sleepWithSignal(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function computeCacheHitPercent(response: AssistantMessage): number | undefined {
  const usage = response.usage;
  if (!usage) return undefined;
  const totalInput = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (totalInput <= 0 || !usage.cacheRead) return undefined;
  return Math.round((usage.cacheRead / totalInput) * 100);
}

function buildInstructionPrompt(
  isSplitTurn: boolean,
  customInstructions: string | undefined,
): string {
  const splitNote = isSplitTurn ? SPLIT_TURN_NOTE : "";
  const extraFocus = customInstructions
    ? `\n\nAdditional user-provided focus:\n${customInstructions}`
    : "";
  return `${CODEX_COMPACTION_PROMPT}${splitNote}${extraFocus}`;
}

function buildSerializedPrompt(
  preparation: CompactionPreparation,
  customInstructions: string | undefined,
): string {
  const previousSummary = preparation.previousSummary
    ? `<previous-summary>\n${preparation.previousSummary}\n</previous-summary>\n\n`
    : "";
  const historyBlock =
    preparation.messagesToSummarize.length > 0
      ? `<conversation>\n${serializeConversation(convertToLlm(preparation.messagesToSummarize))}\n</conversation>\n\n`
      : "";
  const prefixBlock =
    preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0
      ? `<in-progress-turn-prefix>\n${serializeConversation(convertToLlm(preparation.turnPrefixMessages))}\n</in-progress-turn-prefix>\n\n`
      : preparation.turnPrefixMessages.length > 0
        ? `<conversation>\n${serializeConversation(convertToLlm(preparation.turnPrefixMessages))}\n</conversation>\n\n`
        : "";
  return `${previousSummary}${historyBlock}${prefixBlock}${buildInstructionPrompt(preparation.isSplitTurn, customInstructions)}`;
}

async function completeWithRecovery(
  model: NonNullable<ExtensionContext["model"]>,
  context: Context,
  baseOptions: {
    maxTokens: number;
    signal: AbortSignal;
    cacheRetention: "none" | "short" | "long";
    sessionId: string;
    reasoning?: ExtensionContext["thinkingLevel"];
    onPayload?: (payload: unknown) => unknown;
  },
  ctx: ExtensionContext,
  retryDelayMs = BASE_RETRY_DELAY_MS,
): Promise<{ response?: AssistantMessage; error?: string }> {
  const runOnce = async (
    options: typeof baseOptions,
  ): Promise<{ response?: AssistantMessage; error?: string }> => {
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      if (options.signal.aborted) return { error: "aborted" };
      try {
        const response = await ctx.modelRegistry.complete(model, context, options);
        if (response.stopReason === "aborted") {
          return { response, error: "aborted" };
        }
        if (response.stopReason === "error") {
          const message = response.errorMessage ?? "provider error";
          if (attempt < MAX_TRANSIENT_RETRIES && isTransientError(message)) {
            const waited = await sleepWithSignal(retryDelayMs * (attempt + 1), options.signal);
            if (!waited) return { error: "aborted" };
            continue;
          }
          return { response, error: message };
        }
        return { response };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (options.signal.aborted) return { error: "aborted" };
        if (attempt < MAX_TRANSIENT_RETRIES && isTransientError(message)) {
          const waited = await sleepWithSignal(retryDelayMs * (attempt + 1), options.signal);
          if (!waited) return { error: "aborted" };
          continue;
        }
        return { error: message };
      }
    }
    return { error: "exhausted retries" };
  };

  let attemptResult = await runOnce(baseOptions);

  if (attemptResult.response?.stopReason === "length" && baseOptions.reasoning !== "off") {
    attemptResult = await runOnce({ ...baseOptions, reasoning: "off" });
  }

  if (attemptResult.response?.stopReason === "length" && model.maxTokens > baseOptions.maxTokens) {
    attemptResult = await runOnce({
      ...baseOptions,
      reasoning: "off",
      maxTokens: model.maxTokens,
    });
  }

  return attemptResult;
}

function resolveSummaryModel(
  pluginConfig: CachedCompactionPluginConfig,
  ctx: ExtensionContext,
): { model: ExtensionContext["model"]; isSameAsSession: boolean } {
  if (pluginConfig.model && ctx.modelRegistry.find) {
    const slashIndex = pluginConfig.model.indexOf("/");
    const provider = pluginConfig.model.slice(0, slashIndex);
    const modelId = pluginConfig.model.slice(slashIndex + 1);
    const configured = ctx.modelRegistry.find(provider, modelId);
    if (configured) {
      const isSameAsSession =
        ctx.model !== undefined &&
        configured.provider === ctx.model.provider &&
        configured.id === ctx.model.id;
      return { model: configured, isSameAsSession };
    }
  }
  return { model: ctx.model, isSameAsSession: true };
}

function finalizeCompactionResult(
  response: AssistantMessage,
  preparation: CompactionPreparation,
): SummarizeOutcome {
  if (response.stopReason === "error" || response.stopReason === "aborted") {
    return { error: response.errorMessage ?? response.stopReason };
  }
  if (response.stopReason === "length") {
    return { error: "summary truncated at maxTokens" };
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    return { error: "model attempted tool call during compaction" };
  }

  const summary = response.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();

  if (!summary) return { error: "empty summary" };

  const modifiedFiles = [
    ...new Set([...preparation.fileOps.written, ...preparation.fileOps.edited]),
  ].sort();
  const modified = new Set(modifiedFiles);
  const readFiles = [...preparation.fileOps.read].filter((path) => !modified.has(path)).sort();
  let summaryWithFiles = summary;
  if (readFiles.length > 0) {
    summaryWithFiles += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
  }
  if (modifiedFiles.length > 0) {
    summaryWithFiles += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
  }

  return {
    result: {
      summary: summaryWithFiles,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage: response.usage,
      details: { readFiles, modifiedFiles },
    },
    cacheHitPercent: computeCacheHitPercent(response),
  };
}

export async function summarize(
  preparation: CompactionPreparation,
  branchEntries: SessionEntry[],
  signal: AbortSignal,
  customInstructions: string | undefined,
  pi: ExtensionAPI,
  pluginConfig: CachedCompactionPluginConfig,
  ctx: ExtensionContext,
  retryDelayMs = BASE_RETRY_DELAY_MS,
  providerPrefix?: ProviderPrefixSnapshot,
): Promise<SummarizeOutcome> {
  const { model, isSameAsSession } = resolveSummaryModel(pluginConfig, ctx);
  if (!model) return { error: "no active model" };

  const maxTokens = computeSummaryMaxTokens(preparation.settings.reserveTokens, model);

  if (pluginConfig.usePromptCache && isSameAsSession) {
    const prefixMessages = buildCachedPrefixMessages(branchEntries, preparation.firstKeptEntryId);
    if (prefixMessages) {
      const systemPrompt = ctx.getSystemPrompt?.();
      const tools = getActiveToolDefinitions(pi);
      const sessionId = ctx.sessionManager.getSessionId();
      const modelKey = `${model.provider}/${model.id}`;
      const matchingPrefix =
        providerPrefix &&
        providerPrefix.sessionId === sessionId &&
        providerPrefix.modelKey === modelKey
          ? providerPrefix
          : undefined;
      const cachedContext: Context = {
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(tools ? { tools } : {}),
        messages: [
          ...prefixMessages,
          {
            role: "user",
            content: [
              {
                type: "text",
                text: buildInstructionPrompt(preparation.isSplitTurn, customInstructions),
              },
            ],
            timestamp: Date.now(),
          },
        ],
      };

      const cachedAttempt = await completeWithRecovery(
        model,
        cachedContext,
        {
          maxTokens,
          signal,
          cacheRetention: "short",
          sessionId,
          ...(ctx.thinkingLevel ? { reasoning: ctx.thinkingLevel } : {}),
          ...(matchingPrefix
            ? {
                onPayload: (payload: unknown) => applyProviderPrefix(payload, matchingPrefix),
              }
            : {}),
        },
        ctx,
        retryDelayMs,
      );

      if (signal.aborted) return { error: "aborted" };
      if (cachedAttempt.response) {
        const finalized = finalizeCompactionResult(cachedAttempt.response, preparation);
        if (finalized.result) return finalized;
      }
    }
  }

  const serializedContext: Context = {
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: buildSerializedPrompt(preparation, customInstructions) }],
        timestamp: Date.now(),
      },
    ],
  };

  const fallbackAttempt = await completeWithRecovery(
    model,
    serializedContext,
    {
      maxTokens,
      signal,
      cacheRetention: "none",
      sessionId: uuidv7(),
    },
    ctx,
    retryDelayMs,
  );

  if (signal.aborted) return { error: "aborted" };
  if (!fallbackAttempt.response) {
    return { error: fallbackAttempt.error ?? "compaction request failed" };
  }

  return finalizeCompactionResult(fallbackAttempt.response, preparation);
}
