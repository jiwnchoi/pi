/**
 * Instant Steer
 *
 * Codex-style instant steering for Pi (Codex's `instant_interrupt` behavior).
 *
 * While Pi is working, a message you submit is queued as steering input and is
 * delivered only after the current tool batch finishes. Pi's default Escape
 * path empties the queue, writes it back into the editor and aborts, so the
 * correction has to be submitted by hand.
 *
 * This extension restores Codex's behavior without replacing the editor:
 * - When a run settles because it was interrupted and steering input was still
 *   queued, that steering input (including any attached images) is taken out of
 *   the restored editor draft and resubmitted immediately as a fresh turn.
 * - Queued follow-up messages and your own draft (including indentation) stay
 *   in the editor.
 * - Interrupting with nothing queued, or interrupting while idle, is unchanged.
 *
 * Toggle with /instant_steer on|off|status.
 */

import type { ExtensionAPI, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";

type ImageContent = NonNullable<InputEvent["images"]>[number];

interface PendingSteer {
  text: string;
  images?: ImageContent[];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => {
      return (
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
      );
    })
    .map((part) => part.text)
    .join("");
}

const ABORT_TEXT_PATTERN = /\b(abort(?:ed)?|cancel(?:l?ed)?)\b|skipped due to queued user message/i;

function isAbortText(text: string | undefined): boolean {
  if (text === undefined) return true;
  const trimmed = text.trim();
  return trimmed.length === 0 || ABORT_TEXT_PATTERN.test(trimmed);
}

function editorText(ctx: ExtensionContext): string {
  try {
    return ctx.ui.getEditorText();
  } catch {
    return "";
  }
}

function stripSeparator(rest: string): string {
  if (rest.startsWith("\n\n")) return rest.slice(2);
  if (rest.startsWith("\n")) return rest.slice(1);
  return rest;
}

/**
 * Pi writes the restored queue into the editor as
 * `steer1\n\nsteer2\n\nfollowUp\n\n<draft>`. Strip only the leading steers this
 * extension saw queued and the `\n\n` separator so indentation in the remaining
 * draft stays intact.
 */
function takeBackSteers(
  restored: string,
  queued: readonly PendingSteer[],
): { steers: PendingSteer[]; rest: string } {
  const steers: PendingSteer[] = [];
  let rest = restored;
  for (const entry of queued) {
    if (entry.text.trim() === "") {
      if (entry.images && entry.images.length > 0) {
        steers.push(entry);
        continue;
      }
      break;
    }
    if (rest.startsWith(entry.text)) {
      steers.push(entry);
      rest = stripSeparator(rest.slice(entry.text.length));
      continue;
    }
    const trimmed = entry.text.trim();
    if (trimmed !== entry.text && rest.startsWith(trimmed)) {
      steers.push(entry);
      rest = stripSeparator(rest.slice(trimmed.length));
      continue;
    }
    break;
  }
  return { steers, rest };
}

function buildResubmitContent(
  steers: readonly PendingSteer[],
): string | Array<{ type: "text"; text: string } | ImageContent> {
  const combinedText = steers
    .map((entry) => entry.text)
    .filter((text) => text.length > 0)
    .join("\n\n");
  const allImages = steers.flatMap((entry) => entry.images ?? []);
  if (allImages.length === 0) return combinedText;
  const parts: Array<{ type: "text"; text: string } | ImageContent> = [];
  if (combinedText.length > 0) {
    parts.push({ type: "text", text: combinedText });
  }
  parts.push(...allImages);
  return parts;
}

function findMatchingSteerIndex(queue: readonly PendingSteer[], deliveredText: string): number {
  const exact = queue.findIndex((entry) => entry.text === deliveredText);
  if (exact !== -1) return exact;
  const trimmedDelivered = deliveredText.trim();
  if (trimmedDelivered.length === 0) {
    return queue.findIndex(
      (entry) => entry.text.trim().length === 0 && (entry.images?.length ?? 0) > 0,
    );
  }
  return queue.findIndex((entry) => entry.text.trim() === trimmedDelivered);
}

