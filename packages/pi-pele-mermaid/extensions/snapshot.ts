/** Local vector snapshots. OSC 8 links let Pi/terminal launch the OS default image handler. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getOsc8LinkAtColumn,
  sliceByColumn,
  stripTerminalSequences,
  TuiAltScreen,
} from "@earendil-works/pi-tui";

const SNAPSHOT_CACHE_LIMIT = 256;
const IMAGE_SNAPSHOT_LIMIT = 256;
const ensuredDirs = new Set<string>();
const savedUrls = new Map<string, string>();
interface SnapshotImageEntry {
  url?: string;
  columns: number;
  rows: number;
  source?: string;
}
const imageSnapshots = new Map<number, SnapshotImageEntry>();
const OPEN_URL_PATCH_KEY = Symbol.for("pi-pele-mermaid.open-url.v5");
const POINTER_SHAPE_ON = "\x1b]22;pointer\x1b\\";
const POINTER_SHAPE_RESET = "\x1b]22;\x1b\\";
const KITTY_PLACEHOLDER = String.fromCodePoint(0x10_ee_ee);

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
  source?: string,
): void {
  if (!url && !source) return;
  imageSnapshots.delete(imageId);
  imageSnapshots.set(imageId, { url, columns, rows, source });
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

interface ImageBlockHit {
  imageId: number;
  anchorRow: number;
  endRow: number;
  source: string;
}

function findImageBlockAtRow(lines: string[], row: number): ImageBlockHit | undefined {
  if (imageSnapshots.size === 0 || row < 0 || row >= lines.length) return undefined;
  for (let current = row; current >= 0; current -= 1) {
    const line = lines[current] ?? "";
    const apcIndex = line.indexOf("\x1b_G");
    if (apcIndex !== -1) {
      const controls = extractKittyControls(line, apcIndex);
      if (!controls) return undefined;
      const idMatch = /(?:^|,)i=(\d+)(?:,|$)/.exec(controls);
      if (!idMatch) return undefined;
      const imageId = Number.parseInt(idMatch[1]!, 10);
      const entry = imageSnapshots.get(imageId);
      if (!entry?.source) return undefined;
      const rowsMatch = /(?:^|,)r=(\d+)(?:,|$)/.exec(controls);
      const rows = rowsMatch ? Number.parseInt(rowsMatch[1]!, 10) : entry.rows;
      const isVirtual = /(?:^|,)U=1(?:,|$)/.test(controls);
      const endRow = isVirtual ? current + rows : current + Math.max(0, rows - 1);
      if (row <= endRow) {
        return { imageId, anchorRow: current, endRow, source: entry.source };
      }
      return undefined;
    }
    if (line.includes(KITTY_PLACEHOLDER)) continue;
    const plain = stripAnsi(line);
    if (plain.length > 0 && plain.slice(0, -1).trim() !== "") return undefined;
  }
  return undefined;
}

/**
 * Replaces any diagram rows covered by a text selection `[startRow..endRow]` with their original
 * fenced Mermaid source blocks. Returns `undefined` when the selection contains no diagrams.
 */
export function extractSelectionWithMermaid(
  lines: string[],
  startRow: number,
  endRow: number,
  extractTextRow: (row: number) => string,
): string | undefined {
  if (imageSnapshots.size === 0) return undefined;
  const clampedStart = Math.max(0, startRow);
  const clampedEnd = Math.min(lines.length - 1, endRow);
  if (clampedStart > clampedEnd) return undefined;

  let hasDiagram = false;
  const seenImages = new Set<number>();
  const out: string[] = [];

  for (let row = clampedStart; row <= clampedEnd; row += 1) {
    const hit = findImageBlockAtRow(lines, row);
    if (hit) {
      hasDiagram = true;
      if (!seenImages.has(hit.imageId)) {
        seenImages.add(hit.imageId);
        out.push(`\`\`\`mermaid\n${hit.source}\n\`\`\``);
      }
      row = Math.min(clampedEnd, hit.endRow);
      continue;
    }
    out.push(extractTextRow(row));
  }

  if (!hasDiagram) return undefined;
  const text = out.join("\n");
  return text.length === 0 ? undefined : text;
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

interface LayoutBoxLike {
  scrollView?: unknown;
  scrollContentLines?: string[];
  children?: LayoutBoxLike[];
}

interface SelectionPointLike {
  row: number;
  col: number;
  scrollView?: unknown;
}

interface SelectionBoundsLike {
  start: SelectionPointLike;
  end: SelectionPointLike;
}

interface AltScreenLike {
  openUrl?: (url: string) => void;
  pressedUrl?: string;
  previousScreen?: string[];
  currentLayout?: { root?: LayoutBoxLike };
  hasOverlay?: () => boolean;
  getSelectionBounds?: () => SelectionBoundsLike | undefined;
  getSelectionColumns?: (
    line: string,
    row: number,
    selection: SelectionBoundsLike,
  ) => { start: number; end: number };
  terminal?: { rows: number; columns: number; write?: (data: string) => void };
}

function findScrollViewLines(
  node: LayoutBoxLike | undefined,
  target: unknown,
): string[] | undefined {
  if (!node) return undefined;
  if (node.scrollView === target) return node.scrollContentLines;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findScrollViewLines(child, target);
      if (found) return found;
    }
  }
  return undefined;
}

