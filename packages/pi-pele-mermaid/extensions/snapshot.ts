/** Local vector snapshots. OSC 8 links let Pi/terminal launch the OS default image handler. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TuiAltScreen } from "@earendil-works/pi-tui";

const SNAPSHOT_CACHE_LIMIT = 256;
const IMAGE_SNAPSHOT_LIMIT = 256;
const ensuredDirs = new Set<string>();
const savedUrls = new Map<string, string>();
const imageSnapshots = new Map<number, { url: string; columns: number; rows: number }>();
const OPEN_URL_PATCH_KEY = Symbol.for("pi-pele-mermaid.open-url.v3");

export function snapshotDirectory(): string {
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  return join(base, "pele-mermaid");
}

export function clearSnapshotCache(): void {
  ensuredDirs.clear();
  savedUrls.clear();
}

export function clearImageSnapshots(): void {
  imageSnapshots.clear();
}

export function registerSnapshotImage(
  imageId: number,
  url: string | undefined,
  columns: number,
  rows: number,
): void {
  if (!url) return;
  imageSnapshots.delete(imageId);
  imageSnapshots.set(imageId, { url, columns, rows });
  if (imageSnapshots.size > IMAGE_SNAPSHOT_LIMIT) {
    const oldest = imageSnapshots.keys().next().value;
    if (oldest !== undefined) imageSnapshots.delete(oldest);
  }
}

function stripAnsi(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const esc = text.indexOf("\x1b", index);
    if (esc === -1) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, esc);
    const next = text[esc + 1];
    if (next === "[") {
      let end = esc + 2;
      while (end < text.length && !/[A-Za-z]/.test(text[end]!)) end += 1;
      index = end < text.length ? end + 1 : text.length;
    } else if (next === "]" || next === "_") {
      const bel = next === "]" ? text.indexOf("\x07", esc + 2) : -1;
      const st = text.indexOf("\x1b\\", esc + 2);
      if (bel !== -1 && (st === -1 || bel < st)) index = bel + 1;
      else if (st !== -1) index = st + 2;
      else break;
    } else {
      index = esc + 2;
    }
  }
  return out;
}

function extractKittyControls(line: string, apcIndex: number): string | undefined {
  const start = apcIndex + 3;
  const semi = line.indexOf(";", start);
  const st = line.indexOf("\x1b\\", start);
  let end = -1;
  if (semi !== -1 && (st === -1 || semi < st)) end = semi;
  else if (st !== -1) end = st;
  return end === -1 ? undefined : line.slice(start, end);
}

/**
 * Finds the snapshot URL for an anchored Kitty image covering screen coordinates `(col, row)`.
 * Scans upward across reserved blank rows (ignoring a trailing scrollbar cell) to locate the
 * anchor APC/placement line.
 */
export function findSnapshotUrlAt(screen: string[], col: number, row: number): string | undefined {
  if (imageSnapshots.size === 0 || row < 0 || row >= screen.length || col < 0) return undefined;
  for (let current = row; current >= 0; current -= 1) {
    const line = screen[current] ?? "";
    const apcIndex = line.indexOf("\x1b_G");
    if (apcIndex !== -1) {
      const controls = extractKittyControls(line, apcIndex);
      if (!controls) return undefined;
      const idMatch = /(?:^|,)i=(\d+)(?:,|$)/.exec(controls);
      if (!idMatch) return undefined;
      const entry = imageSnapshots.get(Number.parseInt(idMatch[1]!, 10));
      if (!entry) return undefined;
      const colsMatch = /(?:^|,)c=(\d+)(?:,|$)/.exec(controls);
      const rowsMatch = /(?:^|,)r=(\d+)(?:,|$)/.exec(controls);
      const columns = colsMatch ? Number.parseInt(colsMatch[1]!, 10) : entry.columns;
      const rows = rowsMatch ? Number.parseInt(rowsMatch[1]!, 10) : entry.rows;
      const left = stripAnsi(line.slice(0, apcIndex)).length;
      if (row < current + rows && col >= left && col < left + columns) {
        return entry.url;
      }
      return undefined;
    }
    const plain = stripAnsi(line);
    if (plain.length > 0 && plain.slice(0, -1).trim() !== "") return undefined;
  }
  return undefined;
}

/**
 * Returns the local filesystem path when `url` points to a pele-mermaid SVG snapshot,
 * or `undefined` for all other URLs.
 */
export function resolveSnapshotFilePath(url: string): string | undefined {
  if (!url.startsWith("file://")) return undefined;
  try {
    const filePath = fileURLToPath(url);
    const dir = snapshotDirectory();
    const matchesDir =
      filePath.startsWith(`${dir}${sep}`) ||
      (dir.startsWith("/tmp") && filePath.startsWith(`/private${dir}${sep}`));
    if (matchesDir && filePath.endsWith(".svg")) return filePath;
  } catch {
    // Ignore malformed file URLs.
  }
  return undefined;
}

/**
 * Opens a pele-mermaid SVG snapshot directly with the OS default application.
 * Pi's built-in `openBrowser` intentionally runs `open -R` (Finder reveal) for `file://` URLs,
 * so SVG snapshots owned by this extension launch `open <path>` directly instead.
 */