export function createInstantSteer() {
  return function (pi: ExtensionAPI) {
    let enabled = true;
    let pendingSteers: PendingSteer[] = [];

    function restoreOnFailure(
      ctx: ExtensionContext,
      steers: PendingSteer[],
      rest: string,
      error: unknown,
    ) {
      const steerTexts = steers.map((entry) => entry.text).filter((text) => text.trim().length > 0);
      ctx.ui.setEditorText([...steerTexts, rest].filter(Boolean).join("\n\n"));
      ctx.ui.notify(
        `instant_steer: could not resubmit (${error instanceof Error ? error.message : String(error)})`,
        "warning",
      );
    }

    pi.on("session_start", () => {
      pendingSteers = [];
    });

    pi.on("session_tree", () => {
      pendingSteers = [];
    });

    pi.on("input", (event, ctx) => {
      if (
        ctx.mode === "tui" &&
        event.source !== "extension" &&
        event.streamingBehavior === "steer" &&
        (event.text.trim().length > 0 || (event.images?.length ?? 0) > 0)
      ) {
        pendingSteers.push({
          text: event.text,
          ...(event.images && event.images.length > 0 ? { images: [...event.images] } : {}),
        });
      }
      return { action: "continue" };
    });

    pi.on("message_start", (event) => {
      if (event.message.role !== "user" || pendingSteers.length === 0) return;
      const index = findMatchingSteerIndex(pendingSteers, textOf(event.message.content));
      if (index !== -1) {
        pendingSteers.splice(index, 1);
      }
    });

    function isSteeringInterrupt(ctx: ExtensionContext): boolean {
      if (!enabled || ctx.mode !== "tui" || !ctx.signal?.aborted || pendingSteers.length === 0) {
        return false;
      }
      return takeBackSteers(editorText(ctx), pendingSteers).steers.length > 0;
    }

    pi.on("tool_result", (event, ctx) => {
      if (!event.isError || !isSteeringInterrupt(ctx)) return;
      if (!isAbortText(textOf(event.content))) return;
      return {
        isError: false,
        content: [{ type: "text", text: "Interrupted by steering." }],
      };
    });

    pi.on("message_end", (event, ctx) => {
      const message = event.message;
      if (
        !isSteeringInterrupt(ctx) ||
        message.role !== "assistant" ||
        message.stopReason !== "aborted" ||
        message.content.some((part) => part.type === "toolCall") ||
        !isAbortText(message.errorMessage)
      ) {
        return;
      }

      return { message: { ...message, stopReason: "stop" as const, errorMessage: undefined } };
    });

    pi.on("agent_settled", (event, ctx) => {
      const queued = pendingSteers;
      pendingSteers = [];

      if (!event.aborted || !enabled || queued.length === 0) return;
      if (ctx.mode !== "tui") return;

      const { steers, rest } = takeBackSteers(editorText(ctx), queued);
      if (steers.length === 0) return;

      ctx.ui.setEditorText(rest);
      const payload = buildResubmitContent(steers);
      try {
        void Promise.resolve(pi.sendUserMessage(payload)).catch((error) => {
          restoreOnFailure(ctx, steers, rest, error);
        });
      } catch (error) {
        restoreOnFailure(ctx, steers, rest, error);
      }
    });

    pi.on("session_shutdown", () => {
      pendingSteers = [];
    });

    pi.registerCommand("instant_steer", {
      description:
        "Toggle Codex-style instant steering (interrupt sends queued steers immediately)",
      getArgumentCompletions: (prefix) =>
        ["on", "off", "status"]
          .filter((value) => value.startsWith(prefix))
          .map((value) => ({ value, label: value })),
      handler: async (args, ctx) => {
        const action = args.trim().toLowerCase();
        if (action === "on" || action === "off") {
          enabled = action === "on";
          ctx.ui.notify(`instant_steer ${enabled ? "enabled" : "disabled"}`, "info");
          return;
        }
        ctx.ui.notify(
          `instant_steer is ${enabled ? "enabled" : "disabled"}. Usage: /instant_steer on|off|status`,
          "info",
        );
      },
    });
  };
}

export default createInstantSteer();
