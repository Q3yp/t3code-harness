import {
  CommandId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts";
import { DEFAULT_DREAM_PROMPT, parseMasterDreamCommand } from "@t3tools/shared/composerTrigger";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterMemoryService from "../workspace/MasterMemoryService.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_EXCERPT_CHARS = 1_600;
const MAX_SUMMARY_CHARS = 180;

function truncateText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  return {
    text: `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`,
    truncated: true,
  };
}

function threadSettled(thread: {
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: DateTime.Utc | null;
}): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride === null && thread.settledAt !== null)
  );
}

function selectCanonicalMasterThreadRow<
  T extends { readonly id: ThreadId; readonly createdAt: DateTime.Utc },
>(threads: ReadonlyArray<T>): T | null {
  if (threads.length === 0) return null;
  return (
    threads.toSorted((left, right) => {
      const leftMcp = left.id.startsWith("thread:mcp:") ? 1 : 0;
      const rightMcp = right.id.startsWith("thread:mcp:") ? 1 : 0;
      if (leftMcp !== rightMcp) return leftMcp - rightMcp;
      const createdDiff =
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt);
      if (createdDiff !== 0) return createdDiff;
      return left.id.localeCompare(right.id);
    })[0] ?? null
  );
}

function latestAssistantMessageText(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runId: string,
): string | null {
  // Never fall back to a previous run's reply; a failed or silent turn must report no text.
  const forRun = messages.findLast(
    (message) =>
      message.role === "assistant" && message.runId === runId && message.text.trim().length > 0,
  );
  return forRun?.text ?? null;
}

function describeRuntimeRequest(
  request: OrchestrationV2RuntimeRequest,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): { readonly label: string; readonly body: string | null } {
  const matchingItem = turnItems.find(
    (item) =>
      (item.type === "user_input_request" || item.type === "approval_request") &&
      item.requestId === request.id,
  );
  if (matchingItem?.type === "user_input_request") {
    const questions = matchingItem.questions
      .map((question) => {
        const heading = question.header.trim();
        const prompt = question.question.trim();
        return heading.length > 0 && heading !== prompt ? `${heading}: ${prompt}` : prompt;
      })
      .filter((line) => line.length > 0);
    return {
      label: "needs input",
      body: questions.length > 0 ? questions.join("\n") : null,
    };
  }
  if (matchingItem?.type === "approval_request") {
    return {
      label: `needs approval (${matchingItem.requestKind})`,
      body: matchingItem.prompt?.trim() ? matchingItem.prompt.trim() : null,
    };
  }
  if (request.kind === "user_input") {
    return { label: "needs input", body: null };
  }
  return { label: `needs attention (${request.kind})`, body: null };
}

