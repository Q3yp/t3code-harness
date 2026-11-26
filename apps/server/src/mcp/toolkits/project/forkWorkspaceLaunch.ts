import {
  OrchestratorMcpFailure,
  type ProjectId,
  type ThreadActiveWorkspace,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as AgentWorkspaceService from "../../../workspace/AgentWorkspaceService.ts";
import * as MasterAssistantService from "../../../workspace/MasterAssistantService.ts";

export const resolveLaunchWorkspace = (
  workspaceName: string | undefined,
): Effect.Effect<ThreadActiveWorkspace | undefined, OrchestratorMcpFailure> =>
  workspaceName === undefined
    ? Effect.succeed(undefined)
    : Effect.serviceOption(AgentWorkspaceService.AgentWorkspaceService).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Agent Workspaces are not enabled in this environment.",
                }),
              ),
            onSome: (workspaces) =>
              workspaces.readLive(workspaceName).pipe(
                Effect.map((live) => ({
                  name: live.workspace.name,
                  path: live.workspace.path,
                })),
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: error.message,
                    }),
                ),
              ),
          }),
        ),
      );

export const resolveWorkspaceFallbackProjectId = (
  activeWorkspace: ThreadActiveWorkspace,
  unavailable: () => OrchestratorMcpFailure,
): Effect.Effect<
  ProjectId,
  OrchestratorMcpFailure,
  Project.ProjectService | ManagedProjectFolders.ManagedProjectFolders
> =>
  Project.ProjectService.pipe(
    Effect.flatMap((projects) => projects.getByWorkspaceRoot(activeWorkspace.path)),
    Effect.mapError(unavailable),
    Effect.flatMap(
      Option.match({
        onSome: (matched) => Effect.succeed(matched.id),
        onNone: () =>
          ManagedProjectFolders.ManagedProjectFolders.pipe(
            Effect.flatMap((folders) => folders.ensureScratchProject),
            Effect.map((ensured) => ensured.projectId),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          ),
      }),
    ),
  );

export const isMasterProjectId = (projectId: ProjectId): Effect.Effect<boolean> =>
  Effect.serviceOption(MasterAssistantService.MasterAssistantService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (masterAssistant) => masterAssistant.isMasterProject(projectId),
      }),
    ),
  );

export const assertNotMasterProject = (
  projectId: ProjectId,
  message: string,
): Effect.Effect<void, OrchestratorMcpFailure> =>
  isMasterProjectId(projectId).pipe(
    Effect.flatMap((isMaster) =>
      isMaster
        ? Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }))
        : Effect.void,
    ),
  );
