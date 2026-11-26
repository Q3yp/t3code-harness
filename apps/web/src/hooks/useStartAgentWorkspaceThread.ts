import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AgentWorkspaceSummary, EnvironmentId } from "@t3tools/contracts";

import { activeWorkspaceFromSummary, findExactAgentWorkspaceProject } from "~/lib/agentWorkspaces";
import { useProjects } from "~/state/entities";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useScratchProject } from "./useScratchProject";
import { useStableCallback } from "./useStableCallback";

/**
 * Starts a new draft thread rooted in an Agent Workspace, preferring an exact registered
 * project match and falling back to the environment's Scratch project.
 */
export function useStartAgentWorkspaceThread() {
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();

  return useStableCallback(
    async (
      workspace: Pick<AgentWorkspaceSummary, "name" | "path">,
      environmentId: EnvironmentId | null,
    ): Promise<void> => {
      if (environmentId === null) return;
      const nextWorkspace = activeWorkspaceFromSummary(workspace);
      const exactProject = findExactAgentWorkspaceProject(projects, environmentId, workspace.path);
      if (exactProject) {
        await handleNewThread(scopeProjectRef(exactProject.environmentId, exactProject.id), {
          activeWorkspace: nextWorkspace,
        });
        return;
      }
      const scratchProject = await openScratchProject(environmentId);
      if (scratchProject) {
        await handleNewThread(scopeProjectRef(scratchProject.environmentId, scratchProject.id), {
          activeWorkspace: nextWorkspace,
          envMode: "local",
        });
      }
    },
  );
}
