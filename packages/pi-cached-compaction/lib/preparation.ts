import type { Message } from "@earendil-works/pi-ai";
import type { SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionProjection,
  convertToLlm,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";
import type { ResolvedCompactionConfig } from "./config.ts";

export type CompactionPreparation = SessionBeforeCompactEvent["preparation"];
export type ProjectedMessage = CompactionPreparation["messagesToSummarize"][number];

function isCutPointMessage(message: ProjectedMessage): boolean {
  switch (message.role) {
    case "user":
    case "assistant":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "toolResult":
      return false;
    default:
      return false;
  }
}

function isTurnStartMessage(message: ProjectedMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "assistant":
    case "toolResult":
      return false;
    default:
      return false;
  }
}

function extractFileOpsFromMessage(
  message: ProjectedMessage,
  fileOps: CompactionPreparation["fileOps"],
): void {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (block.type !== "toolCall") continue;
    const args = block.arguments as Record<string, unknown> | undefined;
    const filePath = typeof args?.path === "string" ? args.path : undefined;
    if (!filePath) continue;
    if (block.name === "read") {
      fileOps.read.add(filePath);
    } else if (block.name === "write") {
      fileOps.written.add(filePath);
    } else if (block.name === "edit") {
      fileOps.edited.add(filePath);
    }
  }
}

function hasDanglingToolCall(messages: Message[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return false;
  return last.content.some((block) => block.type === "toolCall");
}

export function buildCachedPrefixMessages(
  branchEntries: SessionEntry[],
  firstKeptEntryId: string,
): Message[] | undefined {
  const projection = buildSessionProjection(branchEntries);
  const cutIndex = projection.entries.findIndex(
    (entry) => entry.sourceEntry.id === firstKeptEntryId,
  );
  if (cutIndex <= 0) return undefined;
  const prefixAgentMessages = projection.entries
    .slice(0, cutIndex)
    .flatMap((entry) => entry.messages);
  if (prefixAgentMessages.length === 0) return undefined;
  const llmMessages = convertToLlm(prefixAgentMessages);
  if (llmMessages.length === 0 || hasDanglingToolCall(llmMessages)) return undefined;
  return llmMessages;
}

export function prepareBackgroundCompaction(
  branchEntries: SessionEntry[],
  config: ResolvedCompactionConfig,
  tokensBefore: number,
): CompactionPreparation | undefined {
  if (branchEntries.length > 0 && branchEntries[branchEntries.length - 1]?.type === "compaction") {
    return undefined;
  }

  const projection = buildSessionProjection(branchEntries);
  const projectedEntries = projection.entries;

  const prevCompactionIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
  );
  let previousSummary: string | undefined;
  let boundaryStart = 0;
  const fileOps: CompactionPreparation["fileOps"] = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  };

  if (prevCompactionIndex >= 0) {
    const prevEntry = projectedEntries[prevCompactionIndex]?.sourceEntry;
    if (prevEntry?.type === "compaction") {
      previousSummary = prevEntry.summary;
      const details = prevEntry.details as
        | { readFiles?: string[]; modifiedFiles?: string[] }
        | undefined;
      if (details) {
        for (const readPath of details.readFiles ?? []) fileOps.read.add(readPath);
        for (const modifiedPath of details.modifiedFiles ?? []) fileOps.edited.add(modifiedPath);
      }
    }
    boundaryStart = prevCompactionIndex + 1;
  }

  const boundaryEnd = projectedEntries.length;
  const cutPoints: number[] = [];
  for (let index = boundaryStart; index < boundaryEnd; index++) {
    const entry = projectedEntries[index];
    if (
      entry &&
      entry.sourceEntry.type !== "compaction" &&
      entry.messages.some(isCutPointMessage)
    ) {
      cutPoints.push(index);
    }
  }

  if (cutPoints.length === 0) return undefined;

  let accumulatedTokens = 0;
  let cutIndex = cutPoints[0]!;
  for (let index = boundaryEnd - 1; index >= boundaryStart; index--) {
    const entry = projectedEntries[index];
    if (!entry) continue;
    const messageTokens = entry.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (messageTokens === 0) continue;
    accumulatedTokens += messageTokens;
    if (accumulatedTokens >= config.keepRecentTokens) {
      cutIndex =
        cutPoints.find((candidate) => candidate >= index) ?? cutPoints[cutPoints.length - 1]!;
      break;
    }
  }

  while (cutIndex > boundaryStart) {
    const previous = projectedEntries[cutIndex - 1];
    if (!previous || previous.sourceEntry.type === "compaction" || previous.messages.length > 0) {
      break;
    }
    cutIndex--;
  }

  const cutEntry = projectedEntries[cutIndex];
  const firstKeptEntry = cutEntry?.sourceEntry;
  if (!firstKeptEntry?.id) return undefined;

  const startsTurn =
    cutEntry.sourceEntry.type !== "compaction" && cutEntry.messages.some(isTurnStartMessage);
  let turnStartIndex = -1;
  if (!startsTurn) {
    for (let index = cutIndex; index >= boundaryStart; index--) {
      const candidate = projectedEntries[index];
      if (
        candidate &&
        candidate.sourceEntry.type !== "compaction" &&
        candidate.messages.some(isTurnStartMessage)
      ) {
        turnStartIndex = index;
        break;
      }
    }
  }
  const isSplitTurn = !startsTurn && turnStartIndex !== -1;

  const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;
  const messagesToSummarize = projectedEntries
    .slice(boundaryStart, historyEnd)
    .flatMap((entry) => entry.messages);
  const turnPrefixMessages = isSplitTurn
    ? projectedEntries.slice(turnStartIndex, cutIndex).flatMap((entry) => entry.messages)
    : [];

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return undefined;
  }

  for (const message of messagesToSummarize) {
    extractFileOpsFromMessage(message, fileOps);
  }
  for (const message of turnPrefixMessages) {
    extractFileOpsFromMessage(message, fileOps);
  }

  return {
    firstKeptEntryId: firstKeptEntry.id,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn,
    tokensBefore,
    previousSummary,
    fileOps,
    settings: {
      enabled: config.enabled,
      reserveTokens: config.reserveTokens,
      keepRecentTokens: config.keepRecentTokens,
    },
  };
}
