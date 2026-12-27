import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, test, vi } from "vitest";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type AgentBeforeSettleEvent,
  type BoundaryResult,
  type ContextUsage,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { createCachedCompaction } from "../extensions/cached-compaction.ts";

type Handler = (event: never, ctx: ExtensionContext) => unknown;
type CompleteOptions = {
  maxTokens?: number;
  signal: AbortSignal;
  cacheRetention?: string;
  sessionId?: string;
  toolChoice?: string;
  reasoning?: string;
};

let handlers: Map<string, Handler>;
let ctx: ExtensionContext;
let manager: SessionManager;
let event: SessionBeforeCompactEvent;
let complete: ReturnType<typeof vi.fn>;
let pendingCalls: Array<{
  resolve: (response: AssistantMessage) => void;
  reject: (error: Error) => void;
}>;
let idle: boolean;
let contextUsage: ContextUsage | undefined;
let compactionSettings: Record<string, unknown>;
let firstKeptEntryId: string;
let tempDirs: string[] = [];

function emit(name: string, value: unknown = {}) {
  return handlers.get(name)?.(value as never, ctx);
}

function response(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Checkpoint summary" }],
    api: "anthropic-messages",
    provider: "test",
    model: "test",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 900,
      cacheWrite: 0,
      totalTokens: 1020,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

async function finish(overrides: Partial<AssistantMessage> = {}) {
  const next = pendingCalls.shift();
  if (!next) throw new Error("No pending modelRegistry.complete call");
  next.resolve(response(overrides));
  await setImmediate();
}

async function fail(error: Error) {
  const next = pendingCalls.shift();
  if (!next) throw new Error("No pending modelRegistry.complete call");
  next.reject(error);
  await setImmediate();
}

async function compact(overrides: Partial<SessionBeforeCompactEvent> = {}) {
  return (await emit("session_before_compact", { ...event, ...overrides })) as
    | SessionBeforeCompactResult
    | undefined;
}

function boundary(
  entries: AgentBeforeSettleEvent["entries"] = [],
  outcome: "completed" | "aborted" | "error" = "completed",
) {
  return emit("turn_end", { entries, outcome }) as BoundaryResult | undefined;
}

function installExtension(configPath?: string) {
  handlers = new Map();
  createCachedCompaction({
    configPath: configPath ?? "/nonexistent/cached-compaction.json",
    retryDelayMs: 1,
  })({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    getSettings: () => ({ compaction: compactionSettings }),
    getActiveTools: () => ["read", "edit"],
    getAllTools: () => [
      { name: "read", description: "Read file", parameters: { type: "object" } },
      { name: "edit", description: "Edit file", parameters: { type: "object" } },
      { name: "bash", description: "Run shell", parameters: { type: "object" } },
    ],
  } as unknown as ExtensionAPI);
}

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

beforeEach(() => {
  pendingCalls = [];
  manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "Old request", timestamp: 0 });
  manager.appendMessage({
    role: "assistant",
    content: [
      { type: "toolCall", id: "call-read", name: "read", arguments: { path: "read.ts" } },
      { type: "toolCall", id: "call-edit", name: "edit", arguments: { path: "changed.ts" } },
    ],
    api: "anthropic-messages",
    provider: "test",
    model: "test",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 1,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-read",
    toolName: "read",
    content: [{ type: "text", text: "file contents" }],
    isError: false,
    timestamp: 2,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-edit",
    toolName: "edit",
    content: [{ type: "text", text: "edited" }],
    isError: false,
    timestamp: 3,
  });
  firstKeptEntryId = manager.appendMessage({
    role: "user",
    content: "Retained request with enough characters to stay kept",
    timestamp: 4,
  });
  idle = false;
  contextUsage = {
    tokens: 160000,
    contextWindow: 200000,
    percent: 80,
  };
  compactionSettings = {
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 10,
  };
  complete = vi.fn(
    () =>
      new Promise<AssistantMessage>((resolve, reject) => {
        pendingCalls.push({ resolve, reject });
      }),
  );
  ctx = {
    sessionManager: manager,
    isIdle: () => idle,
    getContextUsage: () => contextUsage,
    getSystemPrompt: () => "System prompt for session",
    thinkingLevel: "medium",
    model: { provider: "test", id: "test", maxTokens: 16000, contextWindow: 200000 },
    modelRegistry: {
      complete,
      find: vi.fn((provider: string, id: string) =>
        provider === "fast" && id === "mini"
          ? { provider: "fast", id: "mini", maxTokens: 8192, contextWindow: 128000 }
          : undefined,
      ),
    },
    compact: vi.fn(),
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext;
  event = {
    type: "session_before_compact",
    reason: "threshold",
    willRetry: false,
    signal: new AbortController().signal,
    branchEntries: manager.getBranch(),
    preparation: {
      firstKeptEntryId,
      messagesToSummarize: [{ role: "user", content: "Old request", timestamp: 0 }],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 185000,
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 10 },
      fileOps: {
        read: new Set(["read.ts", "changed.ts"]),
        written: new Set(),
        edited: new Set(["changed.ts"]),
      },
    },
  };
  installExtension();
});

