import {
  type CommandId,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadActiveWorkspace,
  TurnItemId,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type * as DateTime from "effect/DateTime";

export type ServerTurnItemRecordCommand = Extract<
  OrchestrationV2InternalCommand,
  | { readonly type: "html_render.record" }
  | { readonly type: "sent_message.record" }
  | { readonly type: "preview_recording.record" }
>;

export interface RunningTurnContextLike {
  readonly run?:
    | Pick<OrchestrationV2Run, "id" | "rootNodeId" | "providerThreadId" | "providerInstanceId">
    | null
    | undefined;
  readonly providerThread?: { readonly id: ProviderThreadId } | null | undefined;
  readonly providerTurn?: { readonly id: ProviderTurnId } | null | undefined;
}

export function activeWorkspacePathChanged(
  previous: ThreadActiveWorkspace | null | undefined,
  next: ThreadActiveWorkspace | null,
): boolean {
  const previousPath = previous?.path ?? null;
  const nextPath = next?.path ?? null;
  if (previousPath === null || nextPath === null) {
    return previousPath !== nextPath;
  }
  return (
    normalizeProjectPathForComparison(previousPath) !== normalizeProjectPathForComparison(nextPath)
  );
}

export function buildWorkspaceHandoffTurnItem(input: {
  readonly commandId: CommandId;
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "providerInstanceId">;
  readonly running: RunningTurnContextLike;
  readonly ordinal: number;
  readonly fromWorkspace: ThreadActiveWorkspace | null;
  readonly toWorkspace: ThreadActiveWorkspace | null;
  readonly now: DateTime.Utc;
}): {
  readonly turnItem: OrchestrationV2TurnItem;
  readonly providerInstanceId: OrchestrationV2AppThread["providerInstanceId"];
} {
  const activeRun = input.running.run;
  const turnItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make(`turn-item:workspace-handoff:${input.commandId}`),
    threadId: input.thread.id,
    runId: activeRun?.id ?? null,
    nodeId: activeRun?.rootNodeId ?? null,
    providerThreadId: activeRun?.providerThreadId ?? input.running.providerThread?.id ?? null,
    providerTurnId: input.running.providerTurn?.id ?? null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title:
      input.toWorkspace === null ? "Workspace cleared" : `Workspace: ${input.toWorkspace.name}`,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    type: "workspace_handoff",
    fromWorkspace: input.fromWorkspace,
    toWorkspace: input.toWorkspace,
  };
  return {
    turnItem,
    providerInstanceId: activeRun?.providerInstanceId ?? input.thread.providerInstanceId,
  };
}

export function buildServerRecordedTurnItem(input: {
  readonly command: ServerTurnItemRecordCommand;
  readonly thread: Pick<OrchestrationV2AppThread, "providerInstanceId">;
  readonly running: RunningTurnContextLike;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): {
  readonly turnItem: OrchestrationV2TurnItem;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerInstanceId: OrchestrationV2AppThread["providerInstanceId"];
} {
  const { command, running, now } = input;
  const runId = command.runId ?? running.run?.id ?? null;
  const nodeId =
    command.nodeId ?? (runId === running.run?.id ? (running.run?.rootNodeId ?? null) : null);
  const matchesRunning = runId !== null && running.run?.id === runId;
  const base = {
    id: command.turnItemId,
    threadId: command.threadId,
    runId,
    nodeId,
    providerThreadId: matchesRunning
      ? (running.run.providerThreadId ?? running.providerThread?.id ?? null)
      : null,
    providerTurnId: matchesRunning ? (running.providerTurn?.id ?? null) : null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
  const turnItem: OrchestrationV2TurnItem =
    command.type === "html_render.record"
      ? {
          ...base,
          type: "html_render",
          title: command.htmlRender.title,
          htmlRender: command.htmlRender,
        }
      : command.type === "sent_message.record"
        ? {
            ...base,
            type: "sent_message",
            title: null,
            text: command.text,
          }
        : {
            ...base,
            type: "preview_recording",
            title: null,
            attachmentId: command.attachmentId,
            mimeType: command.mimeType,
            sizeBytes: command.sizeBytes,
          };
  return {
    turnItem,
    runId,
    nodeId,
    providerInstanceId: matchesRunning
      ? running.run.providerInstanceId
      : input.thread.providerInstanceId,
  };
}
