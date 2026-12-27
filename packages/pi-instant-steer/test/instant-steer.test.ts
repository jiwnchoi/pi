import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { beforeEach, test, vi } from "vitest";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  MessageEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { createInstantSteer } from "../extensions/instant_steer.ts";

type Handler = (event: never, ctx: ExtensionContext) => unknown;

let handlers: Map<string, Handler>;
let ctx: ExtensionContext;
let controller: AbortController;
let draft: string;
let sendUserMessage: ReturnType<typeof vi.fn>;
let toggle: (args: string, ctx: ExtensionContext) => Promise<void>;

function emit(name: string, event: unknown) {
  return handlers.get(name)?.(event as never, ctx);
}

function queue(
  text = "Change direction",
  images?: Array<{ type: "image"; data: string; mimeType: string }>,
) {
  emit("input", {
    text,
    ...(images ? { images } : {}),
    source: "interactive",
    streamingBehavior: "steer",
  });
}

function interruptedMessage(): Extract<MessageEndEvent["message"], { role: "assistant" }> {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Partial response" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "aborted",
    errorMessage: "Request was aborted",
    timestamp: 0,
  };
}

function finish(message = interruptedMessage()) {
  return emit("message_end", { message }) as MessageEndEventResult | undefined;
}

beforeEach(async () => {
  handlers = new Map();
  controller = new AbortController();
  draft = "";
  sendUserMessage = vi.fn();
  ctx = {
    mode: "tui",
    signal: controller.signal,
    ui: {
      getEditorText: () => draft,
      setEditorText: (text: string) => {
        draft = text;
      },
      setStatus: vi.fn(),
      notify: vi.fn(),
    },
  } as unknown as ExtensionContext;
  createInstantSteer()({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    sendUserMessage,
    registerCommand: (_name: string, options: { handler: typeof toggle }) => {
      toggle = options.handler;
    },
  } as unknown as ExtensionAPI);
  emit("session_start", {});
  await toggle("on", ctx);
});

test("steering interrupt suppresses the abort row and still resubmits exactly once without footer status", () => {
  queue();
  assert.equal(vi.mocked(ctx.ui.setStatus).mock.calls.length, 0);
  draft = "Change direction\n\nFollow up\n\nMy draft";
  controller.abort();
  const message = interruptedMessage();
  const result = finish(message);
  assert.equal(result?.message?.role, "assistant");
  if (result?.message?.role !== "assistant") assert.fail("Expected assistant replacement");
  assert.equal(result.message.stopReason, "stop");
  assert.equal(result.message.errorMessage, undefined);
  assert.deepEqual(result.message.content, message.content);
  assert.equal(controller.signal.aborted, true);
  assert.equal(message.role === "assistant" && message.stopReason, "aborted");
  emit("agent_settled", { aborted: true });
  assert.deepEqual(sendUserMessage.mock.calls, [["Change direction"]]);
  assert.equal(draft, "Follow up\n\nMy draft");
  emit("agent_settled", { aborted: true });
  assert.equal(sendUserMessage.mock.calls.length, 1);
});

test("preserves leading indentation in remaining editor draft", () => {
  queue("Stop and fix");
  draft = "Stop and fix\n\n    const indented = true;";
  controller.abort();
  emit("agent_settled", { aborted: true });
  assert.deepEqual(sendUserMessage.mock.calls, [["Stop and fix"]]);
  assert.equal(draft, "    const indented = true;");
});

test("preserves attached images when resubmitting steering input", () => {
  const image = { type: "image" as const, data: "base64data", mimeType: "image/png" };
  queue("Look at this", [image]);
  draft = "Look at this\n\nMy draft";
  controller.abort();
  emit("agent_settled", { aborted: true });
  assert.deepEqual(sendUserMessage.mock.calls, [
    [
      [
        { type: "text", text: "Look at this" },
        { type: "image", data: "base64data", mimeType: "image/png" },
      ],
    ],
  ]);
  assert.equal(draft, "My draft");
});

test("preserves image-only steering input", () => {
  const image = { type: "image" as const, data: "imgonly", mimeType: "image/png" };
  queue("", [image]);
  draft = "My draft";
  controller.abort();
  emit("agent_settled", { aborted: true });
  assert.deepEqual(sendUserMessage.mock.calls, [
    [[{ type: "image", data: "imgonly", mimeType: "image/png" }]],
  ]);
  assert.equal(draft, "My draft");
});

