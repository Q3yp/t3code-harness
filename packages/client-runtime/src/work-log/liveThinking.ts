import {
  BOLD_HEADING_PREFIX,
  cleanThoughtInlineMarkdown,
  flattenThoughtMarkdown,
} from "./presentation.ts";

export interface LiveThinkingLine {
  readonly id: string;
  readonly text: string;
  /** Preserves inline markdown (`code`, **bold**, *italic*) with links and block prefixes flattened. */
  readonly markdown: string;
}

export interface LiveThinkingBlock {
  /** Stable key within one reasoning item while more lines stream into the same block. */
  readonly key: string;
  readonly heading: string | null;
  readonly lines: ReadonlyArray<LiveThinkingLine>;
}

const DEFAULT_LIVE_THINKING_LINE_WIDTH = 88;
const DEFAULT_LIVE_THINKING_MAX_LINES = 4;
const CJK_WIDE_CHAR = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f\uac00-\ud7af]/;
const CLAUSE_BREAK = /[,;:，；：、]/;
const PENDING_BOLD_HEADING = /^\s*\*\*([^*\r\n]+)$/;
const PARAGRAPH_SEPARATOR = /\r?\n[ \t]*\r?\n+/g;

function charVisualWidth(ch: string): number {
  return CJK_WIDE_CHAR.test(ch) ? 1.8 : 1;
}

function textVisualWidth(text: string): number {
  let width = 0;
  for (let index = 0; index < text.length; index += 1) {
    width += charVisualWidth(text[index]!);
  }
  return width;
}