test("turn_end starts background compaction with prompt cache prefix and does not block tool turns", async () => {
  assert.equal(boundary(), undefined);
  assert.equal(complete.mock.calls.length, 1);

  const sentContext = complete.mock.calls[0]?.[1] as Context;
  const options = complete.mock.calls[0]?.[2] as CompleteOptions;
  assert.equal(sentContext.systemPrompt, "System prompt for session");
  assert.deepEqual(
    sentContext.tools?.map((tool) => tool.name),
    ["read", "edit"],
  );
  assert.equal(sentContext.messages.length, 5);
  assert.equal(sentContext.messages[0]?.role, "user");
  assert.equal(sentContext.messages[4]?.role, "user");
  assert.equal(options.cacheRetention, "short");
  assert.equal(options.sessionId, manager.getSessionId());
  assert.equal(options.toolChoice, undefined);
  assert.equal(options.reasoning, "medium");

  manager.appendMessage({ role: "user", content: "Next tool turn", timestamp: 5 });
  assert.equal(boundary(), undefined);
  assert.equal(complete.mock.calls.length, 1);

  await finish();
  assert.equal(vi.mocked(ctx.ui.setStatus).mock.calls.length, 0);
});

test("cached request falls back to serialized compaction if provider rejects or returns tool calls", async () => {
  boundary();
  assert.equal(complete.mock.calls.length, 1);

  await finish({
    content: [{ type: "toolCall", id: "bad", name: "read", arguments: { path: "x" } }],
  });
  assert.equal(complete.mock.calls.length, 2);
  const fallbackContext = complete.mock.calls[1]?.[1] as Context;
  const fallbackOptions = complete.mock.calls[1]?.[2] as CompleteOptions;
  assert.equal(fallbackContext.systemPrompt, undefined);
  assert.equal(fallbackContext.tools, undefined);
  assert.equal(fallbackContext.messages.length, 1);
  assert.equal(fallbackOptions.cacheRetention, "none");
  assert.notEqual(fallbackOptions.sessionId, manager.getSessionId());

  await finish();
  const applied = boundary();
  assert.equal(applied?.entries?.[0]?.type, "compaction");
});

function callOptions(index: number): CompleteOptions {
  return (complete.mock.calls[index]?.[2] ?? {}) as CompleteOptions;
}

test("length stop retries without reasoning and then with model maxTokens", async () => {
  boundary();
  await finish({ stopReason: "length", content: [] });
  assert.equal(complete.mock.calls.length, 2);
  assert.equal(callOptions(1).reasoning, "off");

  await finish({ stopReason: "length", content: [] });
  assert.equal(complete.mock.calls.length, 3);
  assert.equal(callOptions(2).maxTokens, 16000);
  assert.equal(callOptions(2).reasoning, "off");

  await finish();
  const applied = boundary();
  assert.equal(applied?.entries?.[0]?.type, "compaction");
});

