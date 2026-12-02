import type { ModelSelection, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";

const MEMORY_INDEX_MAX_LINES = 200;
const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
const MEMORY_SCAN_MAX_FILES = 200;
const MEMORY_HEADER_SCAN_LINES = 30;
const MEMORY_RECALL_MAX_FILES = 5;
const MEMORY_RECALLED_BODY_MAX_CHARS = 4_000;
const DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const DREAM_MIN_EVENTS = 5;
const DREAM_LOCK_STALE_MS = 60 * 60 * 1_000;
const MEMORY_SIDE_QUERY_TIMEOUT = "6 seconds";
const DAY_MS = 24 * 60 * 60 * 1_000;

export type MasterMemoryType = "user" | "feedback" | "project" | "reference" | "agent" | "other";

export interface MemoryFileHeader {
  readonly relativePath: string;
  readonly fullPath: string;
  readonly name: string;
  readonly description: string;
  readonly type: MasterMemoryType;
  readonly modifiedAtMs: number;
}

export interface MemoryIndexResult {
  readonly content: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly totalBytes: number;
}

export interface MasterDreamState {
  readonly lastDreamAt: string | null;
  readonly eventsSinceDream: number;
  readonly completedThreadIds: ReadonlyArray<string>;
  readonly lock: {
    readonly pid: number;
    readonly startedAt: string;
  } | null;
}

const VALID_MEMORY_TYPES = new Set<MasterMemoryType>([
  "user",
  "feedback",
  "project",
  "reference",
  "agent",
]);

function stripLeadingFrontmatterAndHtmlComments(raw: string): string {
  let remaining = raw.replace(/^\uFEFF/, "");
  if (remaining.startsWith("---\n") || remaining.startsWith("---\r\n")) {
    const closeMatch = /\r?\n---(?:\r?\n|$)/.exec(remaining.slice(3));
    if (closeMatch !== null) {
      remaining = remaining.slice(3 + closeMatch.index + closeMatch[0].length);
    }
  }
  return remaining.replace(/<!--[\s\S]*?-->/g, "");
}

/**
 * Truncates MEMORY.md to the first 200 lines or 25 KB (excluding frontmatter and HTML comments
 * from the budget) and appends an explicit warning when lines are dropped.
 */
export function truncateMemoryIndex(raw: string): MemoryIndexResult {
  const effective = stripLeadingFrontmatterAndHtmlComments(raw).trim();
  if (effective.length === 0) {
    return { content: "", truncated: false, totalLines: 0, totalBytes: 0 };
  }
  const allLines = effective.split(/\r?\n/);
  const totalLines = allLines.length;
  const totalBytes = Buffer.byteLength(effective, "utf8");
  if (totalLines <= MEMORY_INDEX_MAX_LINES && totalBytes <= MEMORY_INDEX_MAX_BYTES) {
    return { content: effective, truncated: false, totalLines, totalBytes };
  }

  const kept: Array<string> = [];
  let bytesUsed = 0;
  for (const line of allLines) {
    if (kept.length >= MEMORY_INDEX_MAX_LINES) break;
    const lineBytes = Buffer.byteLength(kept.length === 0 ? line : `\n${line}`, "utf8");
    if (bytesUsed + lineBytes > MEMORY_INDEX_MAX_BYTES) break;
    kept.push(line);
    bytesUsed += lineBytes;
  }

  const notice = `[WARNING: MEMORY.md exceeded the ${MEMORY_INDEX_MAX_LINES}-line / 25 KB startup cap (${totalLines} lines, ${totalBytes} bytes). Entries below the cut were omitted; run /dream or prune MEMORY.md under 140 lines.]`;
  return {
    content: `${kept.join("\n")}\n\n${notice}`,
    truncated: true,
    totalLines,
    totalBytes,
  };
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Parses only the leading header window (first 30 lines) of a memory topic file. */
export function parseMemoryFrontmatter(
  content: string,
  fallbackName: string,
): {
  readonly name: string;
  readonly description: string;
  readonly type: MasterMemoryType;
  readonly modifiedIso: string | null;
} {
  const headLines = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .slice(0, MEMORY_HEADER_SCAN_LINES);
  let name = fallbackName;
  let description = "";
  let type: MasterMemoryType = "other";
  let modifiedIso: string | null = null;

  let bodyStartIndex = 0;
  if (headLines[0]?.trim() === "---") {
    const endIndex = headLines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (endIndex > 0) {
      for (const line of headLines.slice(1, endIndex)) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = unquoteYamlScalar(line.slice(colon + 1));
        if (!value) continue;
        if (key === "name") name = value;
        else if (key === "description") description = value;
        else if (key === "type") {
          const normalized = value.toLowerCase() as MasterMemoryType;
          if (VALID_MEMORY_TYPES.has(normalized)) type = normalized;
        } else if (key === "modified") {
          modifiedIso = value;
        }
      }
      bodyStartIndex = endIndex + 1;
    }
  }

  if (!description) {
    for (const line of headLines.slice(bodyStartIndex)) {
      const cleaned = line.replace(/^#+\s*/, "").trim();
      if (cleaned.length > 0) {
        description = cleaned.slice(0, 140);
        break;
      }
    }
  }

  return {
    name: name.slice(0, 80),
    description: description.slice(0, 180),
    type,
    modifiedIso,
  };
}

function formatMemoryFreshness(
  modifiedAtMs: number,
  nowMs: number,
): { readonly label: string; readonly stale: boolean } {
  const ageDays = Math.max(0, Math.floor((nowMs - modifiedAtMs) / DAY_MS));
  if (ageDays === 0) return { label: "today", stale: false };
  if (ageDays <= 7) return { label: `${ageDays}d ago`, stale: true };
  return { label: `stale: ${ageDays}d ago`, stale: true };
}

function formatMemoryManifest(headers: ReadonlyArray<MemoryFileHeader>, nowMs: number): string {
  if (headers.length === 0) return "";
  return headers
    .map((header) => {
      const freshness = formatMemoryFreshness(header.modifiedAtMs, nowMs);
      const summary = header.description ? `: ${header.description}` : "";
      return `- ${header.relativePath} [${header.type}, ${freshness.label}] (${header.name})${summary}`;
    })
    .join("\n");
}

function buildSelectorPrompt(input: { readonly query: string; readonly manifest: string }): string {
  return [
    "You are a strict memory selector for a personal Master assistant.",
    "Given the user's current message and a manifest of available memory topic files, return ONLY a JSON array of up to 5 exact relative file paths that are unmistakably useful for handling this message.",
    "Return [] if no memory is clearly needed. Never invent paths that are not in the manifest.",
    "",
    "<user_message>",
    input.query.slice(0, 2_000),
    "</user_message>",
    "",
    "<memory_manifest>",
    input.manifest,
    "</memory_manifest>",
    "",
    'Reply with a JSON array of strings only, e.g. ["memory/feedback-testing.md"].',
  ].join("\n");
}

export function parseSelectedMemoryPaths(
  raw: string,
  allowedPaths: ReadonlySet<string>,
): ReadonlyArray<string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const candidates: Array<string> = [];
  const tryCollect = (parsed: unknown) => {
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string") candidates.push(item.trim());
      }
      return true;
    }
    if (parsed !== null && typeof parsed === "object") {
      for (const value of Object.values(parsed as Record<string, unknown>)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === "string") candidates.push(item.trim());
          }
          return true;
        }
      }
    }
    return false;
  };

  try {
    tryCollect(JSON.parse(trimmed));
  } catch {
    const arrayMatch = /\[[\s\S]*?\]/.exec(trimmed);
    if (arrayMatch !== null) {
      try {
        tryCollect(JSON.parse(arrayMatch[0]));
      } catch {
        // Ignore unparseable model output and fall back cleanly.
      }
    }
  }

  const verified: Array<string> = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = candidate.replaceAll("\\", "/");
    if (!allowedPaths.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    verified.push(normalized);
    if (verified.length >= MEMORY_RECALL_MAX_FILES) break;
  }
  return verified;
}

