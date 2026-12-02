import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import { HTML_RENDER_TOOL_NAME, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
// OpenCode 2 Code Mode reports a script's nested T3 tool calls as one item with the script's result.
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/** A reply the provider withdrew after a retry replaced it; it has nothing to show. */
export function turnItemIsWithdrawnReply(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}

export interface ServerTurnItemDedupeIndex {
  readonly serverHtmlRenderAttachmentIds: ReadonlySet<string>;
  readonly runsWithServerHtmlRender: ReadonlySet<RunId>;
  readonly runsWithServerSentMessage: ReadonlySet<RunId>;
  readonly runsWithWorkspaceHandoff: ReadonlySet<RunId>;
  readonly hasServerSentMessageWithoutRun: boolean;
}

/**
 * Thread-wide index of server-authored turn items (`html_render`, `sent_message`,
 * `workspace_handoff`) so clients hide redundant harness `dynamic_tool` rows while keeping
 * failed calls and legacy threads (without server-authored items) visible.
 */
export function buildServerTurnItemDedupeIndex(
  visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ServerTurnItemDedupeIndex {
  const serverHtmlRenderAttachmentIds = new Set<string>();
  const runsWithServerHtmlRender = new Set<RunId>();
  const runsWithServerSentMessage = new Set<RunId>();
  const runsWithWorkspaceHandoff = new Set<RunId>();
  let hasServerSentMessageWithoutRun = false;
  for (const { item } of visibleTurnItems) {
    if (item.type === "html_render") {
      serverHtmlRenderAttachmentIds.add(item.htmlRender.attachmentId);
      if (item.runId !== null) runsWithServerHtmlRender.add(item.runId);
    } else if (item.type === "sent_message") {
      if (item.runId !== null) runsWithServerSentMessage.add(item.runId);
      else hasServerSentMessageWithoutRun = true;
    } else if (item.type === "workspace_handoff" && item.runId !== null) {
      runsWithWorkspaceHandoff.add(item.runId);
    }
  }
  return {
    serverHtmlRenderAttachmentIds,
    runsWithServerHtmlRender,
    runsWithServerSentMessage,
    runsWithWorkspaceHandoff,
    hasServerSentMessageWithoutRun,
  };
}

function setsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

export function serverTurnItemDedupeIndexEqual(
  left: ServerTurnItemDedupeIndex,
  right: ServerTurnItemDedupeIndex,
): boolean {
  return (
    left.hasServerSentMessageWithoutRun === right.hasServerSentMessageWithoutRun &&
    setsEqual(left.serverHtmlRenderAttachmentIds, right.serverHtmlRenderAttachmentIds) &&
    setsEqual(left.runsWithServerHtmlRender, right.runsWithServerHtmlRender) &&
    setsEqual(left.runsWithServerSentMessage, right.runsWithServerSentMessage) &&
    setsEqual(left.runsWithWorkspaceHandoff, right.runsWithWorkspaceHandoff)
  );
}

export type CompletedDynamicToolClassification =
  | { readonly kind: "suppressed" }
  | { readonly kind: "html-render"; readonly htmlRender: HtmlRenderReference }
  | { readonly kind: "sent-message"; readonly text: string }
  | { readonly kind: "work" };

/**
 * Classifies a completed `dynamic_tool` turn item in a single `compactDynamicToolOutput` pass,
 * suppressing rows already represented by server-authored items and promoting legacy payloads.
 */
export function classifyCompletedDynamicToolItem(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
  index: ServerTurnItemDedupeIndex,
): CompletedDynamicToolClassification {
  if (item.status !== "completed") return { kind: "work" };
  const t3ToolId = resolveT3McpToolId(item.toolName);
  const compactOutput = compactDynamicToolOutput(item.output);
  if (compactOutput?.isError === true) return { kind: "work" };

  const htmlRender =
    item.toolName === OPENCODE_CODE_MODE_TOOL_NAME || t3ToolId === HTML_RENDER_TOOL_NAME
      ? compactOutput?.htmlRender
      : undefined;
  const sentMessage =
    item.toolName === OPENCODE_CODE_MODE_TOOL_NAME || t3ToolId === SEND_TO_USER_TOOL_NAME
      ? compactOutput?.sentMessage
      : undefined;

  const hasServerSentMessage =
    item.runId !== null
      ? index.runsWithServerSentMessage.has(item.runId)
      : index.hasServerSentMessageWithoutRun;

  if (
    t3ToolId === HTML_RENDER_TOOL_NAME &&
    ((item.runId !== null && index.runsWithServerHtmlRender.has(item.runId)) ||
      (htmlRender !== undefined &&
        index.serverHtmlRenderAttachmentIds.has(htmlRender.attachmentId)))
  ) {
    return { kind: "suppressed" };
  }
  if (t3ToolId === SEND_TO_USER_TOOL_NAME && hasServerSentMessage) {
    return { kind: "suppressed" };
  }
  if (
    (t3ToolId === "workspace_activate" || t3ToolId === "workspace_clear") &&
    item.runId !== null &&
    index.runsWithWorkspaceHandoff.has(item.runId) &&
    !(
      t3ToolId === "workspace_activate" &&
      (compactOutput?.alreadyActive === true || compactOutput?.continuationStatus === "skipped")
    )
  ) {
    return { kind: "suppressed" };
  }

  if (htmlRender !== undefined) {
    return index.serverHtmlRenderAttachmentIds.has(htmlRender.attachmentId)
      ? { kind: "suppressed" }
      : { kind: "html-render", htmlRender };
  }
  if (sentMessage !== undefined) {
    return hasServerSentMessage
      ? { kind: "suppressed" }
      : { kind: "sent-message", text: sentMessage };
  }
  return { kind: "work" };
}