test("transient provider errors are retried before failing", async () => {
  boundary();
  await finish({ stopReason: "error", errorMessage: "529 overloaded", content: [] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(complete.mock.calls.length, 2);

  await finish();
  const applied = boundary();
  assert.equal(applied?.entries?.[0]?.type, "compaction");
});

test("turn_end does not start background compaction below the proactive threshold", () => {
  contextUsage = { tokens: 100000, contextWindow: 200000, percent: 50 };
  assert.equal(boundary(), undefined);
  assert.equal(complete.mock.calls.length, 0);
});

test("turn_end does not start background compaction when auto-compaction is disabled", () => {
  compactionSettings = { enabled: false };
  assert.equal(boundary(), undefined);
  assert.equal(complete.mock.calls.length, 0);
});

test("config file overrides triggerRatio, usePromptCache, and summary model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cached-compaction-"));
  tempDirs.push(dir);
  const configPath = join(dir, "cached-compaction.json");
  writeFileSync(
    configPath,
    JSON.stringify({ triggerRatio: 0.5, usePromptCache: false, model: "fast/mini" }),
  );
  installExtension(configPath);

  contextUsage = { tokens: 100000, contextWindow: 200000, percent: 50 };
  boundary();
  assert.equal(complete.mock.calls.length, 1);
  assert.equal((complete.mock.calls[0]?.[0] as { id?: string } | undefined)?.id, "mini");
  assert.equal(callOptions(0).cacheRetention, "none");
  await finish();
});

test("ready checkpoint preserves retained and newly appended messages in the real session projection", async () => {
  boundary();
  manager.appendMessage({ role: "user", content: "Arrived during compaction", timestamp: 5 });
  await finish();
  const existing = { type: "custom" as const, customType: "another-plugin", data: {} };
  const result = boundary([existing]);
  assert.equal(result?.entries?.[0], existing);
  const draft = result?.entries?.[1];
  assert.equal(draft?.type, "compaction");
  if (draft?.type !== "compaction") assert.fail("Expected compaction draft");
  assert.equal(draft.firstKeptEntryId, firstKeptEntryId);
  assert.deepEqual(draft.usage, response().usage);
  assert.deepEqual(draft.details, { readFiles: ["read.ts"], modifiedFiles: ["changed.ts"] });
  manager.appendCompaction(
    draft.summary,
    draft.firstKeptEntryId,
    160000,
    draft.details,
    true,
    draft.usage,
  );
  const projected = JSON.stringify(manager.buildSessionProjection().messages);
  assert.ok(projected.includes("Checkpoint summary"));
  assert.ok(projected.includes("Retained request"));
  assert.ok(projected.includes("Arrived during compaction"));
  assert.ok(!projected.includes("Old request"));
  assert.equal(vi.mocked(ctx.compact).mock.calls.length, 0);
});

test("ready checkpoint is also applied at the final actionable boundary", async () => {
  boundary();
  await finish();
  const result = emit("agent_before_settle", { entries: [] }) as BoundaryResult;
  assert.equal(result.entries?.[0]?.type, "compaction");
});

test("completion while idle applies the cached checkpoint without another model call", async () => {
  boundary();
  idle = true;
  await finish();
  expectIdleApplication();
  const result = await compact({ reason: "manual" });
  assert.equal(result?.compaction?.summary.includes("Checkpoint summary"), true);
  assert.equal(complete.mock.calls.length, 1);
});

function expectIdleApplication() {
  assert.equal(vi.mocked(ctx.compact).mock.calls.length, 1);
}

test("settling after completion applies once, without interrupting an active turn", async () => {
  boundary();
  await finish();
  assert.equal(vi.mocked(ctx.compact).mock.calls.length, 0);
  idle = true;
  emit("agent_settled");
  emit("agent_settled");
  expectIdleApplication();
});