test("restores editor text when async sendUserMessage rejects", async () => {
  sendUserMessage.mockRejectedValueOnce(new Error("Session busy"));
  queue("Retry this");
  draft = "Retry this\n\nRemaining";
  controller.abort();
  emit("agent_settled", { aborted: true });
  await setImmediate();
  assert.equal(draft, "Retry this\n\nRemaining");
  assert.ok(
    vi.mocked(ctx.ui.notify).mock.calls.some((call) => String(call[0]).includes("Session busy")),
  );
});

test("session_tree clears pending steers", () => {
  queue("Old branch steer");
  draft = "Old branch steer";
  emit("session_tree", {});
  controller.abort();
  emit("agent_settled", { aborted: true });
  assert.equal(sendUserMessage.mock.calls.length, 0);
});

test("ordinary Esc without steering keeps the abort row", () => {
  controller.abort();
  assert.equal(finish(), undefined);
  emit("agent_settled", { aborted: true });
  assert.equal(sendUserMessage.mock.calls.length, 0);
});

test("disabled extension keeps the abort row and does not resubmit", async () => {
  queue();
  draft = "Change direction";
  controller.abort();
  await toggle("off", ctx);
  assert.equal(finish(), undefined);
  emit("agent_settled", { aborted: true });
  assert.equal(sendUserMessage.mock.calls.length, 0);
});

test("provider abort without local cancellation remains visible", () => {
  queue();
  draft = "Change direction";
  assert.equal(finish(), undefined);
});

test("nonstandard provider error remains visible", () => {
  queue();
  draft = "Change direction";
  controller.abort();
  const message = interruptedMessage();
  if (message.role !== "assistant") assert.fail("Expected assistant");
  message.errorMessage = "Connection unexpectedly closed";
  assert.equal(finish(message), undefined);
  message.stopReason = "error";
  assert.equal(finish(message), undefined);
});

test("only restored and undelivered steers suppress the abort row", () => {
  queue();
  controller.abort();
  draft = "Unrelated draft";
  assert.equal(finish(), undefined);
  draft = "Change direction";
  emit("message_start", { message: { role: "user", content: "Change direction" } });
  assert.equal(finish(), undefined);
});

test("tool-call and non-TUI responses remain unchanged", () => {
  queue();
  draft = "Change direction";
  controller.abort();
  const message = interruptedMessage();
  if (message.role !== "assistant") assert.fail("Expected assistant");
  message.content.push({ type: "toolCall", id: "call-1", name: "read", arguments: {} });
  assert.equal(finish(message), undefined);
  ctx = { ...ctx, mode: "rpc" };
  assert.equal(finish(), undefined);
});

test("missing or generic abort text is suppressed for steering", () => {
  queue();
  draft = "Change direction";
  controller.abort();
  const message = interruptedMessage();
  if (message.role !== "assistant") assert.fail("Expected assistant");
  for (const errorMessage of [undefined, "Operation aborted", "The request was cancelled"]) {
    message.errorMessage = errorMessage;
    assert.ok(finish(message)?.message);
  }
});

test("aborted tool results during steering interrupt are downgraded from error", () => {
  queue();
  draft = "Change direction";
  controller.abort();
  const result = emit("tool_result", {
    type: "tool_result",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "Command aborted" }],
    isError: true,
  }) as { isError?: boolean; content?: Array<{ type: string; text: string }> } | undefined;
  assert.equal(result?.isError, false);
  assert.equal(result?.content?.[0]?.text, "Interrupted by steering.");
});

test("real tool errors during steering interrupt stay errors", () => {
  queue();
  draft = "Change direction";
  controller.abort();
  const result = emit("tool_result", {
    type: "tool_result",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "ENOENT: no such file or directory" }],
    isError: true,
  });
  assert.equal(result, undefined);
});

test("aborted tool results without pending steering stay errors", () => {
  controller.abort();
  const result = emit("tool_result", {
    type: "tool_result",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "Operation aborted" }],
    isError: true,
  });
  assert.equal(result, undefined);
});
