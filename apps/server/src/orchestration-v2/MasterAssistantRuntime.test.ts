import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as MasterAssistantService from "../workspace/MasterAssistantService.ts";
import * as MasterMemoryService from "../workspace/MasterMemoryService.ts";
import * as MasterAssistantRuntime from "./MasterAssistantRuntime.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MASTER_PROJECT_ID = ProjectId.make("project-master");
const SCRATCH_PROJECT_ID = ProjectId.make("project-scratch");
const WORK_PROJECT_ID = ProjectId.make("project-work");
const MASTER_THREAD_ID = ThreadId.make("thread-master-canonical");
const STRANDED_THREAD_ID = ThreadId.make("thread:mcp:stranded-1");
const STRANDED_SIDECHAT_ID = ThreadId.make("thread-stranded-sidechat");
const TRACKED_THREAD_ID = ThreadId.make("thread-tracked-1");
const UNTRACKED_THREAD_ID = ThreadId.make("thread-untracked-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const ENV_ID = EnvironmentId.make("env-test");

function makeThread(
  overrides: Partial<OrchestrationV2AppThread> & {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
  },
): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
  return {
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: {
      instanceId: PROVIDER_INSTANCE_ID,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: overrides.id,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeHarness(input: {
  readonly threads: ReadonlyArray<OrchestrationV2AppThread>;
  readonly messagesByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<OrchestrationV2ConversationMessage>
  >;
  readonly turnItemsByThread?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>;
  readonly lastErrorByThread?: ReadonlyMap<ThreadId, string>;
}) {
  return Effect.gen(function* () {
    const dispatched: Array<OrchestrationV2Command | OrchestrationV2ServerCommand> = [];
    const pubsub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const threadsById = new Map(input.threads.map((thread) => [thread.id, thread]));

    const indexEntries = (): ReadonlyArray<ProjectionStore.ActiveShellIndexEntry> =>
      [...threadsById.values()]
        .filter((thread) => thread.deletedAt === null && thread.archivedAt === null)
        .map((thread) => ({
          id: thread.id,
          projectId: thread.projectId,
          lineage: thread.lineage,
          settledOverride: thread.settledOverride,
          settledAt: thread.settledAt,
          pinnedAt: thread.pinnedAt ?? null,
          pinOrderKey: thread.pinOrderKey ?? null,
          snoozedUntil: thread.snoozedUntil,
          mayBeLive: false,
          hasRemoteTasks: false,
        }));

    const layer = Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return {
              commandId: command.commandId,
              accepted: true,
              replayed: false,
              events: [],
              threadId: "threadId" in command ? command.threadId : null,
            } as never;
          }),
        streamDomainEvents: Stream.fromPubSub(pubsub),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        listActiveShellIndex: () => Effect.sync(indexEntries),
        getThread: (threadId) => {
          const thread = threadsById.get(threadId);
          return thread
            ? Effect.succeed(thread)
            : Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
        },
        getThreadRecords: (threadId) => {
          const thread = threadsById.get(threadId);
          if (!thread) {
            return Effect.fail(
              new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
            );
          }
          return Effect.succeed({
            thread,
            runs: [],
            attempts: [],
            nodes: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages: input.messagesByThread?.get(threadId) ?? [],
            plans: [],
            turnItems: input.turnItemsByThread?.get(threadId) ?? [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            subagents: [],
          } as never);
        },
        getThreadShell: (threadId) => {
          const lastError = input.lastErrorByThread?.get(threadId);
          return Effect.succeed(
            lastError === undefined
              ? null
              : ({
                  lastError,
                } as never),
          );
        },
      }),
      Layer.mock(MasterAssistantService.MasterAssistantService)({
        masterRoot: Effect.succeed("/tmp/master"),
        getMasterProjectId: Effect.succeedSome(MASTER_PROJECT_ID),
        ensureMasterProject: Effect.succeed({
          projectId: MASTER_PROJECT_ID,
          workspaceRoot: "/tmp/master",
        }),
        isMasterProject: (projectId) => Effect.succeed(projectId === MASTER_PROJECT_ID),
        isMasterPath: () => Effect.succeed(false),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/tmp/projects",
        ensureScratchProject: Effect.succeed({
          projectId: SCRATCH_PROJECT_ID,
          workspaceRoot: "/tmp/scratch",
        }),
        folderForThread: ({ threadId }) => Effect.succeedSome(`/tmp/scratch/${threadId}`),
      }),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(ENV_ID),
      }),
    );

    const runtime = yield* MasterAssistantRuntime.make.pipe(Effect.provide(layer));
    return { runtime, dispatched, pubsub };
  });
}

