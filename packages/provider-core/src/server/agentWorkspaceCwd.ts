import { normalizeProjectPathForComparison } from "@t3tools/shared/path";

import type { ProviderAdapterV2AgentWorkspaces } from "./ProviderAdapter.ts";

const sameWorkspacePath = (left: string, right: string): boolean =>
  normalizeProjectPathForComparison(left) === normalizeProjectPathForComparison(right);

/**
 * Preserves the original provider session cwd when resuming across an in-turn Agent Workspace
 * switch (activate or clear), so native session resume stays anchored while file/shell actions
 * target the active workspace.
 */
export function resolveAgentWorkspaceResumedCwd<T extends string | null>(input: {
  readonly requestedCwd: T;
  readonly resumedCwd: string | null | undefined;
  readonly agentWorkspaces: ProviderAdapterV2AgentWorkspaces | undefined;
  readonly allowResume?: boolean;
}): T | string {
  if (input.allowResume === false || input.resumedCwd == null) {
    return input.requestedCwd;
  }
  if (input.requestedCwd !== null && sameWorkspacePath(input.resumedCwd, input.requestedCwd)) {
    return input.requestedCwd;
  }
  const hasActiveOrKnownWorkspace =
    input.agentWorkspaces?.activeWorkspace != null ||
    (input.agentWorkspaces?.workspaces.some((workspace) =>
      sameWorkspacePath(workspace.path, input.resumedCwd!),
    ) ??
      false);
  return hasActiveOrKnownWorkspace ? input.resumedCwd : input.requestedCwd;
}
