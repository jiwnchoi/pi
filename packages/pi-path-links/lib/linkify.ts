import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";

const ESC = "\x1b";
const BEL = "\x07";
const ANSI_OR_OSC_REGEX = new RegExp(
  `${ESC}\\]8;[^;${BEL}${ESC}]*;[^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);

const PATH_TOKEN_REGEX =
  /(?<![A-Za-z0-9_+.:/-])((?:(?:~\/|\.\.?\/|\/)(?:[A-Za-z0-9._@+-]+\/)*|(?:[A-Za-z0-9._@+-]+\/)+)[A-Za-z0-9._@+-]+(?:\.[A-Za-z0-9_-]+)?(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?)/g;

const LINE_SUFFIX_REGEX = /(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)$/;
const TRAILING_PUNCT_REGEX = /[.,;!?]+$/;
const FILE_EXT_REGEX = /\.[A-Za-z0-9]{1,12}$/;

let linkCounter = 0;

function nextLinkId(): string {
  linkCounter = (linkCounter + 1) % 1_000_000;
  return `pi-path-${linkCounter}`;
}

function splitLineSuffix(token: string): { pathPart: string; suffix: string } {
  const match = LINE_SUFFIX_REGEX.exec(token);
  if (!match) return { pathPart: token, suffix: "" };
  return {
    pathPart: token.slice(0, match.index),
    suffix: match[0],
  };
}

function isLikelyFilePath(rawPath: string): boolean {
  if (rawPath.startsWith("~/") || rawPath.startsWith("./") || rawPath.startsWith("../")) {
    return rawPath.length > 2;
  }
  if (rawPath.startsWith("/")) {
    const segments = rawPath.split("/").filter(Boolean);
    return segments.length >= 2 || FILE_EXT_REGEX.test(rawPath);
  }
  // Relative path without ./ prefix: require a file extension to avoid matching prose like "read/write".
  return FILE_EXT_REGEX.test(rawPath);
}

const EXISTS_CACHE_TTL_MS = 5000;
const existsCache = new Map<string, { exists: boolean; checkedAt: number }>();

function cachedExists(absPath: string): boolean {
  const now = Date.now();
  const cached = existsCache.get(absPath);
  if (cached && now - cached.checkedAt < EXISTS_CACHE_TTL_MS) {
    return cached.exists;
  }
  const exists = existsSync(absPath);
  if (existsCache.size > 2000) existsCache.clear();
  existsCache.set(absPath, { exists, checkedAt: now });
  return exists;
}

function toSafeFileUrl(absPath: string, followSymlinks: boolean): string {
  if (followSymlinks) {
    try {
      return pathToFileURL(realpathSync(absPath)).href;
    } catch {
      // Fall back to resolved path when realpath fails (e.g. mocked checkExists in tests).
    }
  }
  return pathToFileURL(absPath).href;
}

export interface ResolvePathOptions {
  cwd: string;
  homeDir?: string;
  /** Additional project roots to try when a relative path does not exist under `cwd`. */
  searchRoots?: readonly string[];
  /** Custom existence check (defaults to cached `existsSync`). Pass `() => true` to disable. */
  checkExists?: (absPath: string) => boolean;
}

export function resolvePathToFileUrl(
  rawPath: string,
  cwdOrOptions: string | ResolvePathOptions,
  homeDirArg?: string,
): string | undefined {
  const opts: ResolvePathOptions =
    typeof cwdOrOptions === "string" ? { cwd: cwdOrOptions, homeDir: homeDirArg } : cwdOrOptions;
  const homeDir = opts.homeDir ?? homedir();
  const checkExists = opts.checkExists ?? cachedExists;

  const { pathPart } = splitLineSuffix(rawPath);
  if (!isLikelyFilePath(pathPart)) return undefined;

  const followSymlinks = opts.checkExists === undefined;

  if (pathPart.startsWith("~/")) {
    const absPath = resolve(homeDir, pathPart.slice(2));
    return checkExists(absPath) ? toSafeFileUrl(absPath, followSymlinks) : undefined;
  }
  if (pathPart.startsWith("/")) {
    const absPath = resolve(pathPart);
    return checkExists(absPath) ? toSafeFileUrl(absPath, followSymlinks) : undefined;
  }

  const candidates = [opts.cwd, ...(opts.searchRoots ?? [])];
  for (const root of candidates) {
    if (!root) continue;
    const absPath = resolve(root, pathPart);
    if (checkExists(absPath)) {
      return toSafeFileUrl(absPath, followSymlinks);
    }
  }
  return undefined;
}

/**
 * Extracts likely workspace root directories (e.g. parent of `packages/`, `src/`, `.git`)
 * from an existing absolute file path so relative paths in other repos still resolve.
 */
export function collectSearchRootsFromPath(absPath: string, roots: Set<string>): void {
  let current = dirname(absPath);
  for (let depth = 0; depth < 8; depth++) {
    if (cachedExists(resolve(current, ".git")) || cachedExists(resolve(current, "package.json"))) {
      roots.add(current);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function wrapOsc8(displayText: string, fileUrl: string, id = nextLinkId()): string {
  return `\x1b]8;id=${id};${fileUrl}\x1b\\${displayText}\x1b]8;;\x1b\\`;
}

/**
 * Middle-truncates a file path to fit within `maxWidth` columns while preserving
 * the leading prefix (`~/` or `/`), the filename (with any `:line` suffix), and
 * as many trailing directory segments as fit.
 */
export function shortenPathForWidth(rawPath: string, maxWidth: number): string {
  if (maxWidth <= 0 || visibleWidth(rawPath) <= maxWidth) return rawPath;

  const { pathPart, suffix } = splitLineSuffix(rawPath);
  let prefix = "";
  let rest = pathPart;
  if (rest.startsWith("~/")) {
    prefix = "~/";
    rest = rest.slice(2);
  } else if (rest.startsWith("/")) {
    prefix = "/";
    rest = rest.slice(1);
  }

  const segments = rest.split("/").filter(Boolean);
  if (segments.length <= 1) return rawPath;

  const fileWithSuffix = segments[segments.length - 1] + suffix;
  const minCandidate = `${prefix}…/${fileWithSuffix}`;
  if (visibleWidth(minCandidate) > maxWidth) {
    const bareCandidate = `…/${fileWithSuffix}`;
    return visibleWidth(bareCandidate) <= maxWidth ? bareCandidate : rawPath;
  }

  const kept: string[] = [fileWithSuffix];
  for (let index = segments.length - 2; index >= 1; index--) {
    const candidate = `${prefix}…/${[segments[index], ...kept].join("/")}`;
    if (visibleWidth(candidate) <= maxWidth) {
      kept.unshift(segments[index]!);
    } else {
      break;
    }
  }

  return `${prefix}…/${kept.join("/")}`;
}

export interface LinkifyOptions {
  cwd: string;
  homeDir?: string;
  /** Additional project roots to search for relative paths. */
  searchRoots?: readonly string[];
  /** Custom existence check (defaults to cached `existsSync`). */
  checkExists?: (absPath: string) => boolean;
  /** When set, shorten paths on single-line text so the line fits within `maxLineWidth`. */
  maxLineWidth?: number;
}

function isPrecededByScheme(source: string, index: number): boolean {
  const before = source.slice(Math.max(0, index - 16), index);
  return /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*$/.test(before);
}

function linkifyPlainSegment(
  segment: string,
  resolveOptions: ResolvePathOptions,
  extraSlackToSave: number,
): { text: string; saved: number } {
  let saved = 0;
  const replaced = segment.replace(PATH_TOKEN_REGEX, (fullMatch, _group, offset: number) => {
    if (isPrecededByScheme(segment, offset)) return fullMatch;

    const trimmed = fullMatch.replace(TRAILING_PUNCT_REGEX, "");
    const trailing = fullMatch.slice(trimmed.length);
    const fileUrl = resolvePathToFileUrl(trimmed, resolveOptions);
    if (!fileUrl) return fullMatch;

    let display = trimmed;
    if (extraSlackToSave > saved) {
      const remainingToSave = extraSlackToSave - saved;
      const targetWidth = Math.max(12, visibleWidth(trimmed) - remainingToSave);
      const shortened = shortenPathForWidth(trimmed, targetWidth);
      const delta = visibleWidth(trimmed) - visibleWidth(shortened);
      if (delta > 0) {
        display = shortened;
        saved += delta;
      }
    }

    return wrapOsc8(display, fileUrl) + trailing;
  });

  return { text: replaced, saved };
}

/**
 * Adds OSC 8 `file://` hyperlinks to file paths in ANSI-styled text.
 * Leaves existing OSC 8 hyperlinks and URLs untouched.
 */