interface MouseEventLike {
  button?: number;
  release?: boolean;
  x?: number;
  y?: number;
}

interface OpenUrlPatchState {
  wrapped: WeakSet<(url: string) => void>;
  pointerActive: WeakMap<AltScreenLike, boolean>;
}

function setPointerCursor(
  instance: AltScreenLike,
  state: OpenUrlPatchState,
  active: boolean,
): void {
  const current = state.pointerActive.get(instance) ?? false;
  if (current === active) return;
  state.pointerActive.set(instance, active);
  instance.terminal?.write?.(active ? POINTER_SHAPE_ON : POINTER_SHAPE_RESET);
}

/** Checks whether screen cell `(col, row)` hovers over any clickable diagram snapshot. */
export function isHoveringSnapshot(screen: string[], col: number, row: number): boolean {
  if (row < 0 || row >= screen.length || col < 0) return false;
  if (findSnapshotUrlAt(screen, col, row) !== undefined) return true;
  const oscUrl = getOsc8LinkAtColumn(screen[row] ?? "", col);
  return oscUrl !== undefined && resolveSnapshotFilePath(oscUrl) !== undefined;
}

/**
 * Wraps Pi's TuiAltScreen mouse handlers once so:
 * 1) Clicking anywhere on an anchored Kitty diagram activates its snapshot link without an
 *    extra "Open SVG" text row below the image.
 * 2) Clicking a pele-mermaid SVG snapshot launches `open <path>` directly instead of Finder.
 * 3) Hovering over a diagram toggles the terminal pointer shape via OSC 22.
 */
export function installSnapshotOpenPass(): void {
  const proto = TuiAltScreen.prototype as unknown as Record<PropertyKey, unknown>;
  if (proto[OPEN_URL_PATCH_KEY]) return;
  const originalSelection = proto.handleSelectionMouseEvent;
  if (typeof originalSelection !== "function") return;
  const patchState: OpenUrlPatchState = {
    wrapped: new WeakSet(),
    pointerActive: new WeakMap(),
  };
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
    const result = (originalSelection as (...inner: unknown[]) => unknown).apply(this, [
      event,
      ...rest,
    ]);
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

  const originalMouse = proto.handleMouseEvent;
  if (typeof originalMouse === "function") {
    proto.handleMouseEvent = function patchedHandleMouseEvent(
      this: AltScreenLike,
      raw: MouseEventLike,
      ...rest: unknown[]
    ): unknown {
      const result = (originalMouse as (...inner: unknown[]) => unknown).apply(this, [
        raw,
        ...rest,
      ]);
      const isMotion = ((raw?.button ?? 0) & 32) !== 0;
      const isMove = !raw?.release && isMotion && ((raw?.button ?? 0) & 3) === 3;
      if (isMove && Array.isArray(this.previousScreen)) {
        if (this.hasOverlay?.()) {
          setPointerCursor(this, patchState, false);
        } else if (typeof raw.x === "number" && typeof raw.y === "number") {
          const maxRow = (this.terminal?.rows ?? this.previousScreen.length) - 1;
          const maxCol = (this.terminal?.columns ?? 1000) - 1;
          const row = Math.max(0, Math.min(maxRow, raw.y));
          const col = Math.max(0, Math.min(maxCol, raw.x));
          setPointerCursor(this, patchState, isHoveringSnapshot(this.previousScreen, col, row));
        }
      }
      return result;
    };
  }

  const originalStop = proto.beforeTerminalStop;
  if (typeof originalStop === "function") {
    proto.beforeTerminalStop = function patchedBeforeTerminalStop(
      this: AltScreenLike,
      ...args: unknown[]
    ): unknown {
      setPointerCursor(this, patchState, false);
      return (originalStop as (...inner: unknown[]) => unknown).apply(this, args);
    };
  }

  const originalSelectionText = proto.getActiveSelectionText;
  if (typeof originalSelectionText === "function") {
    proto.getActiveSelectionText = function patchedGetActiveSelectionText(
      this: AltScreenLike,
    ): string | undefined {
      const selection = this.getSelectionBounds?.();
      if (selection && imageSnapshots.size > 0) {
        const sourceLines = selection.start.scrollView
          ? findScrollViewLines(this.currentLayout?.root, selection.start.scrollView)
          : this.previousScreen;
        if (sourceLines) {
          const withMermaid = extractSelectionWithMermaid(
            sourceLines,
            selection.start.row,
            selection.end.row,
            (row) => {
              const line = sourceLines[row] ?? "";
              const columns = this.getSelectionColumns?.(line, row, selection) ?? {
                start: 0,
                end: line.length,
              };
              return stripTerminalSequences(
                sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true),
              ).trimEnd();
            },
          );
          if (withMermaid !== undefined) return withMermaid;
        }
      }
      return (originalSelectionText as () => string | undefined).call(this);
    };
  }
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
