import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { required } from './model.js';

const git = promisify(execFile);

export interface EngineeringCheck {
  kind: 'git-diff-check';
  revision: string | null;
  status: 'passed' | 'failed' | 'unavailable';
  exitCode: number | null;
  output: string;
}

export function configuredGitChecks(env = process.env): ReadonlySet<string> {
  if (!env.PERPETUAL_GIT_CHECK_PROJECTS) return new Set();
  const projects: unknown = JSON.parse(env.PERPETUAL_GIT_CHECK_PROJECTS);
  if (!Array.isArray(projects)) throw new Error('PERPETUAL_GIT_CHECK_PROJECTS must be a JSON array of project IDs');
  return new Set(projects.map(id => required(id, 'project ID', 128)));
}

export async function checkGitDiff(workspace: string, signal: AbortSignal): Promise<EngineeringCheck> {
  const options = {
    cwd: workspace, signal, maxBuffer: 64 * 1024, timeout: 10_000,
    env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0'},
  };
  let revision: string | null = null;
  try {
    const root = await git('git', ['rev-parse', '--show-toplevel'], options);
    if (await realpath(root.stdout.trimEnd()) !== workspace) {
      return {kind:'git-diff-check', revision, status:'unavailable', exitCode:null, output:'Workspace is not the repository root'};
    }
    revision = (await git('git', ['rev-parse', '--verify', 'HEAD'], options)).stdout.trim();
    const result = await git('git', ['-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', '--no-textconv',
      '--check', revision, '--'], options);
    return {kind:'git-diff-check', revision, status:'passed', exitCode:0, output:result.stdout + result.stderr};
  } catch (error) {
    const failure = error as {code?: unknown; stdout?: string; stderr?: string};
    const exitCode = typeof failure.code === 'number' ? failure.code : null;
    return {
      kind:'git-diff-check', revision, status:revision && exitCode === 2 ? 'failed' : 'unavailable',
      exitCode, output: (failure.stdout ?? '') + (failure.stderr ?? ''),
    };
  }
}