export function linkifyLine(line: string, options: LinkifyOptions): string {
  if (!line || !line.includes("/")) return line;

  const resolveOptions: ResolvePathOptions = {
    cwd: options.cwd,
    homeDir: options.homeDir ?? homedir(),
    searchRoots: options.searchRoots,
    checkExists: options.checkExists,
  };
  const overflow =
    options.maxLineWidth && options.maxLineWidth > 0
      ? Math.max(0, visibleWidth(line) - options.maxLineWidth)
      : 0;

  let result = "";
  let cursor = 0;
  let inHyperlink = false;
  let totalSaved = 0;

  ANSI_OR_OSC_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_OR_OSC_REGEX.exec(line)) !== null) {
    const start = match.index;
    const code = match[0];

    if (start > cursor) {
      const plain = line.slice(cursor, start);
      if (inHyperlink) {
        result += plain;
      } else {
        const processed = linkifyPlainSegment(
          plain,
          resolveOptions,
          Math.max(0, overflow - totalSaved),
        );
        result += processed.text;
        totalSaved += processed.saved;
      }
    }

    result += code;
    if (code.startsWith("\x1b]8;")) {
      const secondSemicolon = code.indexOf(";", 4);
      const terminatorIndex = code.endsWith("\x07") ? code.length - 1 : code.length - 2;
      const url = secondSemicolon >= 0 ? code.slice(secondSemicolon + 1, terminatorIndex) : "";
      inHyperlink = url.length > 0;
    }

    cursor = start + code.length;
  }

  if (cursor < line.length) {
    const tail = line.slice(cursor);
    if (inHyperlink) {
      result += tail;
    } else {
      const processed = linkifyPlainSegment(
        tail,
        resolveOptions,
        Math.max(0, overflow - totalSaved),
      );
      result += processed.text;
    }
  }

  return result;
}

export function linkifyText(text: string, options: LinkifyOptions): string {
  if (!text || !text.includes("/")) return text;
  const lines = text.split("\n");
  return lines.map((line) => linkifyLine(line, options)).join("\n");
}
