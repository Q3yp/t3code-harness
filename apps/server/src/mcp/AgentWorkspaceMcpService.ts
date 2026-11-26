import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import {
  type AgentWorkspaceCreateResult,
  type AgentWorkspaceError,
  type AgentWorkspaceMcpActivateInput,
  type AgentWorkspaceMcpActivateResult,
  type AgentWorkspaceMcpClearInput,
  type AgentWorkspaceMcpClearResult,
  type AgentWorkspaceMcpCreateInput,
  AgentWorkspaceMcpFailure,
  type AgentWorkspaceMcpListResult,
  type AgentWorkspaceRegisterResult,
  type AgentWorkspaceUnregisterResult,
  type ProjectId,
  type ThreadActiveWorkspace,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentWorkspaceService from "../workspace/AgentWorkspaceService.ts";
import * as AgentWorkspaceProjectSync from "../workspace/AgentWorkspaceProjectSync.ts";
import {
  requireThreadScope as requireMcpThreadScope,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "./McpInvocationContext.ts";
import { newCommandId } from "./threadAccess.ts";

export class AgentWorkspaceMcpService extends Context.Service<
  AgentWorkspaceMcpService,
  {
    readonly list: (
      scope: McpInvocationScope,
    ) => Effect.Effect<AgentWorkspaceMcpListResult, AgentWorkspaceMcpFailure>;
    readonly activate: (
      scope: McpInvocationScope,
      input: AgentWorkspaceMcpActivateInput,
    ) => Effect.Effect<AgentWorkspaceMcpActivateResult, AgentWorkspaceMcpFailure>;
    readonly clear: (
      scope: McpInvocationScope,
      input: AgentWorkspaceMcpClearInput,
    ) => Effect.Effect<AgentWorkspaceMcpClearResult, AgentWorkspaceMcpFailure>;
    readonly register: (
      scope: McpInvocationScope,
      path: string,
    ) => Effect.Effect<AgentWorkspaceRegisterResult, AgentWorkspaceMcpFailure>;
    readonly create: (
      scope: McpInvocationScope,
      input: AgentWorkspaceMcpCreateInput,
    ) => Effect.Effect<AgentWorkspaceCreateResult, AgentWorkspaceMcpFailure>;
    readonly unregister: (
      scope: McpInvocationScope,
      path: string,
    ) => Effect.Effect<AgentWorkspaceUnregisterResult, AgentWorkspaceMcpFailure>;
  }
>()("t3/mcp/AgentWorkspaceMcpService") {}

function failure(
  code: AgentWorkspaceMcpFailure["code"],
  message: string,
): AgentWorkspaceMcpFailure {
  return new AgentWorkspaceMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function mapWorkspaceError(error: AgentWorkspaceError): AgentWorkspaceMcpFailure {
  switch (error.code) {
    case "not_found":
      return failure("not_found", error.message);
    case "catalog_error":
      return failure("catalog_error", error.message);
    case "invalid_path":
    case "invalid_metadata":
    case "duplicate_name":
      return failure("invalid_request", error.message);
    case "operation_failed":
      return failure("operation_failed", error.message);
  }
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const workspaces = yield* AgentWorkspaceService.AgentWorkspaceService;
  const projectSync = Option.getOrUndefined(
    yield* Effect.serviceOption(AgentWorkspaceProjectSync.AgentWorkspaceProjectSync),
  );
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const threadWorkspaceLock = yield* KeyedLock.make<ThreadId>();

  const requireThreadScope = (scope: McpInvocationScope) =>
    requireMcpThreadScope(scope, "Activating or clearing a workspace").pipe(
      Effect.mapError((error) => failure("thread_credential_required", error.message)),
    );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("operation_failed", `Unable to read project ${projectId}: ${errorMessage(error)}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const dispatchActiveWorkspace = Effect.fn("AgentWorkspaceMcpService.dispatchActiveWorkspace")(
    function* (
      threadId: ThreadId,
      activeWorkspace: ThreadActiveWorkspace | null,
      failurePrefix: string,
    ) {
      const commandId = yield* newCommandId().pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      yield* threadManagement
        .dispatch({
          type: "thread.metadata.update",
          commandId,
          threadId,
          activeWorkspace,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.fail(
                  failure(
                    "operation_failed",
                    `${failurePrefix}: ${errorMessage(Cause.squash(cause))}`,
                  ),
                ),
          ),
        );
    },
  );

  const syncWorkspaceProject = (workspacePath: string) =>
    projectSync === undefined ? Effect.void : projectSync.syncWorkspace(workspacePath);

  const list: AgentWorkspaceMcpService["Service"]["list"] = Effect.fn(
    "AgentWorkspaceMcpService.list",
  )(function* (scope) {
    const catalog = yield* workspaces.list().pipe(Effect.mapError(mapWorkspaceError));
    const activeWorkspace =
      scope.thread === undefined
        ? null
        : yield* threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
            Effect.map((projection) => projection.thread.activeWorkspace ?? null),
            Effect.orElseSucceed(() => null),
          );
    return {
      workspaces: catalog.workspaces,
      errors: catalog.errors,
      activeWorkspace,
    };
  });

  const performActivate = Effect.fn("AgentWorkspaceMcpService.performActivate")(function* (
    scope: McpThreadInvocationScope,
    input: AgentWorkspaceMcpActivateInput,
  ) {
    const projection = yield* loadThread(scope);
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot activate a workspace.`,
      );
    }

    const live = yield* workspaces.readLive(input.name).pipe(Effect.mapError(mapWorkspaceError));
    const currentPath = projection.thread.activeWorkspace?.path ?? null;
    const sameWorkspace =
      currentPath !== null &&
      normalizeProjectPathForComparison(currentPath) ===
        normalizeProjectPathForComparison(live.workspace.path);

    if (sameWorkspace) {
      return {
        name: live.workspace.name,
        description: live.workspace.description,
        path: live.workspace.path,
        source: live.source,
        instructions: live.instructions,
        alreadyActive: true,
        note: `Workspace '${live.workspace.name}' is already active at ${live.workspace.path}. Live instructions reloaded; continue in this turn inside ${live.workspace.path}.`,
      };
    }

    yield* dispatchActiveWorkspace(
      scope.thread.threadId,
      { name: live.workspace.name, path: live.workspace.path },
      `Unable to activate workspace '${live.workspace.name}'`,
    );

    return {
      name: live.workspace.name,
      description: live.workspace.description,
      path: live.workspace.path,
      source: live.source,
      instructions: live.instructions,
      alreadyActive: false,
      note: `Workspace '${live.workspace.name}' is now active. Target directory: ${live.workspace.path}. Continue the user's request in this turn using these live instructions; perform file operations and shell commands inside ${live.workspace.path} (use paths under it or cd into it when running commands).`,
    };
  });

  const activate: AgentWorkspaceMcpService["Service"]["activate"] = Effect.fn(
    "AgentWorkspaceMcpService.activate",
  )(function* (callerScope, input) {
    const scope = yield* requireThreadScope(callerScope);
    return yield* threadWorkspaceLock.withLock(
      scope.thread.threadId,
      performActivate(scope, input),
    );
  });

  const clear: AgentWorkspaceMcpService["Service"]["clear"] = Effect.fn(
    "AgentWorkspaceMcpService.clear",
  )(function* (callerScope, _input) {
    const scope = yield* requireThreadScope(callerScope);
    return yield* threadWorkspaceLock.withLock(
      scope.thread.threadId,
      Effect.gen(function* () {
        const projection = yield* loadThread(scope);
        if (projection.thread.archivedAt !== null) {
          return yield* failure(
            "invalid_request",
            `Thread '${scope.thread.threadId}' is archived and cannot clear its workspace.`,
          );
        }
        const project = yield* loadProject(scope, projection.thread.projectId);
        const restoredCwd = projection.thread.worktreePath ?? project.workspaceRoot;
        const previous = projection.thread.activeWorkspace ?? null;
        if (previous === null) {
          return {
            clearedWorkspace: null,
            restoredCwd,
            note: `No workspace is active on this thread. Target directory remains ${restoredCwd}.`,
          };
        }

        yield* dispatchActiveWorkspace(
          scope.thread.threadId,
          null,
          "Unable to clear active workspace",
        );

        return {
          clearedWorkspace: previous,
          restoredCwd,
          note: `Cleared workspace '${previous.name}'. Continue in this turn with target directory ${restoredCwd} (use paths under it or cd into it when running commands).`,
        };
      }),
    );
  });

  const register: AgentWorkspaceMcpService["Service"]["register"] = Effect.fn(
    "AgentWorkspaceMcpService.register",
  )(function* (_scope, workspacePath) {
    return yield* workspaces.register(workspacePath).pipe(
      Effect.tap((result) => syncWorkspaceProject(result.workspace.path)),
      Effect.mapError(mapWorkspaceError),
    );
  });

  const create: AgentWorkspaceMcpService["Service"]["create"] = Effect.fn(
    "AgentWorkspaceMcpService.create",
  )(function* (_scope, input) {
    return yield* workspaces.create(input).pipe(
      Effect.tap((result) => syncWorkspaceProject(result.workspace.path)),
      Effect.mapError(mapWorkspaceError),
    );
  });

  const unregister: AgentWorkspaceMcpService["Service"]["unregister"] = Effect.fn(
    "AgentWorkspaceMcpService.unregister",
  )(function* (_scope, workspacePath) {
    return yield* workspaces.unregister(workspacePath).pipe(Effect.mapError(mapWorkspaceError));
  });

  return AgentWorkspaceMcpService.of({
    list,
    activate,
    clear,
    register,
    create,
    unregister,
  });
});

export const layer: Layer.Layer<
  AgentWorkspaceMcpService,
  never,
  | SecureRandom.SecureRandom
  | AgentWorkspaceService.AgentWorkspaceService
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
> = Layer.effect(AgentWorkspaceMcpService, make);
