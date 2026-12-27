import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const DEFAULT_RESERVE_TOKENS = 16384;
const DEFAULT_THRESHOLD_PERCENT = 90;
const DEFAULT_KEEP_RECENT_TOKENS = 20000;
const DEFAULT_KEEP_RECENT_PERCENT = 0.05;
const DEFAULT_BACKGROUND_TRIGGER_RATIO = 0.85;

export interface CachedCompactionPluginConfig {
  triggerRatio: number;
  usePromptCache: boolean;
  model?: string;
}

export interface ResolvedCompactionConfig {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundThreshold: number;
}

function getDefaultConfigPath(): string {
  return join(homedir(), ".pi", "agent", "cached-compaction.json");
}

export function loadPluginConfig(
  configPath = getDefaultConfigPath(),
): CachedCompactionPluginConfig {
  const defaults: CachedCompactionPluginConfig = {
    triggerRatio: DEFAULT_BACKGROUND_TRIGGER_RATIO,
    usePromptCache: true,
  };
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const ratio =
      typeof parsed.triggerRatio === "number" && Number.isFinite(parsed.triggerRatio)
        ? Math.min(0.98, Math.max(0.5, parsed.triggerRatio))
        : defaults.triggerRatio;
    const usePromptCache =
      typeof parsed.usePromptCache === "boolean" ? parsed.usePromptCache : defaults.usePromptCache;
    const model =
      typeof parsed.model === "string" && parsed.model.includes("/")
        ? parsed.model.trim()
        : undefined;
    return { triggerRatio: ratio, usePromptCache, model };
  } catch {
    return defaults;
  }
}

export function resolveCompactionConfig(
  pi: ExtensionAPI,
  model: NonNullable<ExtensionContext["model"]>,
  contextWindow: number,
  triggerRatio: number,
): ResolvedCompactionConfig {
  const settings = pi.getSettings?.();
  const compaction = settings?.compaction as
    | {
        enabled?: boolean;
        reserveTokens?: number;
        keepRecentTokens?: number;
        thresholdPercent?: number;
        modelOverrides?: Record<
          string,
          {
            reserveTokens?: number;
            keepRecentTokens?: number;
            thresholdPercent?: number;
          }
        >;
      }
    | undefined;
  const enabled = compaction?.enabled ?? true;
  const modelKey = `${model.provider}/${model.id}`;
  const override = compaction?.modelOverrides?.[modelKey];

  const explicitReserveTokens = override?.reserveTokens ?? compaction?.reserveTokens;
  const reserveTokens = explicitReserveTokens ?? DEFAULT_RESERVE_TOKENS;
  const explicitThresholdPercent = override?.thresholdPercent ?? compaction?.thresholdPercent;
  const thresholdPercent = explicitThresholdPercent ?? DEFAULT_THRESHOLD_PERCENT;
  const keepRecentTokens =
    override?.keepRecentTokens ??
    compaction?.keepRecentTokens ??
    Math.max(DEFAULT_KEEP_RECENT_TOKENS, Math.floor(contextWindow * DEFAULT_KEEP_RECENT_PERCENT));

  const reserveThreshold = contextWindow - reserveTokens;
  const percentThreshold = Math.floor((contextWindow * thresholdPercent) / 100);
  const piThreshold =
    explicitReserveTokens !== undefined && explicitThresholdPercent === undefined
      ? reserveThreshold
      : Math.min(reserveThreshold, percentThreshold);
  const backgroundThreshold = Math.floor(piThreshold * triggerRatio);

  return {
    enabled,
    reserveTokens,
    keepRecentTokens,
    backgroundThreshold,
  };
}