test("threshold compaction reuses a ready background checkpoint immediately", async () => {
  boundary();
  await finish();
  const result = await compact();
  assert.equal(result?.compaction?.firstKeptEntryId, firstKeptEntryId);
  assert.equal(complete.mock.calls.length, 1);
});

test("threshold compaction awaits an in-flight background job instead of returning cancel", async () => {
  boundary();
  assert.equal(complete.mock.calls.length, 1);

  const pending = compact();
  await finish();
  const result = await pending;
  assert.equal(result?.cancel, undefined);
  assert.equal(result?.compaction?.firstKeptEntryId, firstKeptEntryId);
  assert.equal(complete.mock.calls.length, 1);
  assert.equal(vi.mocked(ctx.compact).mock.calls.length, 0);
});

test("threshold compaction without a background job summarizes in the foreground instead of cancelling", async () => {
  const pending = compact();
  await finish();
  const result = await pending;
  assert.equal(result?.cancel, undefined);
  assert.equal(result?.compaction?.summary.includes("Checkpoint summary"), true);
  assert.equal(complete.mock.calls.length, 1);
});

for (const reason of ["manual", "overflow"] as const) {
  test(`${reason} compaction stays in the foreground and respects the caller signal`, async () => {
    const pending = compact({ reason });
    await finish();
    assert.ok((await pending)?.compaction);
    assert.equal(callOptions(0).signal, event.signal);
  });
}

for (const lifecycle of ["session_tree", "model_select", "session_compact", "session_shutdown"]) {
  test(`${lifecycle} cancels and discards background work`, async () => {
    boundary();
    const signal = callOptions(0).signal;
    emit(lifecycle);
    assert.equal(signal.aborted, true);
    await finish();
    contextUsage = { tokens: 10000, contextWindow: 200000, percent: 5 };
    assert.equal(boundary(), undefined);
    assert.equal(vi.mocked(ctx.compact).mock.calls.length, 0);
  });
}

test("branch divergence discards a completed snapshot", async () => {
  boundary();
  manager.branch(event.branchEntries[0]!.id);
  manager.appendMessage({ role: "user", content: "Other branch", timestamp: 5 });
  await finish();
  contextUsage = { tokens: 10000, contextWindow: 200000, percent: 5 };
  assert.equal(boundary(), undefined);
});

test("context edits appended during summarization invalidate the snapshot", async () => {
  boundary();
  manager.appendContextEdit(event.branchEntries[0]!.id, null);
  await finish();
  contextUsage = { tokens: 10000, contextWindow: 200000, percent: 5 };
  assert.equal(boundary(), undefined);
});

test("other plugins' proposed context edits take precedence over a ready snapshot", async () => {
  boundary();
  await finish();
  assert.equal(
    boundary([{ type: "context_edit", targetId: event.branchEntries[0]!.id, replacement: null }]),
    undefined,
  );
  contextUsage = { tokens: 10000, contextWindow: 200000, percent: 5 };
  assert.equal(boundary(), undefined);
});

test("manual compaction cancels an outstanding background summary", async () => {
  boundary();
  const signal = callOptions(0).signal;
  const pending = compact({ reason: "manual" });
  assert.equal(signal.aborted, true);
  await finish();
  await finish();
  assert.ok((await pending)?.compaction);
});

test("non-transient failure surfaces error reason and falls back to Pi compaction on next threshold", async () => {
  boundary();
  await finish({ stopReason: "error", errorMessage: "invalid_request_error", content: [] });
  await finish({ stopReason: "error", errorMessage: "invalid_request_error", content: [] });
  assert.ok(
    vi
      .mocked(ctx.ui.notify)
      .mock.calls.some((call) => String(call[0]).includes("invalid_request_error")),
  );
  assert.equal(await compact(), undefined);
});