it.effect(
  "reconcile unsettles the canonical Master thread and moves stranded threads with descendants to Scratch",
  () =>
    Effect.gen(function* () {
      const settledMaster = makeThread({
        id: MASTER_THREAD_ID,
        projectId: MASTER_PROJECT_ID,
        title: "Master",
        createdAt: DateTime.makeUnsafe("2026-11-25T01:44:00.000Z"),
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe("2026-11-25T02:09:00.000Z"),
      });
      const stranded = makeThread({
        id: STRANDED_THREAD_ID,
        projectId: MASTER_PROJECT_ID,
        title: "InstaBox FreeCAD",
        createdAt: DateTime.makeUnsafe("2026-11-25T02:08:00.000Z"),
      });
      const strandedSideChat = makeThread({
        id: STRANDED_SIDECHAT_ID,
        projectId: MASTER_PROJECT_ID,
        title: "Side chat",
        createdAt: DateTime.makeUnsafe("2026-12-02T01:08:00.000Z"),
        lineage: {
          parentThreadId: STRANDED_THREAD_ID,
          relationshipToParent: "fork",
          rootThreadId: STRANDED_THREAD_ID,
          sideChat: true,
        },
      });

      const { runtime, dispatched } = yield* makeHarness({
        threads: [settledMaster, stranded, strandedSideChat],
      });
      yield* runtime.reconcile;

      assert.deepStrictEqual(
        dispatched.map((cmd) => ({
          type: cmd.type,
          threadId: "threadId" in cmd ? cmd.threadId : null,
          projectId: "projectId" in cmd ? cmd.projectId : undefined,
          launchedByMaster: "launchedByMaster" in cmd ? cmd.launchedByMaster : undefined,
        })),
        [
          {
            type: "thread.unsettle",
            threadId: MASTER_THREAD_ID,
            projectId: undefined,
            launchedByMaster: undefined,
          },
          {
            type: "thread.project.reassign",
            threadId: STRANDED_THREAD_ID,
            projectId: SCRATCH_PROJECT_ID,
            launchedByMaster: true,
          },
          {
            type: "thread.project.reassign",
            threadId: STRANDED_SIDECHAT_ID,
            projectId: SCRATCH_PROJECT_ID,
            launchedByMaster: undefined,
          },
        ],
      );
    }),
);