export function shouldTriggerAutoDream(state: MasterDreamState, nowMs: number): boolean {
  if (state.eventsSinceDream < DREAM_MIN_EVENTS) return false;
  if (state.lock !== null) {
    const lockMs = Date.parse(state.lock.startedAt);
    if (Number.isFinite(lockMs) && nowMs - lockMs < DREAM_LOCK_STALE_MS) {
      return false;
    }
  }
  if (state.lastDreamAt !== null) {
    const lastMs = Date.parse(state.lastDreamAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < DREAM_MIN_INTERVAL_MS) {
      return false;
    }
  }
  return true;
}

const DEFAULT_DREAM_STATE: MasterDreamState = {
  lastDreamAt: null,
  eventsSinceDream: 0,
  completedThreadIds: [],
  lock: null,
};

function parseDreamState(raw: string): MasterDreamState {
  try {
    const parsed = JSON.parse(raw) as Partial<MasterDreamState>;
    const completedThreadIds = Array.isArray(parsed.completedThreadIds)
      ? parsed.completedThreadIds.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )
      : [];
    const parsedEvents =
      typeof parsed.eventsSinceDream === "number" && Number.isFinite(parsed.eventsSinceDream)
        ? Math.max(0, Math.floor(parsed.eventsSinceDream))
        : 0;
    return {
      lastDreamAt: typeof parsed.lastDreamAt === "string" ? parsed.lastDreamAt : null,
      eventsSinceDream: Math.max(parsedEvents, completedThreadIds.length),
      completedThreadIds,
      lock:
        parsed.lock !== null &&
        typeof parsed.lock === "object" &&
        typeof parsed.lock.pid === "number" &&
        typeof parsed.lock.startedAt === "string"
          ? { pid: parsed.lock.pid, startedAt: parsed.lock.startedAt }
          : null,
    };
  } catch {
    return DEFAULT_DREAM_STATE;
  }
}

