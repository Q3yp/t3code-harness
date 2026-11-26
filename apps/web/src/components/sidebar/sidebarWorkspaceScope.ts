import type { AgentWorkspaceSummary, EnvironmentId } from "@t3tools/contracts";

import {
  collectWorkspaceNestedProjectKeys,
  encodeWorkspaceScopeKey,
  flattenEntriesByAgentWorkspace,
  isWorkspaceScopeKey,
  parseWorkspaceScopeKey,
} from "~/lib/agentWorkspaces";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { type SidebarWorkspaceScope } from "../Sidebar.logic";

export interface SidebarWorkspaceScopeEntry {
  readonly environmentId: EnvironmentId;
  readonly workspace: AgentWorkspaceSummary;
  readonly exactProjectGroup: SidebarProjectSnapshot | null;
}

export interface SidebarProjectScopeItem {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly nestedUnderWorkspace?: boolean;
}

export function buildSidebarWorkspaceScopeMenu(input: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly primaryAgentWorkspaces: ReadonlyArray<AgentWorkspaceSummary>;
  readonly pickableGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly addProjectValue: string;
  readonly addProjectLabel: string;
  readonly allProjectsLabel: string;
}): {
  readonly workspaceByScopeKey: Map<string, SidebarWorkspaceScopeEntry>;
  readonly projectScopeItems: Array<SidebarProjectScopeItem>;
} {
  const { primaryEnvironmentId, primaryAgentWorkspaces } = input;
  const workspaces = primaryEnvironmentId === null ? [] : primaryAgentWorkspaces;
  const { items: groupedItems, exactByWorkspacePath } = flattenEntriesByAgentWorkspace({
    entries: input.pickableGroups,
    workspaces,
    getPath: (group) => {
      if (primaryEnvironmentId === null) return null;
      return (
        group.memberProjects.find((member) => member.environmentId === primaryEnvironmentId)
          ?.workspaceRoot ?? null
      );
    },
    mapWorkspace: (workspace): SidebarProjectScopeItem => ({
      value: encodeWorkspaceScopeKey(primaryEnvironmentId!, workspace.path),
      label: workspace.name,
      description: workspace.description,
    }),
    mapEntry: (project, nestedUnderWorkspace): SidebarProjectScopeItem => ({
      value: project.projectKey,
      label: project.displayName,
      ...(nestedUnderWorkspace ? { nestedUnderWorkspace: true } : {}),
    }),
  });
  const workspaceByScopeKey = new Map<string, SidebarWorkspaceScopeEntry>(
    primaryEnvironmentId === null
      ? []
      : primaryAgentWorkspaces.map((workspace) => [
          encodeWorkspaceScopeKey(primaryEnvironmentId, workspace.path),
          {
            environmentId: primaryEnvironmentId,
            workspace,
            exactProjectGroup: exactByWorkspacePath.get(workspace.path) ?? null,
          },
        ]),
  );
  const projectScopeItems: Array<SidebarProjectScopeItem> = [
    { value: input.addProjectValue, label: input.addProjectLabel },
    { value: "all", label: input.allProjectsLabel },
    ...groupedItems,
  ];
  return { workspaceByScopeKey, projectScopeItems };
}

export function partitionSidebarScopeKeys(keys: ReadonlyArray<string>): {
  readonly workspaceScopeKeys: Array<string>;
  readonly projectScopeKeys: Array<string>;
  readonly workspaceScopes: Array<SidebarWorkspaceScope>;
} {
  const workspaceScopeKeys: Array<string> = [];
  const projectScopeKeys: Array<string> = [];
  const workspaceScopes: Array<SidebarWorkspaceScope> = [];
  for (const key of keys) {
    if (isWorkspaceScopeKey(key)) {
      workspaceScopeKeys.push(key);
      const parsed = parseWorkspaceScopeKey(key);
      if (parsed) workspaceScopes.push(parsed);
    } else {
      projectScopeKeys.push(key);
    }
  }
  return { workspaceScopeKeys, projectScopeKeys, workspaceScopes };
}

export function deriveSidebarChosenScopeProjectKeys(input: {
  readonly chosenProjectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly chosenWorkspaceScopes: ReadonlyArray<SidebarWorkspaceScope>;
  readonly projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly workspaceRoot: string;
  }>;
}): Set<string> | null {
  const workspaceNestedProjectKeys = collectWorkspaceNestedProjectKeys(
    input.projects,
    input.chosenWorkspaceScopes,
  );
  if (input.chosenProjectGroups.length === 0 && workspaceNestedProjectKeys.length === 0) {
    return null;
  }
  return new Set([
    ...input.chosenProjectGroups.flatMap((project) =>
      project.memberProjectRefs.map(
        (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
      ),
    ),
    ...workspaceNestedProjectKeys,
  ]);
}