it.effect(
  "relays run completion last message, failures, and pending questions to Master as master_thread notifications",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-12-02T04:00:00.000Z");
      const master = makeThread({
        id: MASTER_THREAD_ID,
        projectId: MASTER_PROJECT_ID,
        title: "Master",
      });
      const tracked = makeThread({
        id: TRACKED_THREAD_ID,
        projectId: WORK_PROJECT_ID,
        title: "Build Barn Planner",
        launchedByMaster: true,
      });
      const untracked = makeThread({
        id: UNTRACKED_THREAD_ID,
        projectId: WORK_PROJECT_ID,
        title: "Regular Thread",
      });

      const runId = RunId.make("run-1");
      const failedRunId = RunId.make("run-2");
      const requestId = RuntimeRequestId.make("req-1");

      const assistantMsg: OrchestrationV2ConversationMessage = {
        id: MessageId.make("msg-assistant-1"),
        threadId: TRACKED_THREAD_ID,
        runId,
        nodeId: null,
        role: "assistant",
        text: "Implemented the FreeCAD pipeline and verified all tests pass.",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      };

      const questionItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item-q-1"),
        threadId: TRACKED_THREAD_ID,
        runId,
        nodeId: NodeId.make("node-1"),
        providerThreadId: null,
        providerTurnId: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: "q1",
            header: "Target env",
            question: "Should we deploy to staging or prod?",
            options: [],
          },
        ],
      } as unknown as OrchestrationV2TurnItem;

      const { runtime, dispatched, pubsub } = yield* makeHarness({
        threads: [master, tracked, untracked],
        messagesByThread: new Map([[TRACKED_THREAD_ID, [assistantMsg]]]),
        turnItemsByThread: new Map([[TRACKED_THREAD_ID, [questionItem]]]),
        lastErrorByThread: new Map([[TRACKED_THREAD_ID, "Rate limit exceeded"]]),
      });

      yield* runtime.start();
      // Let the forked domain-event subscriber attach to the PubSub before publishing.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const makeRun = (
        id: RunId,
        threadId: ThreadId,
        status: OrchestrationV2Run["status"],
      ): OrchestrationV2Run => ({
        id,
        threadId,
        ordinal: 1,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        modelSelection: tracked.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("msg-user"),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      });

      const baseEvent = (threadId: ThreadId, seq: number) => ({
        id: EventId.make(`evt-${seq}`),
        sequence: seq,
        commandId: CommandId.make(`cmd-${seq}`),
        threadId,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
      });

      // 1. Tracked run completed -> relays last message.
      yield* PubSub.publish(pubsub, {
        ...baseEvent(TRACKED_THREAD_ID, 1),
        type: "run.updated",
        payload: makeRun(runId, TRACKED_THREAD_ID, "completed"),
      });

      // 2. Untracked thread completion -> ignored.
      yield* PubSub.publish(pubsub, {
        ...baseEvent(UNTRACKED_THREAD_ID, 2),
        type: "run.updated",
        payload: makeRun(RunId.make("run-untracked"), UNTRACKED_THREAD_ID, "completed"),
      });

      // 3. Tracked run failed -> relays failure + error.
      yield* PubSub.publish(pubsub, {
        ...baseEvent(TRACKED_THREAD_ID, 3),
        type: "run.updated",
        payload: makeRun(failedRunId, TRACKED_THREAD_ID, "failed"),
      });

      // 4. Tracked pending question -> relays question text.
      const pendingReq: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId: NodeId.make("node-1"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      };
      yield* PubSub.publish(pubsub, {
        ...baseEvent(TRACKED_THREAD_ID, 4),
        type: "runtime-request.updated",
        payload: pendingReq,
      });

      // Yield to stream subscriber fiber and drain worker fibers.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* runtime.drain;

      const messageDispatches = dispatched.filter(
        (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
          cmd.type === "message.dispatch",
      );
      assert.equal(messageDispatches.length, 3);

      const [completedMsg, failedMsg, questionMsg] = messageDispatches;
      assert.equal(completedMsg?.threadId, MASTER_THREAD_ID);
      assert.equal(completedMsg?.notification?.source.kind, "master_thread");
      assert.equal(completedMsg?.notification?.outcome, "completed");
      assert.include(completedMsg?.text ?? "", "Implemented the FreeCAD pipeline");
      assert.equal(completedMsg?.dispatchMode.type, "queue_after_active");

      assert.equal(failedMsg?.notification?.outcome, "failed");
      assert.include(failedMsg?.text ?? "", "Rate limit exceeded");

      assert.equal(questionMsg?.notification?.outcome, "updated");
      assert.include(questionMsg?.text ?? "", "Should we deploy to staging or prod?");
    }),
);