export interface MasterAssistantRuntimeService {
  readonly reconcile: Effect.Effect<void>;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const masterAssistant = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterAssistantService.MasterAssistantService),
  );
  const masterMemory = Option.getOrUndefined(
    yield* Effect.serviceOption(MasterMemoryService.MasterMemoryService),
  );
  const serverSettings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const managedFolders = Option.getOrUndefined(
    yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders),
  );
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );
  const workFibers = yield* FiberSet.make<void>();

  const resolveMasterProjectId = Effect.fn("MasterAssistantRuntime.resolveMasterProjectId")(
    function* () {
      if (masterAssistant === undefined) return null;
      return Option.getOrNull(
        yield* masterAssistant.getMasterProjectId.pipe(
          Effect.orElseSucceed(() => Option.none<ProjectId>()),
        ),
      );
    },
  );

  const findCanonicalMasterThreadId = Effect.fn(
    "MasterAssistantRuntime.findCanonicalMasterThreadId",
  )(function* (masterProjectId: ProjectId) {
    const index = yield* projections.listActiveShellIndex().pipe(Effect.orElseSucceed(() => []));
    const listedIds = index
      .filter(
        (entry) => entry.projectId === masterProjectId && isListedThreadLineage(entry.lineage),
      )
      .map((entry) => entry.id);
    if (listedIds.length === 0) return null;
    const rows = (yield* Effect.forEach(listedIds, (threadId) =>
      projections.getThread(threadId).pipe(Effect.option),
    )).flatMap((option) =>
      Option.isSome(option) && option.value.deletedAt === null && option.value.archivedAt === null
        ? [option.value]
        : [],
    );
    return selectCanonicalMasterThreadRow(rows);
  });

  const reconcile: Effect.Effect<void> = Effect.gen(function* () {
    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId === null) return;
    if (masterAssistant !== undefined) {
      yield* masterAssistant.ensureMasterProject.pipe(Effect.ignore);
    }

    const index = yield* projections.listActiveShellIndex().pipe(Effect.orElseSucceed(() => []));
    const masterEntries = index.filter((entry) => entry.projectId === masterProjectId);
    const listedEntries = masterEntries.filter((entry) => isListedThreadLineage(entry.lineage));
    if (listedEntries.length === 0) return;

    const listedRows = (yield* Effect.forEach(listedEntries, (entry) =>
      projections.getThread(entry.id).pipe(Effect.option),
    )).flatMap((option) =>
      Option.isSome(option) && option.value.deletedAt === null && option.value.archivedAt === null
        ? [option.value]
        : [],
    );
    const canonical = selectCanonicalMasterThreadRow(listedRows);
    if (canonical === null) return;

    if (threadSettled(canonical)) {
      yield* orchestrator
        .dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make(`command:master-reconcile:unsettle:${canonical.id}`),
          threadId: canonical.id,
          reason: "user",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to unsettle permanent Master thread", {
              threadId: canonical.id,
              cause: Cause.pretty(cause),
            }),
          ),
        );
    }

    // Include both stranded roots and orphaned children whose parent already moved out of Master.
    const strandedEntries = masterEntries.filter(
      (entry) => entry.id !== canonical.id && entry.lineage.rootThreadId !== canonical.id,
    );
    if (strandedEntries.length === 0 || managedFolders === undefined) return;

    const scratch = yield* managedFolders.ensureScratchProject.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not ensure Scratch project while moving stranded Master threads", {
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(null)),
      ),
    );
    if (scratch === null) return;

    const families = new Map<ThreadId, Array<(typeof strandedEntries)[number]>>();
    for (const entry of strandedEntries) {
      const rootId = entry.lineage.rootThreadId;
      const list = families.get(rootId) ?? [];
      list.push(entry);
      families.set(rootId, list);
    }

    for (const [rootId, familyEntries] of families) {
      const rootInMaster = familyEntries.find((entry) => entry.id === rootId);
      const rootRow = Option.getOrNull(yield* projections.getThread(rootId).pipe(Effect.option));
      const rootAlreadyMoved =
        rootInMaster === undefined &&
        rootRow !== null &&
        rootRow.deletedAt === null &&
        rootRow.projectId !== masterProjectId;

      const targetProjectId = rootAlreadyMoved ? rootRow.projectId : scratch.projectId;
      let targetWorktreePath: typeof TrimmedNonEmptyString.Type | null | undefined = undefined;
      if (rootAlreadyMoved) {
        targetWorktreePath = rootRow.worktreePath;
      } else {
        const existingWorktree = rootRow?.worktreePath ?? null;
        const pointsInsideMaster =
          existingWorktree !== null &&
          masterAssistant !== undefined &&
          (yield* masterAssistant
            .isMasterPath(existingWorktree)
            .pipe(Effect.orElseSucceed(() => false)));
        if (existingWorktree !== null && !pointsInsideMaster) {
          targetWorktreePath = existingWorktree;
        } else {
          const allocated = Option.getOrNull(
            yield* managedFolders
              .folderForThread({
                projectId: scratch.projectId,
                threadId: rootId,
                text: rootRow?.title ?? rootId,
              })
              .pipe(Effect.orElseSucceed(() => Option.none<string>())),
          );
          targetWorktreePath =
            allocated !== null && allocated.trim().length > 0
              ? TrimmedNonEmptyString.make(allocated.trim())
              : null;
        }
      }

      // Move the root first so children remain consistent with their root project.
      const ordered = [
        ...familyEntries.filter((entry) => entry.id === rootId),
        ...familyEntries.filter((entry) => entry.id !== rootId),
      ];
      for (const entry of ordered) {
        yield* orchestrator
          .dispatch({
            type: "thread.project.reassign",
            commandId: CommandId.make(`command:master-reconcile:reassign:${entry.id}`),
            threadId: entry.id,
            projectId: targetProjectId,
            ...(targetWorktreePath === undefined ? {} : { worktreePath: targetWorktreePath }),
            ...(entry.id === rootId && isListedThreadLineage(entry.lineage)
              ? { launchedByMaster: true }
              : {}),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Skipped moving stranded Master thread", {
                threadId: entry.id,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }
    }
  }).pipe(Effect.withSpan("MasterAssistantRuntime.reconcile"));

  const formatTargetLink = Effect.fn("MasterAssistantRuntime.formatTargetLink")(function* (
    threadId: ThreadId,
    title: string,
  ) {
    const cleanTitle = title.trim() || threadId;
    if (environment === undefined) return cleanTitle;
    const environmentId = yield* environment.getEnvironmentId;
    return formatThreadLink({ environmentId, threadId }, cleanTitle);
  });

  const deliverFeedbackToMaster = Effect.fn("MasterAssistantRuntime.deliverFeedbackToMaster")(
    function* (input: {
      readonly sourceThreadId: ThreadId;
      readonly eventKey: string;
      readonly outcome: "completed" | "failed" | "updated";
      readonly summary: string;
      readonly text: string;
      readonly detail?: string;
    }) {
      const masterProjectId = yield* resolveMasterProjectId();
      if (masterProjectId === null) return;
      const masterThread = yield* findCanonicalMasterThreadId(masterProjectId);
      if (masterThread === null || masterThread.id === input.sourceThreadId) return;

      const summary = truncateText(input.summary, MAX_SUMMARY_CHARS).text || "Master thread update";
      const commandId = CommandId.make(`command:master-feedback:${input.eventKey}`);
      const messageId = MessageId.make(`message:master-feedback:${input.eventKey}`);

      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: masterThread.id,
          messageId,
          text: input.text,
          notification: {
            source: { kind: "master_thread", childThreadId: input.sourceThreadId },
            outcome: input.outcome,
            summary,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to deliver Master thread feedback", {
                sourceThreadId: input.sourceThreadId,
                masterThreadId: masterThread.id,
                eventKey: input.eventKey,
                cause: Cause.pretty(cause),
              }),
          ),
        );
    },
  );

  const loadTrackedThread = Effect.fn("MasterAssistantRuntime.loadTrackedThread")(function* (
    threadId: ThreadId,
    options: {
      readonly runId?: RunId | null;
      readonly userMessageId?: MessageId | null;
      readonly includeTurnItems?: boolean;
    } = {},
  ) {
    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId === null) return null;

    const projection = yield* projections
      .getThreadRecords(
        threadId,
        options.includeTurnItems
          ? ["messages", "runs", "attempts", "runtimeRequests", "turnItems"]
          : ["messages", "runs", "attempts", "runtimeRequests"],
        {
          messageRoles: ["assistant"],
          ...(options.runId ? { messageRunIds: [options.runId] } : { recentMessageLimit: 4 }),
          turnItemTypes: options.includeTurnItems
            ? ["proposed_plan", "user_input_request", "approval_request"]
            : [],
          ...(options.includeTurnItems && options.runId ? { turnItemRunIds: [options.runId] } : {}),
        },
      )
      .pipe(Effect.option);
    if (Option.isNone(projection)) return null;

    const thread = projection.value.thread;
    if (
      thread.projectId === masterProjectId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      threadSettled(thread) ||
      !isListedThreadLineage(thread.lineage)
    ) {
      return null;
    }

    const matchingRun =
      options.runId != null
        ? projection.value.runs.find((run) => run.id === options.runId)
        : undefined;
    const effectiveUserMessageId = options.userMessageId ?? matchingRun?.userMessageId ?? null;
    const userMessage =
      effectiveUserMessageId === null
        ? null
        : yield* projections
            .getThreadRecords(threadId, ["messages"], {
              messageIds: [effectiveUserMessageId],
              turnItemTypes: [],
            })
            .pipe(
              Effect.map(
                (records) =>
                  records.messages.find((message) => message.id === effectiveUserMessageId) ?? null,
              ),
              Effect.orElseSucceed(() => null),
            );

    let isMasterTracked = thread.launchedByMaster === true;
    if (!isMasterTracked && userMessage?.senderThreadId !== undefined) {
      const canonicalMaster = yield* findCanonicalMasterThreadId(masterProjectId);
      if (canonicalMaster !== null && userMessage.senderThreadId === canonicalMaster.id) {
        isMasterTracked = true;
      }
    }
    if (!isMasterTracked) return null;

    return {
      ...projection.value,
      userMessage,
    };
  });

  const maybeTriggerAutoDream = Effect.fn("MasterAssistantRuntime.maybeTriggerAutoDream")(
    function* (masterThreadId: ThreadId, triggerRunId: string) {
      if (masterAssistant === undefined || masterMemory === undefined) return;
      const enabled =
        serverSettings === undefined
          ? true
          : yield* serverSettings.getSettings.pipe(
              Effect.map((settings) => settings.masterAutoDreamEnabled),
              Effect.orElseSucceed(() => true),
            );
      if (!enabled) return;

      const masterRecords = yield* projections
        .getThreadRecords(masterThreadId, ["runs", "runtimeRequests"], { turnItemTypes: [] })
        .pipe(Effect.option);
      if (Option.isNone(masterRecords)) return;
      const busy =
        masterRecords.value.runs.some((run) =>
          ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
        ) || masterRecords.value.runtimeRequests.some((req) => req.status === "pending");
      if (busy) return;

      const masterRoot = yield* masterAssistant.masterRoot.pipe(
        Effect.orElseSucceed(() => null as string | null),
      );
      if (masterRoot === null) return;
      const acquired = yield* masterMemory.tryAcquireDreamLock(masterRoot);
      if (!acquired) return;

      // Queue AutoDream directly onto Master's single thread (like an inline skill) so it never races
      // with active Master turns or concurrent file writes.
      const started = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:master-auto-dream:prompt:${triggerRunId}`),
          threadId: masterThreadId,
          messageId: MessageId.make(`message:master-auto-dream:prompt:${triggerRunId}`),
          text: `/dream ${DEFAULT_DREAM_PROMPT}`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to queue Master AutoDream consolidation pass", {
                masterThreadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
          ),
        );
      if (!started) {
        yield* masterMemory.releaseDreamLock(masterRoot);
      }
    },
  );

  const handleRunTerminal = Effect.fn("MasterAssistantRuntime.handleRunTerminal")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>,
  ) {
    const status = event.payload.status;
    if (status !== "completed" && status !== "failed") return;

    const masterProjectId = yield* resolveMasterProjectId();
    if (masterProjectId !== null && masterAssistant !== undefined && masterMemory !== undefined) {
      const eventThread = yield* projections.getThread(event.threadId).pipe(Effect.option);
      if (Option.isSome(eventThread) && eventThread.value.projectId === masterProjectId) {
        const masterRoot = yield* masterAssistant.masterRoot.pipe(
          Effect.orElseSucceed(() => null as string | null),
        );
        if (masterRoot !== null) {
          if (eventThread.value.lineage.sideChatKind === "dream") {
            if (status === "completed") {
              yield* masterMemory.completeDreamPass(masterRoot);
            } else {
              yield* masterMemory.releaseDreamLock(masterRoot);
            }
            return;
          }
          if (isListedThreadLineage(eventThread.value.lineage)) {
            const runUserMessage = yield* projections
              .getThreadRecords(eventThread.value.id, ["messages"], {
                messageIds: [event.payload.userMessageId],
                turnItemTypes: [],
              })
              .pipe(
                Effect.map(
                  (records) =>
                    records.messages.find(
                      (message) => message.id === event.payload.userMessageId,
                    ) ?? null,
                ),
                Effect.orElseSucceed(() => null),
              );
            if (runUserMessage !== null && parseMasterDreamCommand(runUserMessage.text) !== null) {
              if (status === "completed") {
                yield* masterMemory.completeDreamPass(masterRoot);
              } else {
                yield* masterMemory.releaseDreamLock(masterRoot);
              }
              return;
            }
            // Ordinary Master turns do not count toward AutoDream; they only serve as the idle check point.
            if (status === "completed") {
              yield* maybeTriggerAutoDream(eventThread.value.id, event.payload.id);
            }
          }
        }
        return;
      }
    }

    const projection = yield* loadTrackedThread(event.threadId, {
      runId: event.payload.id,
      userMessageId: event.payload.userMessageId,
      includeTurnItems: true,
    });
    if (projection === null) return;

    const { thread, messages, attempts, runtimeRequests, turnItems, userMessage } = projection;
    const isMaintenanceTurn =
      userMessage !== null &&
      (userMessage.idleCompaction !== undefined || isSlashCommandMessage(userMessage));
    if (isMaintenanceTurn && status === "completed") {
      return;
    }

    const activeAttempt =
      event.payload.activeAttemptId === null
        ? undefined
        : attempts.find((attempt) => attempt.id === event.payload.activeAttemptId);
    const interactionMode = activeAttempt?.startedModes?.interactionMode ?? thread.interactionMode;
    const isPlanOnlyTurn =
      interactionMode === "plan" ||
      turnItems.some((item) => item.runId === event.payload.id && item.type === "proposed_plan");
    const hasPendingRequests = runtimeRequests.some((req) => req.status === "pending");

    // Count only real closed-loop completions; exclude maintenance turns (/compact), plan proposals, and pending-request turns.
    if (
      status === "completed" &&
      !isMaintenanceTurn &&
      !isPlanOnlyTurn &&
      !hasPendingRequests &&
      masterAssistant !== undefined &&
      masterMemory !== undefined
    ) {
      const masterRoot = yield* masterAssistant.masterRoot.pipe(
        Effect.orElseSucceed(() => null as string | null),
      );
      if (masterRoot !== null) {
        yield* masterMemory.recordDreamSignal(masterRoot, projection.thread.id);
      }
    }

    const link = yield* formatTargetLink(thread.id, thread.title);
    const rawLastMessage = latestAssistantMessageText(messages, event.payload.id);
    const shell =
      status === "failed"
        ? yield* projections.getThreadShell(thread.id).pipe(Effect.orElseSucceed(() => null))
        : null;
    const failureMessage = shell?.lastError ?? null;

    const header =
      status === "completed"
        ? `Tracked thread completed: ${link}`
        : `Tracked thread failed: ${link}`;
    const lines: Array<string> = [header];
    if (failureMessage) {
      lines.push(`Error: ${truncateText(failureMessage, 400).text}`);
    }
    if (rawLastMessage !== null) {
      const excerpt = truncateText(rawLastMessage, MAX_EXCERPT_CHARS);
      lines.push("", "Last message:", excerpt.text);
      if (excerpt.truncated) {
        lines.push("", "(Truncated. Call `t3_thread_read` for the full transcript.)");
      }
    } else if (status === "completed") {
      lines.push("", "(No assistant text recorded. Call `t3_thread_read` if you need details.)");
    }

    const body = lines.join("\n");
    yield* deliverFeedbackToMaster({
      sourceThreadId: thread.id,
      eventKey: `run:${status}:${thread.id}:${event.payload.id}`,
      outcome: status === "completed" ? "completed" : "failed",
      summary: `${thread.title} ${status === "completed" ? "completed" : "failed"}`,
      text: body,
      detail: body,
    });
  });

  const handleRuntimeRequestPending = Effect.fn(
    "MasterAssistantRuntime.handleRuntimeRequestPending",
  )(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "runtime-request.updated" }>,
  ) {
    if (event.payload.status !== "pending") return;
    const projection = yield* loadTrackedThread(event.threadId, {
      runId: event.runId ?? null,
      includeTurnItems: true,
    });
    if (projection === null) return;

    const { thread, turnItems } = projection;
    const link = yield* formatTargetLink(thread.id, thread.title);
    const requestInfo = describeRuntimeRequest(event.payload, turnItems);
    const lines: Array<string> = [`Tracked thread ${requestInfo.label}: ${link}`];
    if (requestInfo.body !== null) {
      const excerpt = truncateText(requestInfo.body, MAX_EXCERPT_CHARS);
      lines.push("", excerpt.text);
    }
    if (event.payload.kind !== "user_input") {
      lines.push(
        "",
        "Escalate approvals, secrets, or sensitive requests to the user with the thread link rather than approving autonomously.",
      );
    }
    const body = lines.join("\n");
    yield* deliverFeedbackToMaster({
      sourceThreadId: thread.id,
      eventKey: `request:${thread.id}:${event.payload.id}`,
      outcome: "updated",
      summary: `${thread.title} ${requestInfo.label}`,
      text: body,
      detail: body,
    });
  });

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        if (event.payload.status !== "completed" && event.payload.status !== "failed") {
          return Effect.void;
        }
        return handleRunTerminal(event).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Master feedback run handler failed", {
                threadId: event.threadId,
                cause: Cause.pretty(cause),
              }),
          ),
          FiberSet.run(workFibers),
          Effect.asVoid,
        );
      case "runtime-request.updated":
        if (event.payload.status !== "pending") return Effect.void;
        return handleRuntimeRequestPending(event).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Master feedback request handler failed", {
                threadId: event.threadId,
                cause: Cause.pretty(cause),
              }),
          ),
          FiberSet.run(workFibers),
          Effect.asVoid,
        );
      default:
        return Effect.void;
    }
  };

  const start: MasterAssistantRuntimeService["start"] = Effect.fn("MasterAssistantRuntime.start")(
    function* () {
      yield* forkParked(
        reconcile.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Master startup reconciliation failed", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, processEvent).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Master feedback event stream failed", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
    },
  );

  return {
    reconcile,
    start,
    drain: FiberSet.awaitEmpty(workFibers),
  } satisfies MasterAssistantRuntimeService;
});