export function openSnapshotFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const [command, args] =
    platform === "darwin"
      ? ["open", [filePath]]
      : platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", filePath]]
        : ["xdg-open", [filePath]];
  spawn(command, args, { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

interface AltScreenLike {
  openUrl?: (url: string) => void;
  pressedUrl?: string;
  previousScreen?: string[];
  terminal?: { rows: number; columns: number };
}

interface MouseEventLike {
  button?: number;
  release?: boolean;
  x?: number;
  y?: number;
}

interface OpenUrlPatchState {
  wrapped: WeakSet<(url: string) => void>;
}

/**
 * Wraps Pi's TuiAltScreen mouse handler once so:
 * 1) Clicking anywhere on an anchored Kitty diagram activates its snapshot link without an
 *    extra "Open SVG" text row below the image.
 * 2) Clicking a pele-mermaid SVG snapshot launches `open <path>` directly instead of Finder.
 */
export function installSnapshotOpenPass(): void {
  const proto = TuiAltScreen.prototype as unknown as Record<PropertyKey, unknown>;
  if (proto[OPEN_URL_PATCH_KEY]) return;
  const original = proto.handleSelectionMouseEvent;
  if (typeof original !== "function") return;
  const patchState: OpenUrlPatchState = { wrapped: new WeakSet() };
  proto[OPEN_URL_PATCH_KEY] = patchState;
  proto.handleSelectionMouseEvent = function patchedHandleSelectionMouseEvent(
    this: AltScreenLike,
    event: MouseEventLike,
    ...rest: unknown[]
  ): unknown {
    const currentOpen = this.openUrl;
    if (typeof currentOpen === "function" && !patchState.wrapped.has(currentOpen)) {
      const wrappedOpen = (url: string) => {
        const snapshotPath = resolveSnapshotFilePath(url);
        if (snapshotPath) {
          openSnapshotFile(snapshotPath);
          return;
        }
        currentOpen(url);
      };
      patchState.wrapped.add(wrappedOpen);
      this.openUrl = wrappedOpen;
    }
    const result = (original as (...inner: unknown[]) => unknown).apply(this, [event, ...rest]);
    const button = (event?.button ?? 0) & 3;
    const isPress = !event?.release && ((event?.button ?? 0) & 32) === 0 && button === 0;
    if (
      isPress &&
      !this.pressedUrl &&
      Array.isArray(this.previousScreen) &&
      typeof event.x === "number" &&
      typeof event.y === "number"
    ) {
      const maxRow = (this.terminal?.rows ?? this.previousScreen.length) - 1;
      const maxCol = (this.terminal?.columns ?? 1000) - 1;
      const row = Math.max(0, Math.min(maxRow, event.y));
      const col = Math.max(0, Math.min(maxCol, event.x));
      const hitUrl = findSnapshotUrlAt(this.previousScreen, col, row);
      if (hitUrl) this.pressedUrl = hitUrl;
    }
    return result;
  };
}

/** Snapshots persist across reload/session changes so scrollback links remain valid. */
export function saveSnapshot(svg: string): string | undefined {
  const directory = snapshotDirectory();
  const digest = createHash("sha256").update(svg).digest("hex").slice(0, 32);
  const cacheKey = `${directory}\0${digest}`;
  const cachedUrl = savedUrls.get(cacheKey);
  if (cachedUrl) return cachedUrl;
  const path = join(directory, `${digest}.svg`);
  try {
    if (!ensuredDirs.has(directory)) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      ensuredDirs.add(directory);
    }
    try {
      writeFileSync(path, svg, { flag: "wx", mode: 0o600 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        ensuredDirs.add(directory);
        try {
          writeFileSync(path, svg, { flag: "wx", mode: 0o600 });
        } catch (retryError) {
          if ((retryError as NodeJS.ErrnoException).code !== "EEXIST") throw retryError;
        }
      } else if (code !== "EEXIST") {
        throw error;
      }
    }
    const url = pathToFileURL(path).href;
    savedUrls.set(cacheKey, url);
    if (savedUrls.size > SNAPSHOT_CACHE_LIMIT) {
      const oldest = savedUrls.keys().next().value;
      if (oldest !== undefined) savedUrls.delete(oldest);
    }
    return url;
  } catch {
    // Snapshot storage must never prevent the diagram from rendering.
    return undefined;
  }
}

/** Fullscreen Pi opens on click via `open` on macOS; regular terminals own modifier-click. */
export function linkImageLines(
  lines: string[],
  url: string | undefined,
  _left: number,
  placeholders: boolean,
): string[] {
  if (!url) return lines;
  if (placeholders) {
    const start = `\x1b]8;;${url}\x1b\\`;
    const end = "\x1b]8;;\x1b\\";
    return lines.map((line) => `${start}${line}${end}`);
  }
  // Anchored image rows must remain empty for Pi's viewport clipping and scrollback scanner;
  // clicking anywhere on the image area is handled via `installSnapshotOpenPass`.
  return lines;
}