it.effect(
  "counts only top-level launchedByMaster threads (not Master chat turns or delegate_task subagents) and triggers AutoDream when idle",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-12-02T04:00:00.000Z");
      const master = makeThread({
        id: MASTER_THREAD_ID,
        projectId: MASTER_PROJECT_ID,
        title: "Master",
      });
      const trackedThreadId = ThreadId.make("thread-dispatched-1");
      const trackedThread = makeThread({
        id: trackedThreadId,
        projectId: WORK_PROJECT_ID,
        title: "Launched work thread",
        launchedByMaster: true,
      });
      const delegateThreadId = ThreadId.make("thread-delegate-1");
      const delegateThread = makeThread({
        id: delegateThreadId,
        projectId: WORK_PROJECT_ID,
        title: "Delegated subagent",
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-local"),
          threadId: MASTER_THREAD_ID,
          title: "Master",
        },
        lineage: {
          parentThreadId: MASTER_THREAD_ID,
          relationshipToParent: "subagent",
          rootThreadId: MASTER_THREAD_ID,
        },
      });
      const threadsById = new Map<ThreadId, OrchestrationV2AppThread>([
        [MASTER_THREAD_ID, master],
        [trackedThreadId, trackedThread],
        [delegateThreadId, delegateThread],
      ]);

      const dispatched: Array<OrchestrationV2Command | OrchestrationV2ServerCommand> = [];
      const masterMessages: Array<{
        readonly id: MessageId;
        readonly role: "user";
        readonly text: string;
      }> = [];
      const pubsub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const recordedTaskIds: Array<string> = [];
      let completedPasses = 0;

      const layer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              if (command.type === "message.dispatch" && command.threadId === MASTER_THREAD_ID) {
                masterMessages.push({
                  id: command.messageId,
                  role: "user",
                  text: command.text,
                });
              }
              return {
                commandId: command.commandId,
                accepted: true,
                replayed: false,
                events: [],
                threadId: "threadId" in command ? command.threadId : null,
              } as never;
            }),
          streamDomainEvents: Stream.fromPubSub(pubsub),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          listActiveShellIndex: () =>
            Effect.succeed([
              {
                id: MASTER_THREAD_ID,
                projectId: MASTER_PROJECT_ID,
                lineage: master.lineage,
              } as never,
            ]),
          getThread: (threadId) => {
            const found = threadsById.get(threadId);
            return found
              ? Effect.succeed(found)
              : Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
          },
          getThreadRecords: (threadId) => {
            const found = threadsById.get(threadId) ?? master;
            return Effect.succeed({
              thread: found,
              runs: [],
              attempts: [],
              nodes: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              runtimeRequests: [],
              messages: threadId === MASTER_THREAD_ID ? masterMessages : [],
              plans: [],
              turnItems: [],
              checkpointScopes: [],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              subagents: [],
            } as never);
          },
        }),
        Layer.mock(MasterAssistantService.MasterAssistantService)({
          masterRoot: Effect.succeed("/tmp/master"),
          getMasterProjectId: Effect.succeedSome(MASTER_PROJECT_ID),
          ensureMasterProject: Effect.succeed({
            projectId: MASTER_PROJECT_ID,
            workspaceRoot: "/tmp/master",
          }),
          isMasterProject: (projectId) => Effect.succeed(projectId === MASTER_PROJECT_ID),
          isMasterPath: () => Effect.succeed(false),
        }),
        Layer.mock(MasterMemoryService.MasterMemoryService)({
          recordDreamSignal: (_root, completedThreadId) =>
            Effect.sync(() => {
              if (completedThreadId && !recordedTaskIds.includes(completedThreadId)) {
                recordedTaskIds.push(completedThreadId);
              }
              return {
                lastDreamAt: null,
                eventsSinceDream: recordedTaskIds.length,
                completedThreadIds: [...recordedTaskIds],
                lock: null,
                lastDreamDiff: null,
              };
            }),
          tryAcquireDreamLock: () => Effect.succeed(recordedTaskIds.length >= 1),
          completeDreamPass: () =>
            Effect.sync(() => {
              completedPasses += 1;
            }),
          releaseDreamLock: () => Effect.void,
        }),
      );

      const runtime = yield* MasterAssistantRuntime.make.pipe(Effect.provide(layer));
      yield* runtime.start();
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const makeCompletedRun = (
        id: string,
        threadId: ThreadId,
        userMessageId: MessageId = MessageId.make(`msg-${id}`),
      ): OrchestrationV2Run => ({
        id: RunId.make(id),
        threadId,
        ordinal: 1,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        modelSelection: master.modelSelection,
        providerThreadId: null,
        userMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      });

      // 1. Plain user chat turn in Master must NOT record a dream signal or trigger AutoDream.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-chat-1"),
        threadId: MASTER_THREAD_ID,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeCompletedRun("run-master-chat-1", MASTER_THREAD_ID),
      });
      yield* Effect.yieldNow;
      yield* runtime.drain;
      assert.deepEqual(recordedTaskIds, []);
      assert.isUndefined(dispatched.find((cmd) => cmd.type === "thread.fork"));

      // 2. delegate_task / subagent children must NOT inflate the AutoDream counter.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-delegate-1"),
        threadId: delegateThreadId,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeCompletedRun("run-delegate-1", delegateThreadId),
      });
      yield* Effect.yieldNow;
      yield* runtime.drain;
      assert.deepEqual(recordedTaskIds, []);
      assert.isUndefined(dispatched.find((cmd) => cmd.type === "thread.fork"));

      // 3. Top-level thread launched by Master completes -> records signal (and sends steer to Master).
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-tracked-1"),
        threadId: trackedThreadId,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeCompletedRun("run-tracked-1", trackedThreadId),
      });
      yield* Effect.yieldNow;
      yield* runtime.drain;
      assert.deepEqual(recordedTaskIds, [trackedThreadId]);

      // 4. Master finishes reacting to the completion steer and goes idle -> queues AutoDream inline on Master.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-master-idle"),
        threadId: MASTER_THREAD_ID,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeCompletedRun("run-master-after-task", MASTER_THREAD_ID),
      });
      yield* Effect.yieldNow;
      yield* runtime.drain;

      assert.isUndefined(dispatched.find((cmd) => cmd.type === "thread.fork"));
      const dreamDispatch = dispatched.find(
        (cmd) =>
          cmd.type === "message.dispatch" &&
          cmd.threadId === MASTER_THREAD_ID &&
          cmd.text.startsWith("/dream "),
      );
      assert.isDefined(dreamDispatch);
      if (dreamDispatch?.type === "message.dispatch") {
        assert.deepEqual(dreamDispatch.dispatchMode, { type: "queue_after_active" });

        // 5. Inline AutoDream turn finishes on Master -> completes pass and does not recurse.
        yield* PubSub.publish(pubsub, {
          id: EventId.make("evt-dream-2"),
          threadId: MASTER_THREAD_ID,
          providerInstanceId: PROVIDER_INSTANCE_ID,
          occurredAt: now,
          type: "run.updated",
          payload: makeCompletedRun("run-dream-1", MASTER_THREAD_ID, dreamDispatch.messageId),
        });
        yield* Effect.yieldNow;
        yield* runtime.drain;
      }

      assert.equal(completedPasses, 1);
      assert.equal(
        dispatched.filter(
          (cmd) =>
            cmd.type === "message.dispatch" &&
            cmd.threadId === MASTER_THREAD_ID &&
            cmd.text.startsWith("/dream "),
        ).length,
        1,
      );
    }),
);

