import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { collectSearchRootsFromPath, linkifyLine, linkifyText } from "../lib/linkify.ts";

const TEXT_PATCH_KEY = Symbol.for("pi-path-links.text-patch.v2");
const MARKDOWN_PATCH_KEY = Symbol.for("pi-path-links.markdown-patch.v2");

interface TextInstance {
  text?: string;
  paddingX?: number;
  cachedText?: string;
  cachedWidth?: number;
  cachedLines?: string[];
}

interface TextPatchState {
  original: (this: TextInstance, width: number) => string[];
  transform: (text: string, contentWidth: number) => string;
}

interface MarkdownPatchState {
  original: (this: unknown, tokens: unknown, styleContext: unknown) => string;
  transform: (rendered: string) => string;
}

let activeCwd = process.cwd();
const knownRoots = new Set<string>();

function transformTextForRender(originalText: string, contentWidth: number): string {
  return linkifyText(originalText, {
    cwd: activeCwd,
    searchRoots: [...knownRoots],
    maxLineWidth: contentWidth,
  });
}

function transformMarkdownInline(rendered: string): string {
  return linkifyLine(rendered, {
    cwd: activeCwd,
    searchRoots: [...knownRoots],
  });
}

function patchTextPrototype(): void {
  const prototype = Text.prototype as unknown as Record<PropertyKey, unknown>;
  const existing = prototype[TEXT_PATCH_KEY] as TextPatchState | undefined;
  if (existing) {
    existing.transform = transformTextForRender;
    return;
  }

  const originalRender = prototype.render;
  if (typeof originalRender !== "function") return;

  const state: TextPatchState = {
    original: originalRender as TextPatchState["original"],
    transform: transformTextForRender,
  };

  prototype.render = function patchedTextRender(this: TextInstance, width: number): string[] {
    const originalText = this.text;
    if (typeof originalText !== "string" || !originalText.includes("/")) {
      return state.original.call(this, width);
    }

    const paddingX = Math.min(
      typeof this.paddingX === "number" ? this.paddingX : 1,
      Math.max(0, Math.floor((width - 1) / 2)),
    );
    const contentWidth = Math.max(1, width - paddingX * 2);

    const linkedText = state.transform(originalText, contentWidth);
    if (linkedText === originalText) {
      return state.original.call(this, width);
    }

    this.text = linkedText;
    try {
      return state.original.call(this, width);
    } finally {
      this.text = originalText;
      this.cachedText = originalText;
    }
  };

  prototype[TEXT_PATCH_KEY] = state;
}

function patchMarkdownPrototype(): void {
  const prototype = Markdown.prototype as unknown as Record<PropertyKey, unknown>;
  const existing = prototype[MARKDOWN_PATCH_KEY] as MarkdownPatchState | undefined;
  if (existing) {
    existing.transform = transformMarkdownInline;
    return;
  }

  const originalRenderInlineTokens = prototype.renderInlineTokens;
  if (typeof originalRenderInlineTokens !== "function") return;

  const state: MarkdownPatchState = {
    original: originalRenderInlineTokens as MarkdownPatchState["original"],
    transform: transformMarkdownInline,
  };

  prototype.renderInlineTokens = function patchedRenderInlineTokens(
    this: unknown,
    tokens: unknown,
    styleContext: unknown,
  ): string {
    const rendered = state.original.call(this, tokens, styleContext);
    if (typeof rendered !== "string" || !rendered.includes("/")) return rendered;
    return state.transform(rendered);
  };

  prototype[MARKDOWN_PATCH_KEY] = state;
}

function updateCwd(ctx: ExtensionContext): void {
  if (ctx.cwd) activeCwd = ctx.cwd;
}

function seedRootsFromSession(ctx: ExtensionContext): void {
  const branch = ctx.sessionManager?.getBranch?.();
  if (!Array.isArray(branch)) return;
  for (let index = branch.length - 1; index >= 0 && knownRoots.size < 8; index--) {
    const entry = branch[index];
    if (entry?.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object" || (block as { type?: string }).type !== "toolCall")
        continue;
      const args = (block as { arguments?: Record<string, unknown> }).arguments;
      const pathValue = typeof args?.path === "string" ? args.path : undefined;
      if (pathValue?.startsWith("/")) {
        collectSearchRootsFromPath(pathValue, knownRoots);
      }
    }
  }
}

export function createPathLinksExtension() {
  return function pathLinksExtension(pi: ExtensionAPI): void {
    patchTextPrototype();
    patchMarkdownPrototype();

    pi.on("session_start", (_event, ctx) => {
      updateCwd(ctx);
      seedRootsFromSession(ctx);
    });
    pi.on("turn_start", (_event, ctx) => updateCwd(ctx));
    pi.on("tool_call", (event) => {
      const input = event.input as Record<string, unknown> | undefined;
      const pathValue = typeof input?.path === "string" ? input.path : undefined;
      if (pathValue?.startsWith("/")) {
        collectSearchRootsFromPath(pathValue, knownRoots);
      }
    });
  };
}

export default createPathLinksExtension();
