import { lstat } from 'node:fs/promises';
import { ZodError } from 'zod';
import { join, sep } from 'node:path';
import { CommandConflict } from './governance.js';
import type { Governance } from './governance.js';
import { discoveredProjects, importCommandId, type Discovery } from './project-discovery.js';

// A project root means "every directory in here is one of my projects". New directories under a root are registered
// as draft projects without asking; a draft does nothing until the Owner activates it, and stopping a project is how
// the Owner says a directory is not a project, since a registered workspace is never imported again.

const everyMs = 3_600_000;

async function linkedWorktree(workspace: string) {
  // A linked worktree's .git is a file; its repository is already a project in its own right.
  return (await lstat(join(workspace, '.git')).catch(() => undefined))?.isFile() ?? false;
}

export class RootProjects {
  private last = Number.NEGATIVE_INFINITY;

  constructor(private governance: Governance, private ownerId: string,
    private discover: (roots: string[], projects: string[]) => Promise<Discovery>, private now: () => number = Date.now) {}

  /** Registers every unregistered directory under a root as a draft project and returns the new project IDs. */
  async sync(): Promise<string[]> {
    this.last = this.now();
    const { roots } = this.governance.workspaceSettings(this.ownerId);
    if (!roots.length) return [];
    const registered = this.governance.projectWorkspaces(this.ownerId);
    const { workspaces } = await this.discover(roots, registered.map(project => project.workspace));
    const created: string[] = [];
    for (const project of discoveredProjects(workspaces, registered)) {
      if (project.registeredProjectId || !roots.some(root => project.workspace.startsWith(root.endsWith(sep) ? root : root + sep))) continue;
      if (await linkedWorktree(project.workspace)) continue;
      try {
        const decision = this.governance.command(this.ownerId, { version: 1, type: 'CreateProject', projectId: project.suggestedProjectId,
          commandId: importCommandId(project.workspace, project.suggestedProjectId), payload: { title: project.title, workspace: project.workspace } });
        if (decision.verdict === 'allow') created.push(project.suggestedProjectId);
      } catch (error) {
        // One unusable directory (an ID or title the schema rejects) must not hold back the others.
        if (!(error instanceof CommandConflict) && !(error instanceof ZodError)) throw error;
      }
    }
    return created;
  }

  /** Runtime observer: rescans hourly so new directories under a root show up. Never throws. */
  async due(): Promise<boolean> {
    if (this.now() - this.last < everyMs) return false;
    try { return (await this.sync()).length > 0; } catch { return false; }
  }
}