it.effect(
  "isolates per-run assistant replies, tracks t3_thread_send user threads, ignores /compact & plan turns for AutoDream, and recovers orphaned Scratch children",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-12-02T05:00:00.000Z");
      const master = makeThread({
        id: MASTER_THREAD_ID,
        projectId: MASTER_PROJECT_ID,
        title: "Master",
      });
      // Parent already moved to Scratch; its child is still stranded in Master.
      const movedParentId = ThreadId.make("thread-already-moved-parent");
      const movedParent = makeThread({
        id: movedParentId,
        projectId: SCRATCH_PROJECT_ID,
        title: "Moved Parent",
        worktreePath: "/tmp/scratch/moved-parent" as never,
      });
      const orphanedChildId = ThreadId.make("thread-orphaned-child");
      const orphanedChild = makeThread({
        id: orphanedChildId,
        projectId: MASTER_PROJECT_ID,
        title: "Orphaned side chat",
        lineage: {
          parentThreadId: movedParentId,
          relationshipToParent: "fork",
          rootThreadId: movedParentId,
          sideChat: true,
        },
      });
      // User-created thread (launchedByMaster absent) continued by Master via t3_thread_send.
      const userThreadId = ThreadId.make("thread-user-continued");
      const userThread = makeThread({
        id: userThreadId,
        projectId: WORK_PROJECT_ID,
        title: "User feature thread",
      });
      // Master-launched thread that runs /compact, plan mode, and a failed silent turn.
      const tracked = makeThread({
        id: TRACKED_THREAD_ID,
        projectId: WORK_PROJECT_ID,
        title: "Tracked task",
        launchedByMaster: true,
      });

      const userSendMsgId = MessageId.make("msg-from-master");
      const compactMsgId = MessageId.make("msg-compact");
      const planMsgId = MessageId.make("msg-plan");
      const prevRunId = RunId.make("run-prev-success");
      const failedRunId = RunId.make("run-silent-fail");

      const messagesByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2ConversationMessage>>(
        [
          [
            userThreadId,
            [
              {
                id: userSendMsgId,
                threadId: userThreadId,
                runId: RunId.make("run-user-send"),
                nodeId: null,
                role: "user",
                text: "Finish the migration",
                senderThreadId: MASTER_THREAD_ID,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: now,
                updatedAt: now,
              },
              {
                id: MessageId.make("msg-user-reply"),
                threadId: userThreadId,
                runId: RunId.make("run-user-send"),
                nodeId: null,
                role: "assistant",
                text: "Migration completed cleanly.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            ],
          ],
          [
            TRACKED_THREAD_ID,
            [
              {
                id: compactMsgId,
                threadId: TRACKED_THREAD_ID,
                runId: RunId.make("run-compact"),
                nodeId: null,
                role: "user",
                text: "/compact",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
              },
              {
                id: planMsgId,
                threadId: TRACKED_THREAD_ID,
                runId: RunId.make("run-plan"),
                nodeId: null,
                role: "user",
                text: "Propose a plan",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
              },
              {
                id: MessageId.make("msg-prev-ok"),
                threadId: TRACKED_THREAD_ID,
                runId: prevRunId,
                nodeId: null,
                role: "assistant",
                text: "OLD PREVIOUS SUCCESS MESSAGE",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            ],
          ],
        ],
      );

      const turnItemsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>([
        [
          TRACKED_THREAD_ID,
          [
            {
              id: TurnItemId.make("item-plan"),
              threadId: TRACKED_THREAD_ID,
              runId: RunId.make("run-plan"),
              nodeId: NodeId.make("node-plan"),
              type: "proposed_plan",
              planMarkdown: "# Plan",
              createdAt: now,
              updatedAt: now,
            } as unknown as OrchestrationV2TurnItem,
          ],
        ],
      ]);

      const threadsById = new Map<ThreadId, OrchestrationV2AppThread>([
        [MASTER_THREAD_ID, master],
        [movedParentId, movedParent],
        [orphanedChildId, orphanedChild],
        [userThreadId, userThread],
        [TRACKED_THREAD_ID, tracked],
      ]);

      const dispatched: Array<OrchestrationV2Command | OrchestrationV2ServerCommand> = [];
      const pubsub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const recordedTaskIds: Array<string> = [];

      const layer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return {
                commandId: command.commandId,
                accepted: true,
                replayed: false,
                events: [],
                threadId: "threadId" in command ? command.threadId : null,
              } as never;
            }),
          streamDomainEvents: Stream.fromPubSub(pubsub),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          listActiveShellIndex: () =>
            Effect.succeed(
              [...threadsById.values()].map((thread) => ({
                id: thread.id,
                projectId: thread.projectId,
                lineage: thread.lineage,
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt,
                pinnedAt: null,
                pinOrderKey: null,
                snoozedUntil: null,
                mayBeLive: false,
                hasRemoteTasks: false,
              })),
            ),
          getThread: (threadId) => {
            const found = threadsById.get(threadId);
            return found
              ? Effect.succeed(found)
              : Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
          },
          getThreadRecords: (threadId) => {
            const found = threadsById.get(threadId);
            if (!found) {
              return Effect.fail(
                new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
              );
            }
            return Effect.succeed({
              thread: found,
              runs: [],
              attempts: [],
              nodes: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              runtimeRequests: [],
              messages: messagesByThread.get(threadId) ?? [],
              plans: [],
              turnItems: turnItemsByThread.get(threadId) ?? [],
              checkpointScopes: [],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              subagents: [],
            } as never);
          },
          getThreadShell: () => Effect.succeed({ lastError: "Crash without output" } as never),
        }),
        Layer.mock(MasterAssistantService.MasterAssistantService)({
          masterRoot: Effect.succeed("/tmp/master"),
          getMasterProjectId: Effect.succeedSome(MASTER_PROJECT_ID),
          ensureMasterProject: Effect.succeed({
            projectId: MASTER_PROJECT_ID,
            workspaceRoot: "/tmp/master",
          }),
          isMasterProject: (projectId) => Effect.succeed(projectId === MASTER_PROJECT_ID),
          isMasterPath: () => Effect.succeed(false),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/tmp/projects",
          ensureScratchProject: Effect.succeed({
            projectId: SCRATCH_PROJECT_ID,
            workspaceRoot: "/tmp/scratch",
          }),
          folderForThread: ({ threadId }) => Effect.succeedSome(`/tmp/scratch/${threadId}`),
        }),
        Layer.mock(MasterMemoryService.MasterMemoryService)({
          recordDreamSignal: (_root, completedThreadId) =>
            Effect.sync(() => {
              if (completedThreadId && !recordedTaskIds.includes(completedThreadId)) {
                recordedTaskIds.push(completedThreadId);
              }
              return {
                lastDreamAt: null,
                eventsSinceDream: recordedTaskIds.length,
                completedThreadIds: [...recordedTaskIds],
                lock: null,
                lastDreamDiff: null,
              };
            }),
          tryAcquireDreamLock: () => Effect.succeed(false),
          completeDreamPass: () => Effect.void,
          releaseDreamLock: () => Effect.void,
        }),
      );

      const runtime = yield* MasterAssistantRuntime.make.pipe(Effect.provide(layer));
      yield* runtime.reconcile;

      // Orphaned child whose parent already moved to Scratch must still be migrated with parent's worktreePath.
      const orphanMove = dispatched.find(
        (cmd) => cmd.type === "thread.project.reassign" && cmd.threadId === orphanedChildId,
      );
      assert.isDefined(orphanMove);
      if (orphanMove?.type === "thread.project.reassign") {
        assert.equal(orphanMove.projectId, SCRATCH_PROJECT_ID);
        assert.equal(orphanMove.worktreePath, "/tmp/scratch/moved-parent");
      }

      yield* runtime.start();
      yield* Effect.yieldNow;

      const makeRun = (
        id: RunId,
        threadId: ThreadId,
        userMessageId: MessageId,
        status: "completed" | "failed",
      ): OrchestrationV2Run => ({
        id,
        threadId,
        ordinal: 1,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        modelSelection: master.modelSelection,
        providerThreadId: null,
        userMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      });

      // 1. /compact on tracked thread -> ignored for feedback & AutoDream.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-compact"),
        threadId: TRACKED_THREAD_ID,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeRun(RunId.make("run-compact"), TRACKED_THREAD_ID, compactMsgId, "completed"),
      });
      // 2. Plan-proposal turn on tracked thread -> relays to Master, does NOT count for AutoDream.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-plan"),
        threadId: TRACKED_THREAD_ID,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeRun(RunId.make("run-plan"), TRACKED_THREAD_ID, planMsgId, "completed"),
      });
      // 3. Silent failed turn -> must NOT leak OLD PREVIOUS SUCCESS MESSAGE from prevRunId.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-silent-fail"),
        threadId: TRACKED_THREAD_ID,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeRun(failedRunId, TRACKED_THREAD_ID, MessageId.make("msg-f"), "failed"),
      });
      // 4. User-created thread continued by Master via t3_thread_send -> relays AND counts for AutoDream.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-user-send"),
        threadId: userThreadId,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeRun(RunId.make("run-user-send"), userThreadId, userSendMsgId, "completed"),
      });

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* runtime.drain;

      // Only the real closed-loop t3_thread_send task counted for AutoDream (not /compact or plan).
      assert.deepStrictEqual(recordedTaskIds, [userThreadId]);

      const messagesToMaster = dispatched.filter(
        (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
          cmd.type === "message.dispatch" && cmd.threadId === MASTER_THREAD_ID,
      );
      const failFeedback = messagesToMaster.find((cmd) => cmd.notification?.outcome === "failed");
      assert.isDefined(failFeedback);
      assert.notInclude(failFeedback?.text ?? "", "OLD PREVIOUS SUCCESS MESSAGE");
      assert.include(failFeedback?.text ?? "", "Crash without output");

      const userSendFeedback = messagesToMaster.find((cmd) =>
        cmd.text.includes("Migration completed cleanly."),
      );
      assert.isDefined(userSendFeedback);
    }),
);
