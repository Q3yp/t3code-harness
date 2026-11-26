import type {
  AgentWorkspaceSummary,
  EnvironmentId,
  ThreadActiveWorkspace,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison, workspaceRelativeFilePath } from "@t3tools/shared/path";

const WORKSPACE_SCOPE_PREFIX = "agent-workspace:";

function normalizeWorkspacePath(value: string): string {
  return normalizeProjectPathForComparison(value).replaceAll("\\", "/");
}

export function workspacePathsEqual(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  return normalizeWorkspacePath(left) === normalizeWorkspacePath(right);
}

export function isPathWithinWorkspace(candidatePath: string, workspacePath: string): boolean {
  return workspaceRelativeFilePath(candidatePath.trim(), workspacePath.trim()) !== null;
}

function findContainingAgentWorkspace<T extends Pick<AgentWorkspaceSummary, "path">>(
  folderPath: string | null | undefined,
  workspaces: ReadonlyArray<T>,
): T | null {
  if (!folderPath) return null;
  let best: T | null = null;
  let bestLength = -1;
  for (const workspace of workspaces) {
    if (!isPathWithinWorkspace(folderPath, workspace.path)) continue;
    const length = normalizeWorkspacePath(workspace.path).length;
    if (length > bestLength) {
      best = workspace;
      bestLength = length;
    }
  }
  return best;
}

export function encodeWorkspaceScopeKey(
  environmentId: EnvironmentId,
  workspacePath: string,
): string {
  return `${WORKSPACE_SCOPE_PREFIX}${environmentId}:${normalizeWorkspacePath(workspacePath)}`;
}

export function isWorkspaceScopeKey(key: string): boolean {
  return key.startsWith(WORKSPACE_SCOPE_PREFIX);
}

export function parseWorkspaceScopeKey(
  key: string,
): { readonly environmentId: EnvironmentId; readonly normalizedPath: string } | null {
  if (!key.startsWith(WORKSPACE_SCOPE_PREFIX)) return null;
  const rest = key.slice(WORKSPACE_SCOPE_PREFIX.length);
  const separatorIndex = rest.indexOf(":");
  if (separatorIndex <= 0) return null;
  const environmentId = rest.slice(0, separatorIndex) as EnvironmentId;
  const normalizedPath = rest.slice(separatorIndex + 1);
  if (!normalizedPath) return null;
  return { environmentId, normalizedPath };
}

export function activeWorkspaceFromSummary(
  workspace: Pick<AgentWorkspaceSummary, "name" | "path">,
): ThreadActiveWorkspace {
  return { name: workspace.name, path: workspace.path };
}

export function findExactAgentWorkspaceProject<
  T extends { readonly environmentId: EnvironmentId; readonly workspaceRoot: string },
>(
  projects: ReadonlyArray<T>,
  environmentId: EnvironmentId | null,
  workspacePath: string,
): T | undefined {
  if (environmentId === null) return undefined;
  return projects.find(
    (project) =>
      project.environmentId === environmentId &&
      workspacePathsEqual(project.workspaceRoot, workspacePath),
  );
}

export function collectWorkspaceNestedProjectKeys(
  projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly workspaceRoot: string;
  }>,
  scopes: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly normalizedPath: string }>,
): Array<string> {
  if (scopes.length === 0) return [];
  return projects
    .filter((project) =>
      scopes.some(
        (scope) =>
          scope.environmentId === project.environmentId &&
          isPathWithinWorkspace(project.workspaceRoot, scope.normalizedPath),
      ),
    )
    .map((project) => `${project.environmentId}:${project.id}`);
}

function groupEntriesByAgentWorkspace<T, W extends Pick<AgentWorkspaceSummary, "path">>(input: {
  readonly entries: ReadonlyArray<T>;
  readonly workspaces: ReadonlyArray<W>;
  readonly getPath: (entry: T) => string | null;
}): {
  readonly exactByWorkspacePath: Map<string, T>;
  readonly nestedByWorkspacePath: Map<string, Array<T>>;
  readonly standalone: Array<T>;
} {
  const exactByWorkspacePath = new Map<string, T>();
  const nestedByWorkspacePath = new Map<string, Array<T>>();
  const standalone: Array<T> = [];
  for (const entry of input.entries) {
    const entryPath = input.getPath(entry);
    const containing = entryPath ? findContainingAgentWorkspace(entryPath, input.workspaces) : null;
    if (!containing || !entryPath) {
      standalone.push(entry);
      continue;
    }
    if (workspacePathsEqual(entryPath, containing.path)) {
      if (!exactByWorkspacePath.has(containing.path)) {
        exactByWorkspacePath.set(containing.path, entry);
      }
      continue;
    }
    const list = nestedByWorkspacePath.get(containing.path) ?? [];
    list.push(entry);
    nestedByWorkspacePath.set(containing.path, list);
  }
  return { exactByWorkspacePath, nestedByWorkspacePath, standalone };
}

export function flattenEntriesByAgentWorkspace<
  T,
  W extends Pick<AgentWorkspaceSummary, "path">,
  R,
>(input: {
  readonly entries: ReadonlyArray<T>;
  readonly workspaces: ReadonlyArray<W>;
  readonly getPath: (entry: T) => string | null;
  readonly mapWorkspace: (workspace: W, exactEntry: T | undefined) => R;
  readonly mapEntry: (entry: T, nestedUnderWorkspace: boolean) => R | null;
}): {
  readonly items: Array<R>;
  readonly exactByWorkspacePath: Map<string, T>;
} {
  const { exactByWorkspacePath, nestedByWorkspacePath, standalone } = groupEntriesByAgentWorkspace({
    entries: input.entries,
    workspaces: input.workspaces,
    getPath: input.getPath,
  });
  const items: Array<R> = [];
  for (const workspace of input.workspaces) {
    items.push(input.mapWorkspace(workspace, exactByWorkspacePath.get(workspace.path)));
    for (const entry of nestedByWorkspacePath.get(workspace.path) ?? []) {
      const mapped = input.mapEntry(entry, true);
      if (mapped !== null) items.push(mapped);
    }
  }
  for (const entry of standalone) {
    const mapped = input.mapEntry(entry, false);
    if (mapped !== null) items.push(mapped);
  }
  return { items, exactByWorkspacePath };
}