test("rejected background requests do not become unhandled rejections", async () => {
  boundary();
  await fail(new Error("Auth missing"));
  await fail(new Error("Auth missing"));
  assert.equal(await compact(), undefined);
});

test("an aborted threshold hook does not start a foreground request", async () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(await compact({ signal: controller.signal }), undefined);
  assert.equal(complete.mock.calls.length, 0);
});

test("missing models leave compaction to Pi", async () => {
  ctx = { ...ctx, model: undefined };
  assert.equal(await compact(), undefined);
  assert.equal(complete.mock.calls.length, 0);
});

test("late idle-application errors do not touch a shut-down extension", async () => {
  boundary();
  idle = true;
  await finish();
  const options = vi.mocked(ctx.compact).mock.calls[0]?.[0];
  emit("session_shutdown");
  vi.mocked(ctx.ui.setStatus).mockClear();
  options?.onError?.(new Error("Session replaced"));
  assert.equal(vi.mocked(ctx.ui.setStatus).mock.calls.length, 0);
});

test("empty summaries are never applied", async () => {
  boundary();
  await finish({ content: [] });
  await finish({ content: [] });
  assert.equal(boundary(), undefined);
  assert.equal(await compact(), undefined);
});

test("replays captured provider prefix (tools/systemInstruction) via onPayload for byte-identical prompt caching", async () => {
  const capturedGoogleTools = [
    { functionDeclarations: [{ name: "read", description: "Codemode-augmented" }] },
  ];
  const capturedSystemInstruction = "Live system instruction";
  emit("before_provider_request", {
    type: "before_provider_request",
    payload: {
      model: "claude-test",
      contents: [],
      config: {
        tools: capturedGoogleTools,
        systemInstruction: capturedSystemInstruction,
      },
    },
  });

  boundary();
  assert.equal(complete.mock.calls.length, 1);
  const options = complete.mock.calls[0]?.[2] as { onPayload?: (payload: unknown) => unknown };
  assert.equal(typeof options.onPayload, "function");

  const patched = options.onPayload?.({
    model: "claude-test",
    contents: [{ role: "user", parts: [{ text: "compact" }] }],
    config: {
      tools: [{ functionDeclarations: [{ name: "read", description: "Static description" }] }],
      systemInstruction: "Static system",
    },
  }) as { config: { tools: unknown; systemInstruction: unknown } };

  assert.deepEqual(patched.config.tools, capturedGoogleTools);
  assert.equal(patched.config.systemInstruction, capturedSystemInstruction);
});

test("replays OpenAI Responses developer input[0], reasoning, and include via onPayload", async () => {
  const capturedDeveloper = { role: "developer", content: "Exact Pi-Bolt developer prompt" };
  const capturedTools = [{ type: "function", name: "read", description: "Codemode-augmented" }];
  const capturedReasoning = { effort: "medium", summary: "auto" };
  const capturedInclude = ["reasoning.encrypted_content"];
  emit("before_provider_request", {
    type: "before_provider_request",
    payload: {
      model: "claude-test",
      input: [capturedDeveloper, { role: "user", content: "hi" }],
      tools: capturedTools,
      reasoning: capturedReasoning,
      include: capturedInclude,
    },
  });

  boundary();
  const options = complete.mock.calls[0]?.[2] as { onPayload?: (payload: unknown) => unknown };
  const patched = options.onPayload?.({
    model: "claude-test",
    input: [
      { role: "developer", content: "Different fallback system prompt" },
      { role: "user", content: "compact" },
    ],
    tools: [{ type: "function", name: "read", description: "Static" }],
  }) as {
    input: unknown[];
    tools: unknown;
    reasoning: unknown;
    include: unknown;
  };

  assert.deepEqual(patched.input[0], capturedDeveloper);
  assert.deepEqual(patched.input[1], { role: "user", content: "compact" });
  assert.deepEqual(patched.tools, capturedTools);
  assert.deepEqual(patched.reasoning, capturedReasoning);
  assert.deepEqual(patched.include, capturedInclude);
});
