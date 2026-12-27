import { describe, expect, it } from "vitest";
import { Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  linkifyLine,
  linkifyText,
  resolvePathToFileUrl,
  shortenPathForWidth,
} from "../lib/linkify.ts";
import { createPathLinksExtension } from "../extensions/path-links.ts";

const HOME = "/Users/tester";
const CWD = "/Users/tester/personal/pi";
const ALWAYS_EXISTS = () => true;

describe("pi-path-links", () => {
  it("resolves existing home, absolute, and relative file paths to file:// URLs", () => {
    expect(
      resolvePathToFileUrl("~/personal/pi/README.md", {
        cwd: CWD,
        homeDir: HOME,
        checkExists: ALWAYS_EXISTS,
      }),
    ).toBe("file:///Users/tester/personal/pi/README.md");
    expect(
      resolvePathToFileUrl("/Users/tester/app.ts:42:10", {
        cwd: CWD,
        homeDir: HOME,
        checkExists: ALWAYS_EXISTS,
      }),
    ).toBe("file:///Users/tester/app.ts");
    expect(
      resolvePathToFileUrl("packages/pi-path-links/lib/linkify.ts#L12", {
        cwd: CWD,
        homeDir: HOME,
        checkExists: ALWAYS_EXISTS,
      }),
    ).toBe("file:///Users/tester/personal/pi/packages/pi-path-links/lib/linkify.ts");
    expect(
      resolvePathToFileUrl("read/write", {
        cwd: CWD,
        homeDir: HOME,
        checkExists: ALWAYS_EXISTS,
      }),
    ).toBeUndefined();
  });

  it("falls back to searchRoots and skips nonexistent targets", () => {
    const existing = new Set(["/Users/tester/personal/pi/packages/pi-path-links/lib/linkify.ts"]);
    const checkExists = (absPath: string) => existing.has(absPath);

    expect(
      resolvePathToFileUrl("packages/pi-path-links/lib/linkify.ts", {
        cwd: "/Users/tester/.pi",
        homeDir: HOME,
        searchRoots: ["/Users/tester/personal/pi"],
        checkExists,
      }),
    ).toBe("file:///Users/tester/personal/pi/packages/pi-path-links/lib/linkify.ts");

    expect(
      resolvePathToFileUrl("packages/nonexistent/file.ts", {
        cwd: "/Users/tester/.pi",
        homeDir: HOME,
        searchRoots: ["/Users/tester/personal/pi"],
        checkExists,
      }),
    ).toBeUndefined();
  });

  it("shortens long paths in the middle while keeping filename and trailing dirs", () => {
    const longPath = "~/personal/pi/packages/pi-input-condense/extensions/input-condense.ts";
    expect(shortenPathForWidth(longPath, 40)).toBe("~/…/extensions/input-condense.ts");
    expect(shortenPathForWidth(longPath, 24)).toBe("~/…/input-condense.ts");
    expect(shortenPathForWidth(longPath, 100)).toBe(longPath);
  });

  it("keeps OSC 8 hyperlinks clickable on every wrapped line via wrapTextWithAnsi", () => {
    const longPath = "~/personal/pi/packages/pi-input-condense/extensions/input-condense.ts";
    const linked = linkifyLine(`edit ${longPath}`, {
      cwd: CWD,
      homeDir: HOME,
      checkExists: ALWAYS_EXISTS,
    });
    const wrapped = wrapTextWithAnsi(linked, 30);
    const pathLines = wrapped.filter((line) => line.trim() !== "edit");
    expect(pathLines.length).toBeGreaterThan(1);
    for (const line of pathLines) {
      expect(line).toContain(
        "file:///Users/tester/personal/pi/packages/pi-input-condense/extensions/input-condense.ts",
      );
      expect(line).toContain("\x1b]8;;\x1b\\");
    }
  });

  it("middle-truncates narrow single-line tool headers while preserving the full file:// target", () => {
    const line =
      "edit ~/personal/pi/packages/pi-input-condense/extensions/input-condense.ts (13 lines)";
    const linked = linkifyText(line, {
      cwd: CWD,
      homeDir: HOME,
      maxLineWidth: 50,
      checkExists: ALWAYS_EXISTS,
    });
    expect(visibleWidth(linked)).toBeLessThanOrEqual(50);
    expect(linked).toContain("~/…/extensions/input-condense.ts");
    expect(linked).toContain(
      "file:///Users/tester/personal/pi/packages/pi-input-condense/extensions/input-condense.ts",
    );
  });

  it("does not double-wrap existing OSC 8 links or http URLs", () => {
    const existing = "\x1b]8;;https://example.com/a/b.ts\x1b\\~/personal/pi/a.ts\x1b]8;;\x1b\\";
    expect(linkifyLine(existing, { cwd: CWD, homeDir: HOME, checkExists: ALWAYS_EXISTS })).toBe(
      existing,
    );

    const urlLine = "see https://github.com/jiwnchoi/pi/blob/main/README.md for details";
    expect(linkifyLine(urlLine, { cwd: CWD, homeDir: HOME, checkExists: ALWAYS_EXISTS })).toBe(
      urlLine,
    );
  });

  it("patches Text.prototype.render to linkify and fit narrow existing paths", () => {
    const handlers = new Map<string, (event: unknown, ctx: { cwd: string }) => void>();
    const ext = createPathLinksExtension();
    ext({
      on(name: string, fn: (event: unknown, ctx: { cwd: string }) => void) {
        handlers.set(name, fn);
      },
    } as never);
    handlers.get("session_start")?.({}, { cwd: process.cwd() });

    const realFile = `${process.cwd()}/packages/pi-path-links/lib/linkify.ts`;
    const text = new Text(`edit ${realFile} (13 lines)`, 0, 0);
    const rendered = text.render(52);
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toContain("file://");
    expect(rendered[0]).toContain("…/");
  });
});