function serializeDreamState(state: MasterDreamState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

export class MasterMemoryService extends Context.Service<
  MasterMemoryService,
  {
    readonly readMemoryContext: (masterRoot: string) => Effect.Effect<{
      readonly memoryIndex: string;
      readonly headers: ReadonlyArray<MemoryFileHeader>;
      readonly memoryManifest: string;
    }>;
    readonly recallForTurn: (input: {
      readonly threadId: ThreadId;
      readonly masterRoot: string;
      readonly query: string;
      readonly modelSelection: ModelSelection;
    }) => Effect.Effect<string>;
    readonly clearSurfaced: (threadId: ThreadId) => Effect.Effect<void>;
    readonly readDreamState: (masterRoot: string) => Effect.Effect<MasterDreamState>;
    readonly recordDreamSignal: (
      masterRoot: string,
      completedThreadId?: string,
    ) => Effect.Effect<MasterDreamState>;
    readonly tryAcquireDreamLock: (masterRoot: string) => Effect.Effect<boolean>;
    readonly completeDreamPass: (masterRoot: string) => Effect.Effect<void>;
    readonly releaseDreamLock: (masterRoot: string) => Effect.Effect<void>;
  }
>()("t3/workspace/MasterMemoryService") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const textGeneration = Option.getOrUndefined(
    yield* Effect.serviceOption(TextGeneration.TextGeneration),
  );
  // Tracks memory files already surfaced in each thread so side-query recall does not repeat them.
  const surfacedByThread = new Map<ThreadId, Set<string>>();

  const dreamStatePath = (masterRoot: string) =>
    path.join(masterRoot, "memory", ".dream-state.json");

  const collectMarkdownFiles: (
    dirPath: string,
    masterRoot: string,
    out: Array<{
      readonly fullPath: string;
      readonly relativePath: string;
      readonly mtimeMs: number;
    }>,
  ) => Effect.Effect<void> = Effect.fn("MasterMemoryService.collectMarkdownFiles")(
    function* (dirPath, masterRoot, out) {
      const entries = yield* fileSystem
        .readDirectory(dirPath)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of entries) {
        if (name.startsWith(".")) continue;
        const fullPath = path.join(dirPath, name);
        const info = yield* fileSystem.stat(fullPath).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        if (info.value.type === "Directory") {
          yield* collectMarkdownFiles(fullPath, masterRoot, out);
          continue;
        }
        if (info.value.type !== "File" || !name.toLowerCase().endsWith(".md")) continue;
        const relativePath = path.relative(masterRoot, fullPath).replaceAll("\\", "/");
        if (relativePath.toLowerCase() === "memory.md") continue;
        const mtimeMs = Option.match(info.value.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        });
        out.push({ fullPath, relativePath, mtimeMs });
      }
    },
  );

  const scanMemoryHeaders = Effect.fn("MasterMemoryService.scanMemoryHeaders")(function* (
    masterRoot: string,
  ) {
    const memoryDir = path.join(masterRoot, "memory");
    const exists = yield* fileSystem.exists(memoryDir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return [] as ReadonlyArray<MemoryFileHeader>;

    const files: Array<{
      readonly fullPath: string;
      readonly relativePath: string;
      readonly mtimeMs: number;
    }> = [];
    yield* collectMarkdownFiles(memoryDir, masterRoot, files);
    files.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const bounded = files.slice(0, MEMORY_SCAN_MAX_FILES);

    const headers: Array<MemoryFileHeader> = [];
    for (const file of bounded) {
      const content = yield* fileSystem
        .readFileString(file.fullPath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (content.trim().length === 0) continue;
      const fallbackName = path.basename(file.fullPath, path.extname(file.fullPath));
      const parsed = parseMemoryFrontmatter(content, fallbackName);
      const parsedModifiedMs =
        parsed.modifiedIso !== null ? Date.parse(parsed.modifiedIso) : Number.NaN;
      const modifiedAtMs = Number.isFinite(parsedModifiedMs) ? parsedModifiedMs : file.mtimeMs;
      headers.push({
        relativePath: file.relativePath,
        fullPath: file.fullPath,
        name: parsed.name,
        description: parsed.description,
        type: parsed.type,
        modifiedAtMs,
      });
    }
    return headers as ReadonlyArray<MemoryFileHeader>;
  });

  const readMemoryContext: MasterMemoryService["Service"]["readMemoryContext"] = Effect.fn(
    "MasterMemoryService.readMemoryContext",
  )(function* (masterRoot) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const indexPath = path.join(masterRoot, "MEMORY.md");
    const rawIndex = yield* fileSystem
      .readFileString(indexPath)
      .pipe(Effect.orElseSucceed(() => ""));
    const memoryIndex = truncateMemoryIndex(rawIndex).content;
    const headers = yield* scanMemoryHeaders(masterRoot);
    const memoryManifest = formatMemoryManifest(headers, nowMs);
    return { memoryIndex, headers, memoryManifest };
  });

  const recallForTurn: MasterMemoryService["Service"]["recallForTurn"] = Effect.fn(
    "MasterMemoryService.recallForTurn",
  )(function* (input) {
    if (textGeneration === undefined || input.query.trim().length === 0) return "";
    const headers = yield* scanMemoryHeaders(input.masterRoot);
    if (headers.length === 0) return "";

    const alreadySurfaced = surfacedByThread.get(input.threadId) ?? new Set<string>();
    const unseen = headers.filter((header) => !alreadySurfaced.has(header.relativePath));
    if (unseen.length === 0) return "";

    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const manifest = formatMemoryManifest(unseen, nowMs);
    const selectedRaw = yield* textGeneration
      .generateTranscriptionPostProcessing({
        cwd: input.masterRoot,
        prompt: buildSelectorPrompt({ query: input.query, manifest }),
        modelSelection: input.modelSelection,
      })
      .pipe(
        Effect.map((result) => result.transcription),
        Effect.timeoutOption(MEMORY_SIDE_QUERY_TIMEOUT),
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
      );
    if (selectedRaw === null) return "";

    const allowedPaths = new Set(unseen.map((header) => header.relativePath));
    const selectedPaths = parseSelectedMemoryPaths(selectedRaw, allowedPaths);
    if (selectedPaths.length === 0) return "";

    const byPath = new Map(unseen.map((header) => [header.relativePath, header]));
    const blocks: Array<string> = [];
    for (const relPath of selectedPaths) {
      const header = byPath.get(relPath);
      if (header === undefined) continue;
      const body = yield* fileSystem
        .readFileString(header.fullPath)
        .pipe(Effect.orElseSucceed(() => ""));
      const trimmed = body.trim();
      if (trimmed.length === 0) continue;
      alreadySurfaced.add(relPath);
      const freshness = formatMemoryFreshness(header.modifiedAtMs, nowMs);
      const caveat = freshness.stale
        ? " (point-in-time memory; verify named files, symbols, or state before acting)"
        : "";
      const capped =
        trimmed.length > MEMORY_RECALLED_BODY_MAX_CHARS
          ? `${trimmed.slice(0, MEMORY_RECALLED_BODY_MAX_CHARS).trimEnd()}…`
          : trimmed;
      blocks.push(`### ${relPath} [${header.type}, ${freshness.label}]${caveat}\n${capped}`);
    }
    if (blocks.length === 0) return "";

    surfacedByThread.set(input.threadId, alreadySurfaced);
    return `<recalled_memories>\n${blocks.join("\n\n")}\n</recalled_memories>`;
  });

  const clearSurfaced: MasterMemoryService["Service"]["clearSurfaced"] = (threadId) =>
    Effect.sync(() => {
      surfacedByThread.delete(threadId);
    });

  const readDreamState: MasterMemoryService["Service"]["readDreamState"] = Effect.fn(
    "MasterMemoryService.readDreamState",
  )(function* (masterRoot) {
    const raw = yield* fileSystem
      .readFileString(dreamStatePath(masterRoot))
      .pipe(Effect.orElseSucceed(() => ""));
    return raw.trim().length === 0 ? DEFAULT_DREAM_STATE : parseDreamState(raw);
  });

  const writeDreamState = Effect.fn("MasterMemoryService.writeDreamState")(function* (
    masterRoot: string,
    state: MasterDreamState,
  ) {
    yield* fileSystem
      .makeDirectory(path.join(masterRoot, "memory"), { recursive: true })
      .pipe(Effect.ignore);
    yield* fileSystem
      .writeFileString(dreamStatePath(masterRoot), serializeDreamState(state))
      .pipe(Effect.ignore);
  });

  const recordDreamSignal: MasterMemoryService["Service"]["recordDreamSignal"] = Effect.fn(
    "MasterMemoryService.recordDreamSignal",
  )(function* (masterRoot, completedThreadId) {
    const current = yield* readDreamState(masterRoot);
    if (completedThreadId !== undefined && current.completedThreadIds.includes(completedThreadId)) {
      return current;
    }
    const nextCompletedIds =
      completedThreadId === undefined
        ? current.completedThreadIds
        : [...current.completedThreadIds, completedThreadId];
    const next: MasterDreamState = {
      ...current,
      eventsSinceDream: current.eventsSinceDream + 1,
      completedThreadIds: nextCompletedIds,
    };
    yield* writeDreamState(masterRoot, next);
    return next;
  });

  const tryAcquireDreamLock: MasterMemoryService["Service"]["tryAcquireDreamLock"] = Effect.fn(
    "MasterMemoryService.tryAcquireDreamLock",
  )(function* (masterRoot) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const current = yield* readDreamState(masterRoot);
    if (!shouldTriggerAutoDream(current, nowMs)) return false;
    const next: MasterDreamState = {
      ...current,
      lock: { pid: process.pid, startedAt: DateTime.formatIso(now) },
    };
    yield* writeDreamState(masterRoot, next);
    return true;
  });

  const completeDreamPass: MasterMemoryService["Service"]["completeDreamPass"] = Effect.fn(
    "MasterMemoryService.completeDreamPass",
  )(function* (masterRoot) {
    const now = yield* DateTime.now;
    yield* writeDreamState(masterRoot, {
      lastDreamAt: DateTime.formatIso(now),
      eventsSinceDream: 0,
      completedThreadIds: [],
      lock: null,
    });
  });

  const releaseDreamLock: MasterMemoryService["Service"]["releaseDreamLock"] = Effect.fn(
    "MasterMemoryService.releaseDreamLock",
  )(function* (masterRoot) {
    const current = yield* readDreamState(masterRoot);
    if (current.lock === null) return;
    yield* writeDreamState(masterRoot, { ...current, lock: null });
  });

  return MasterMemoryService.of({
    readMemoryContext,
    recallForTurn,
    clearSurfaced,
    readDreamState,
    recordDreamSignal,
    tryAcquireDreamLock,
    completeDreamPass,
    releaseDreamLock,
  });
});

export const layer = Layer.effect(MasterMemoryService, make);
