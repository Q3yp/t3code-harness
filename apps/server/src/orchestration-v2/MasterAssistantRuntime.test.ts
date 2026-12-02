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
            runAttempts: [],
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
      const dreamThreadId = ThreadId.make("thread:auto-dream:run-master-after-task");
      const dreamThread = makeThread({
        id: dreamThreadId,
        projectId: MASTER_PROJECT_ID,
        title: "AutoDream consolidation",
        lineage: {
          parentThreadId: MASTER_THREAD_ID,
          relationshipToParent: "fork",
          rootThreadId: MASTER_THREAD_ID,
          sideChat: true,
          sideChatKind: "dream",
        },
      });

      const threadsById = new Map<ThreadId, OrchestrationV2AppThread>([
        [MASTER_THREAD_ID, master],
        [trackedThreadId, trackedThread],
        [delegateThreadId, delegateThread],
        [dreamThreadId, dreamThread],
      ]);

      const dispatched: Array<OrchestrationV2Command | OrchestrationV2ServerCommand> = [];
      const pubsub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const recordedTaskIds: Array<string> = [];
      let completedPasses = 0;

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
              runAttempts: [],
              nodes: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              runtimeRequests: [],
              messages: [],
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

      const makeCompletedRun = (id: string, threadId: ThreadId): OrchestrationV2Run => ({
        id: RunId.make(id),
        threadId,
        ordinal: 1,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        modelSelection: master.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`msg-${id}`),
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

      // 4. Master finishes reacting to the completion steer and goes idle -> AutoDream triggers.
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

      const forkCmd = dispatched.find((cmd) => cmd.type === "thread.fork");
      assert.isDefined(forkCmd);
      if (forkCmd?.type === "thread.fork") {
        assert.equal(forkCmd.sourceThreadId, MASTER_THREAD_ID);
        assert.equal(forkCmd.targetThreadId, dreamThreadId);
        assert.equal(forkCmd.sideChatKind, "dream");
      }

      // 5. Dream side-chat finishes -> completes lock and resets cycle.
      yield* PubSub.publish(pubsub, {
        id: EventId.make("evt-dream-2"),
        threadId: dreamThreadId,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        occurredAt: now,
        type: "run.updated",
        payload: makeCompletedRun("run-dream-1", dreamThreadId),
      });
      yield* Effect.yieldNow;
      yield* runtime.drain;

      assert.equal(completedPasses, 1);
    }),
);