function splitLineIntoSentences(text: string): string[] {
  const sentences: string[] = [];
  let cursor = 0;
  let inCode = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === "." || ch === "?" || ch === "!") {
      let end = index + 1;
      while (end < text.length && (text[end] === "." || text[end] === "?" || text[end] === "!")) {
        end += 1;
      }
      if (end < text.length && /["'”’)]/.test(text[end]!)) {
        end += 1;
      }
      if (end === text.length || /\s/.test(text[end]!)) {
        const piece = text.slice(cursor, end).trim();
        if (piece) sentences.push(piece);
        cursor = end;
        index = end - 1;
      }
    } else if (ch === "。" || ch === "！" || ch === "？") {
      let end = index + 1;
      while (
        end < text.length &&
        (text[end] === "。" || text[end] === "！" || text[end] === "？")
      ) {
        end += 1;
      }
      if (end < text.length && /["'”’）」』]/.test(text[end]!)) {
        end += 1;
      }
      const piece = text.slice(cursor, end).trim();
      if (piece) sentences.push(piece);
      cursor = end;
      index = end - 1;
    }
  }
  const tail = text.slice(cursor).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

interface ThoughtUnit {
  readonly text: string;
  readonly markdown: string;
}

function splitLongUnitMonotonically(unit: string, maxUnitWidth: number): string[] {
  const trimmed = unit.trim();
  if (!trimmed) return [];
  if (textVisualWidth(trimmed) <= maxUnitWidth) return [trimmed];
  const chunks: string[] = [];
  let start = 0;
  while (start < trimmed.length) {
    while (start < trimmed.length && trimmed[start] === " ") start += 1;
    if (start >= trimmed.length) break;
    let width = 0;
    let cursor = start;
    let lastBreak = -1;
    let lastClauseBreak = -1;
    while (cursor < trimmed.length) {
      const ch = trimmed[cursor]!;
      const nextWidth = width + charVisualWidth(ch);
      if (nextWidth > maxUnitWidth && cursor > start) break;
      width = nextWidth;
      cursor += 1;
      if (ch === " ") {
        lastBreak = cursor;
      } else if (CLAUSE_BREAK.test(ch) && width >= maxUnitWidth * 0.45) {
        lastClauseBreak = cursor;
      }
    }
    if (cursor >= trimmed.length) {
      chunks.push(trimmed.slice(start).trim());
      break;
    }
    const splitAt =
      lastClauseBreak > start
        ? lastClauseBreak
        : lastBreak > start && lastBreak - start >= 12
          ? lastBreak
          : cursor;
    const chunk = trimmed.slice(start, splitAt).trim();
    if (chunk) chunks.push(chunk);
    start = splitAt;
  }
  return chunks;
}

function splitParagraphIntoThoughtUnits(paragraph: string, maxUnitWidth: number): ThoughtUnit[] {
  const result: ThoughtUnit[] = [];
  for (const rawLine of paragraph.split(/\r?\n/)) {
    const cleanMarkdown = cleanThoughtInlineMarkdown(rawLine);
    if (!cleanMarkdown) continue;
    for (const sentenceMarkdown of splitLineIntoSentences(cleanMarkdown)) {
      const sentenceText = flattenThoughtMarkdown(sentenceMarkdown);
      if (!sentenceText) continue;
      if (textVisualWidth(sentenceText) <= maxUnitWidth) {
        result.push({ text: sentenceText, markdown: sentenceMarkdown });
      } else {
        for (const chunk of splitLongUnitMonotonically(sentenceText, maxUnitWidth)) {
          result.push({ text: chunk, markdown: chunk });
        }
      }
    }
  }
  return result;
}

interface ParagraphSlice {
  readonly start: number;
  readonly text: string;
}

function scanNonEmptyParagraphs(source: string): ParagraphSlice[] {
  const slices: ParagraphSlice[] = [];
  PARAGRAPH_SEPARATOR.lastIndex = 0;
  let segmentStart = 0;
  let match: RegExpExecArray | null;
  while ((match = PARAGRAPH_SEPARATOR.exec(source)) !== null) {
    const text = source.slice(segmentStart, match.index).trim();
    if (text.length > 0) {
      slices.push({ start: segmentStart, text });
    }
    segmentStart = match.index + match[0].length;
  }
  const tail = source.slice(segmentStart).trim();
  if (tail.length > 0) {
    slices.push({ start: segmentStart, text: tail });
  }
  return slices;
}

interface ParserCheckpoint {
  readonly offset: number;
  readonly blockCount: number;
  readonly currentHeading: string | null;
  readonly pendingHeadingOnly: boolean;
  readonly lastBlock: LiveThinkingBlock | undefined;
}

const INITIAL_PARSER_CHECKPOINT: ParserCheckpoint = {
  offset: 0,
  blockCount: 0,
  currentHeading: null,
  pendingHeadingOnly: false,
  lastBlock: undefined,
};

interface ParseBlocksResult {
  readonly blocks: ReadonlyArray<LiveThinkingBlock>;
  readonly latestBlock: LiveThinkingBlock | undefined;
  readonly totalBlockCount: number;
  readonly nextCheckpoint: ParserCheckpoint;
}

function parseParagraphsFromCheckpoint(
  markdown: string,
  checkpoint: ParserCheckpoint,
  maxVisualWidth: number,
  maxLinesPerBlock: number,
): ParseBlocksResult {
  const tail = markdown.slice(checkpoint.offset);
  const paragraphs = scanNonEmptyParagraphs(tail);

  const blocks: LiveThinkingBlock[] = [];
  let blockCount = checkpoint.blockCount;
  let currentHeading = checkpoint.currentHeading;
  let pendingHeadingOnly = checkpoint.pendingHeadingOnly;
  let nextCheckpoint = checkpoint;

  const pushLines = (heading: string | null, units: ReadonlyArray<ThoughtUnit>) => {
    const maxBodyLines = Math.max(1, heading ? maxLinesPerBlock - 1 : maxLinesPerBlock);
    if (units.length === 0) {
      if (heading) {
        const key = String(blockCount);
        blockCount += 1;
        blocks.push({ key, heading, lines: [] });
      }
      return;
    }

    let currentUnits: ThoughtUnit[] = [];
    let currentEstimatedLines = 0;

    const flush = () => {
      if (currentUnits.length === 0) return;
      const key = String(blockCount);
      blockCount += 1;
      blocks.push({
        key,
        heading,
        lines: currentUnits.map((unit, lineOffset) => ({
          id: `${key}:${lineOffset}`,
          text: unit.text,
          markdown: unit.markdown,
        })),
      });
      currentUnits = [];
      currentEstimatedLines = 0;
    };

    for (const unit of units) {
      if (currentUnits.length > 0 && currentEstimatedLines >= maxBodyLines) {
        flush();
      }
      currentUnits.push(unit);
      currentEstimatedLines += Math.max(1, Math.ceil(textVisualWidth(unit.text) / maxVisualWidth));
    }
    flush();
  };

  for (let index = 0; index < paragraphs.length; index += 1) {
    const slice = paragraphs[index]!;
    const isLast = index === paragraphs.length - 1;
    // Paragraphs strictly before the final non-empty paragraph are immutable under append-only streaming.
    if (isLast && paragraphs.length > 1) {
      nextCheckpoint = {
        offset: checkpoint.offset + slice.start,
        blockCount,
        currentHeading,
        pendingHeadingOnly,
        lastBlock: blocks.at(-1) ?? checkpoint.lastBlock,
      };
    }

    const paragraph = slice.text;
    let body = paragraph;
    const boldMatch = BOLD_HEADING_PREFIX.exec(paragraph);
    if (boldMatch) {
      const heading = flattenThoughtMarkdown(boldMatch[1]!);
      currentHeading = heading || null;
      body = paragraph.slice(boldMatch[0].length).trim();
      if (!body) {
        if (isLast) {
          pushLines(currentHeading, []);
          pendingHeadingOnly = false;
        } else {
          pendingHeadingOnly = true;
        }
        continue;
      }
      pendingHeadingOnly = false;
    } else if (isLast && PENDING_BOLD_HEADING.test(paragraph)) {
      const pending = PENDING_BOLD_HEADING.exec(paragraph);
      const heading = pending ? flattenThoughtMarkdown(pending[1]!) : "";
      if (heading) {
        currentHeading = heading;
        pushLines(currentHeading, []);
        pendingHeadingOnly = false;
        continue;
      }
    }

    const maxBodyLines = Math.max(1, currentHeading ? maxLinesPerBlock - 1 : maxLinesPerBlock);
    const units = splitParagraphIntoThoughtUnits(body, maxVisualWidth * maxBodyLines);
    if (units.length === 0) continue;
    pendingHeadingOnly = false;
    pushLines(currentHeading, units);
  }

  if (pendingHeadingOnly && currentHeading) {
    pushLines(currentHeading, []);
  }
  return {
    blocks,
    latestBlock: blocks.at(-1) ?? checkpoint.lastBlock,
    totalBlockCount: blockCount,
    nextCheckpoint,
  };
}

/**
 * Splits streaming reasoning markdown into fixed-budget display blocks for non-scrolling,
 * line-by-line block replacement. Sentences stay intact so blocks never open with orphaned
 * mid-sentence fragments, and block breaks depend only on already-committed lines so an
 * in-progress sentence never jumps between blocks while streaming.
 */
export function liveThinkingBlocks(
  markdown: string,
  options?: {
    readonly maxVisualWidth?: number;
    readonly maxLinesPerBlock?: number;
  },
): ReadonlyArray<LiveThinkingBlock> {
  const maxVisualWidth = options?.maxVisualWidth ?? DEFAULT_LIVE_THINKING_LINE_WIDTH;
  const maxLinesPerBlock = Math.max(
    2,
    options?.maxLinesPerBlock ?? DEFAULT_LIVE_THINKING_MAX_LINES,
  );
  return parseParagraphsFromCheckpoint(
    markdown,
    INITIAL_PARSER_CHECKPOINT,
    maxVisualWidth,
    maxLinesPerBlock,
  ).blocks;
}

export const LIVE_THINKING_LINE_INTERVAL_MS = 165;
export const LIVE_THINKING_MIN_DWELL_MS = 650;
export const LIVE_THINKING_CLEAR_MS = 170;
export const LIVE_THINKING_BUFFER_MS = 320;

const LIVE_THINKING_READY_MIN_WIDTH = 48;
const SENTENCE_END = /(?:[.?!]+["'”’)]?|[。！？]+["'”’）」』]?)$/;

function isLiveThinkingBlockReady(block: LiveThinkingBlock): boolean {
  if (block.lines.length >= 2) return true;
  const firstLine = block.lines[0]?.text ?? "";
  if (!firstLine) return false;
  return (
    SENTENCE_END.test(firstLine) || textVisualWidth(firstLine) >= LIVE_THINKING_READY_MIN_WIDTH
  );
}

export interface LiveThinkingDisplayState {
  readonly scopeKey: string;
  readonly blockKey: string;
  readonly block: LiveThinkingBlock;
  readonly revealedCount: number;
  readonly phase: "showing" | "clearing";
}

export type LiveThinkingTimerPlan =
  | { readonly kind: "commit-cleared"; readonly delayMs: number }
  | { readonly kind: "begin-clear"; readonly delayMs: number }
  | { readonly kind: "reveal-next"; readonly delayMs: number };

function liveThinkingBlockSlotCount(block: LiveThinkingBlock): number {
  return (block.heading ? 1 : 0) + block.lines.length;
}

function sameLiveThinkingBlockContent(left: LiveThinkingBlock, right: LiveThinkingBlock): boolean {
  if (left.key !== right.key || left.heading !== right.heading) return false;
  if (left.lines.length !== right.lines.length) return false;
  for (let index = 0; index < left.lines.length; index += 1) {
    if (
      left.lines[index]?.text !== right.lines[index]?.text ||
      left.lines[index]?.markdown !== right.lines[index]?.markdown
    ) {
      return false;
    }
  }
  return true;
}

export function createInitialLiveThinkingDisplay(input: {
  readonly scopeKey: string;
  readonly blockKey: string;
  readonly block: LiveThinkingBlock | undefined;
  readonly blockCount: number;
  readonly active: boolean;
  readonly reducedMotion: boolean;
}): LiveThinkingDisplayState | null {
  if (!input.block) return null;
  const slots = liveThinkingBlockSlotCount(input.block);
  const immediate = !input.active || input.reducedMotion || input.blockCount > 1;
  return {
    scopeKey: input.scopeKey,
    blockKey: input.blockKey,
    block: input.block,
    revealedCount: immediate ? slots : Math.min(1, slots),
    phase: "showing",
  };
}

export function reconcileLiveThinkingDisplay(
  current: LiveThinkingDisplayState | null,
  input: {
    readonly scopeKey: string;
    readonly blockKey: string;
    readonly block: LiveThinkingBlock | undefined;
    readonly blockCount: number;
    readonly active: boolean;
    readonly reducedMotion: boolean;
  },
): LiveThinkingDisplayState | null {
  if (!input.block) return null;
  const slots = liveThinkingBlockSlotCount(input.block);
  if (current === null || current.scopeKey !== input.scopeKey || input.reducedMotion) {
    if (
      current !== null &&
      current.scopeKey === input.scopeKey &&
      current.blockKey === input.blockKey &&
      sameLiveThinkingBlockContent(current.block, input.block) &&
      current.phase === "showing" &&
      current.revealedCount === slots
    ) {
      return current;
    }
    return createInitialLiveThinkingDisplay(input);
  }
  if (
    current.phase === "showing" &&
    current.blockKey === input.blockKey &&
    !sameLiveThinkingBlockContent(current.block, input.block)
  ) {
    return {
      ...current,
      block: input.block,
      revealedCount: Math.max(Math.min(1, slots), Math.min(current.revealedCount, slots)),
    };
  }
  return current;
}

export function planLiveThinkingTimer(
  current:
    | LiveThinkingDisplayState
    | {
        readonly blockKey: string;
        readonly phase: LiveThinkingDisplayState["phase"];
        readonly hasUnrevealedSlots: boolean;
      },
  input: {
    readonly latestBlockKey: string;
    readonly latestBlock?: LiveThinkingBlock | undefined;
    readonly latestBlockReady?: boolean | undefined;
    readonly active: boolean;
    readonly elapsedSinceShownMs: number;
    readonly elapsedSinceLatestBlockMs?: number;
    readonly elapsedSinceClearingMs?: number;
  },
): LiveThinkingTimerPlan | null {
  if (current.phase === "clearing") {
    return {
      kind: "commit-cleared",
      delayMs: Math.max(0, LIVE_THINKING_CLEAR_MS - (input.elapsedSinceClearingMs ?? 0)),
    };
  }
  if (current.blockKey !== input.latestBlockKey) {
    if (!input.active) {
      return { kind: "begin-clear", delayMs: 0 };
    }
    const dwellDelayMs = Math.max(0, LIVE_THINKING_MIN_DWELL_MS - input.elapsedSinceShownMs);
    const latestReady =
      input.latestBlockReady ??
      (input.latestBlock ? isLiveThinkingBlockReady(input.latestBlock) : true);
    const bufferDelayMs = !latestReady
      ? Math.max(0, LIVE_THINKING_BUFFER_MS - (input.elapsedSinceLatestBlockMs ?? 0))
      : 0;
    return { kind: "begin-clear", delayMs: Math.max(dwellDelayMs, bufferDelayMs) };
  }
  const hasUnrevealedSlots =
    "hasUnrevealedSlots" in current
      ? current.hasUnrevealedSlots
      : current.revealedCount < liveThinkingBlockSlotCount(current.block);
  if (hasUnrevealedSlots) {
    return { kind: "reveal-next", delayMs: LIVE_THINKING_LINE_INTERVAL_MS };
  }
  return null;
}

export function applyLiveThinkingTimer(
  current: LiveThinkingDisplayState | null,
  kind: LiveThinkingTimerPlan["kind"],
  latestTarget?: {
    readonly scopeKey: string;
    readonly blockKey: string;
    readonly block: LiveThinkingBlock | undefined;
    readonly active?: boolean;
  },
): LiveThinkingDisplayState | null {
  if (kind === "commit-cleared") {
    if (!latestTarget?.block) return null;
    const slots = liveThinkingBlockSlotCount(latestTarget.block);
    return {
      scopeKey: latestTarget.scopeKey,
      blockKey: latestTarget.blockKey,
      block: latestTarget.block,
      revealedCount: latestTarget.active === false ? slots : Math.min(1, slots),
      phase: "showing",
    };
  }
  if (!current || current.phase !== "showing") return current;
  if (kind === "begin-clear") {
    return { ...current, phase: "clearing" };
  }
  const nextSlots = liveThinkingBlockSlotCount(current.block);
  return {
    ...current,
    revealedCount: Math.min(nextSlots, current.revealedCount + 1),
  };
}

export interface LiveThinkingControllerInput {
  readonly scopeKey: string;
  readonly text: string;
  readonly active: boolean;
  readonly reducedMotion: boolean;
  readonly paused: boolean;
}

export interface LiveThinkingSnapshot {
  readonly scopeKey: string;
  readonly blockKey: string;
  readonly heading: string | null;
  readonly showHeading: boolean;
  readonly visibleLines: ReadonlyArray<LiveThinkingLine>;
  readonly phase: "showing" | "clearing";
  readonly isSettled: boolean;
}

export interface LiveThinkingController {
  readonly update: (input: LiveThinkingControllerInput) => void;
  readonly getSnapshot: () => LiveThinkingSnapshot | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly dispose: () => void;
}

function projectSnapshot(
  display: LiveThinkingDisplayState | null,
  latestBlockKey: string,
  active: boolean,
): LiveThinkingSnapshot | null {
  if (!display) return null;
  const hasHeading = display.block.heading !== null;
  const showHeading = hasHeading && display.revealedCount > 0;
  const visibleBodyLineCount = Math.max(0, display.revealedCount - (hasHeading ? 1 : 0));
  const visibleLines = display.block.lines.slice(0, visibleBodyLineCount);
  const totalSlots = liveThinkingBlockSlotCount(display.block);
  const isSettled =
    !active &&
    display.phase === "showing" &&
    display.blockKey === latestBlockKey &&
    display.revealedCount >= totalSlots;
  return {
    scopeKey: display.scopeKey,
    blockKey: display.blockKey,
    heading: display.block.heading,
    showHeading,
    visibleLines,
    phase: display.phase,
    isSettled,
  };
}

function snapshotsEqual(
  left: LiveThinkingSnapshot | null,
  right: LiveThinkingSnapshot | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.scopeKey !== right.scopeKey ||
    left.blockKey !== right.blockKey ||
    left.heading !== right.heading ||
    left.showHeading !== right.showHeading ||
    left.phase !== right.phase ||
    left.isSettled !== right.isSettled ||
    left.visibleLines.length !== right.visibleLines.length
  ) {
    return false;
  }
  for (let index = 0; index < left.visibleLines.length; index += 1) {
    if (
      left.visibleLines[index]?.id !== right.visibleLines[index]?.id ||
      left.visibleLines[index]?.text !== right.visibleLines[index]?.text ||
      left.visibleLines[index]?.markdown !== right.visibleLines[index]?.markdown
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Shared stateful controller for Web and Mobile live-thinking previews.
 * Uses incremental tail-paragraph parsing on append-only reasoning streams and drives
 * line-by-line reveal, dwell, and clear timers without duplicating effect machinery per surface.
 */
export function createLiveThinkingController(options?: {
  readonly maxVisualWidth?: number;
  readonly maxLinesPerBlock?: number;
  readonly initial?: LiveThinkingControllerInput;
  readonly now?: () => number;
  readonly setTimeout?: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeout?: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
}): LiveThinkingController {
  const maxVisualWidth = options?.maxVisualWidth ?? DEFAULT_LIVE_THINKING_LINE_WIDTH;
  const maxLinesPerBlock = Math.max(
    2,
    options?.maxLinesPerBlock ?? DEFAULT_LIVE_THINKING_MAX_LINES,
  );
  // @effect-diagnostics-next-line globalDate:off -- browser/RN UI timer controller runs outside Effect runtime
  const now = options?.now ?? (() => Date.now());
  const scheduleTimer =
    // @effect-diagnostics-next-line globalTimers:off -- browser/RN UI timer controller runs outside Effect runtime
    options?.setTimeout ?? ((fn, delayMs) => globalThis.setTimeout(fn, delayMs));
  const cancelTimer = options?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));

  const listeners = new Set<() => void>();
  let disposed = false;
  let timerHandle: ReturnType<typeof globalThis.setTimeout> | null = null;
  let scheduledPlanSignature = "";

  // Incremental parser state
  let prevText = "";
  let checkpoint: ParserCheckpoint = INITIAL_PARSER_CHECKPOINT;
  let latestBlock: LiveThinkingBlock | undefined;
  let latestBlockCount = 0;

  // Target & display state
  let targetScopeKey = "";
  let targetActive = false;
  let targetReducedMotion = false;
  let targetPaused = false;
  let latestBlockKey = "";
  let display: LiveThinkingDisplayState | null = null;
  let snapshot: LiveThinkingSnapshot | null = null;

  let shownAt: { readonly blockKey: string; readonly time: number } | null = null;
  let latestBlockSeen: { readonly blockKey: string; readonly time: number } | null = null;
  let clearingStartedAt: { readonly blockKey: string; readonly time: number } | null = null;

  const clearScheduledTimer = () => {
    if (timerHandle !== null) {
      cancelTimer(timerHandle);
      timerHandle = null;
      scheduledPlanSignature = "";
    }
  };

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const syncSnapshot = (notify: boolean) => {
    const next = projectSnapshot(display, latestBlockKey, targetActive);
    if (!snapshotsEqual(snapshot, next)) {
      snapshot = next;
      if (notify) emit();
    }
  };

  const parseText = (text: string) => {
    if (text === prevText && (text.length === 0 || latestBlock !== undefined)) {
      return;
    }
    const baseCheckpoint: ParserCheckpoint =
      prevText.length > 0 && text.startsWith(prevText) ? checkpoint : INITIAL_PARSER_CHECKPOINT;
    const parsed = parseParagraphsFromCheckpoint(
      text,
      baseCheckpoint,
      maxVisualWidth,
      maxLinesPerBlock,
    );
    prevText = text;
    checkpoint = parsed.nextCheckpoint;
    latestBlock = parsed.latestBlock;
    latestBlockCount = parsed.totalBlockCount;
  };

  const reconcileTimer = () => {
    if (disposed || !display || targetReducedMotion || targetPaused) {
      clearScheduledTimer();
      return;
    }
    const currentDisplay = display;
    const totalSlots = liveThinkingBlockSlotCount(currentDisplay.block);
    const hasUnrevealedSlots = currentDisplay.revealedCount < totalSlots;
    const pendingBlockKey =
      currentDisplay.phase === "showing" && currentDisplay.blockKey !== latestBlockKey
        ? latestBlockKey
        : "";
    const pendingBlockReady =
      pendingBlockKey !== "" && latestBlock !== undefined
        ? isLiveThinkingBlockReady(latestBlock)
        : true;

    const currentTime = now();
    if (shownAt?.blockKey !== currentDisplay.blockKey) {
      shownAt = { blockKey: currentDisplay.blockKey, time: currentTime };
    }
    if (pendingBlockKey) {
      if (latestBlockSeen?.blockKey !== pendingBlockKey) {
        latestBlockSeen = { blockKey: pendingBlockKey, time: currentTime };
      }
    } else {
      latestBlockSeen = null;
    }
    if (currentDisplay.phase === "clearing") {
      if (clearingStartedAt?.blockKey !== currentDisplay.blockKey) {
        clearingStartedAt = { blockKey: currentDisplay.blockKey, time: currentTime };
      }
    } else {
      clearingStartedAt = null;
    }

    const plan = planLiveThinkingTimer(
      {
        blockKey: currentDisplay.blockKey,
        phase: currentDisplay.phase,
        hasUnrevealedSlots,
      },
      {
        latestBlockKey: pendingBlockKey || currentDisplay.blockKey,
        latestBlockReady: pendingBlockReady,
        active: targetActive,
        elapsedSinceShownMs: currentTime - shownAt.time,
        elapsedSinceLatestBlockMs: latestBlockSeen ? currentTime - latestBlockSeen.time : 0,
        elapsedSinceClearingMs: clearingStartedAt ? currentTime - clearingStartedAt.time : 0,
      },
    );
    if (!plan) {
      clearScheduledTimer();
      return;
    }

    const signature = [
      currentDisplay.scopeKey,
      currentDisplay.blockKey,
      currentDisplay.phase,
      currentDisplay.revealedCount,
      plan.kind,
      pendingBlockKey,
      pendingBlockReady ? "1" : "0",
      targetActive ? "1" : "0",
    ].join("\u0000");
    if (timerHandle !== null && scheduledPlanSignature === signature) {
      return;
    }
    clearScheduledTimer();
    scheduledPlanSignature = signature;
    const expectedScopeKey = currentDisplay.scopeKey;
    const expectedBlockKey = currentDisplay.blockKey;
    const expectedRevealedCount = currentDisplay.revealedCount;

    timerHandle = scheduleTimer(() => {
      timerHandle = null;
      scheduledPlanSignature = "";
      if (disposed) return;
      if (plan.kind === "commit-cleared") {
        if (targetScopeKey !== expectedScopeKey) return;
        shownAt = latestBlock ? { blockKey: latestBlockKey, time: now() } : null;
        clearingStartedAt = null;
        display =
          display && display.scopeKey !== expectedScopeKey
            ? display
            : applyLiveThinkingTimer(display, plan.kind, {
                scopeKey: targetScopeKey,
                blockKey: latestBlockKey,
                block: latestBlock,
                active: targetActive,
              });
      } else if (plan.kind === "begin-clear") {
        clearingStartedAt = { blockKey: expectedBlockKey, time: now() };
        display =
          display && display.scopeKey === expectedScopeKey
            ? applyLiveThinkingTimer(display, plan.kind)
            : display;
      } else {
        display =
          display &&
          display.scopeKey === expectedScopeKey &&
          display.revealedCount === expectedRevealedCount
            ? applyLiveThinkingTimer(display, plan.kind)
            : display;
      }
      syncSnapshot(true);
      reconcileTimer();
    }, plan.delayMs);
  };

  const applyInput = (input: LiveThinkingControllerInput, scheduleAndNotify: boolean) => {
    if (disposed) return;
    if (input.scopeKey !== targetScopeKey) {
      prevText = "";
      checkpoint = INITIAL_PARSER_CHECKPOINT;
      latestBlock = undefined;
      latestBlockCount = 0;
      shownAt = null;
      latestBlockSeen = null;
      clearingStartedAt = null;
    }
    targetScopeKey = input.scopeKey;
    targetActive = input.active;
    targetReducedMotion = input.reducedMotion;
    targetPaused = input.paused;
    parseText(input.text);
    latestBlockKey = latestBlock ? `${input.scopeKey}:${latestBlock.key}` : "";

    const nextDisplay = reconcileLiveThinkingDisplay(display, {
      scopeKey: input.scopeKey,
      blockKey: latestBlockKey,
      block: latestBlock,
      blockCount: latestBlockCount,
      active: input.active,
      reducedMotion: input.reducedMotion,
    });
    display = nextDisplay;
    syncSnapshot(scheduleAndNotify);
    if (scheduleAndNotify) {
      reconcileTimer();
    }
  };

  if (options?.initial) {
    applyInput(options.initial, false);
  }

  return {
    update: (input) => applyInput(input, true),
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      disposed = true;
      clearScheduledTimer();
      listeners.clear();
    },
  };
}
