import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, hostname, platform, arch } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// Hosts are Perpetua's own infrastructure: the machine it runs on, plus machines the
// Owner reaches over SSH. Perpetua keeps only the SSH alias; keys and addresses stay in
// the Owner's ~/.ssh/config, and ssh itself resolves them.

export type SshEntry = { alias: string; hostName: string | null; user: string | null };
export type HostCheck = { reachable: boolean; checkedAt: number; detail: string };
export type Host = {
  id: string; kind: 'local' | 'ssh'; label: string; note: string;
  address: string | null; addedAt: number | null; check: HostCheck | null;
};
export type SshProbe = (alias: string) => Promise<{ ok: boolean; output: string }>;

const systems: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
const aliasPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const text = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';

export function parseSshConfig(source: string): SshEntry[] {
  const entries = new Map<string, SshEntry>();
  let current: SshEntry[] = [];
  for (const raw of source.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    const match = /^(\S+)\s*=?\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase(), value = match[2].trim();
    if (key === 'host') {
      current = value.split(/\s+/).filter(alias => aliasPattern.test(alias)).map(alias => {
        const entry = entries.get(alias) ?? { alias, hostName: null, user: null };
        entries.set(alias, entry);
        return entry;
      });
    } else if (key === 'match') current = [];
    else if (key === 'hostname') for (const entry of current) entry.hostName ??= value;
    else if (key === 'user') for (const entry of current) entry.user ??= value;
  }
  return [...entries.values()];
}

export const sshProbe: SshProbe = alias => new Promise(resolve => {
  execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--', alias, 'uname -sm; hostname'],
    { timeout: 20_000 }, (error, stdout, stderr) => resolve(error
      ? { ok: false, output: (stderr || error.message).trim() }
      : { ok: true, output: stdout.trim() }));
});

export class HostRegistry {
  private readonly sshConfigPath: string;
  private readonly probe: SshProbe;
  private readonly now: () => number;

  constructor(private readonly db: DatabaseSync, private readonly ownerId: string,
    options: { sshConfigPath?: string; probe?: SshProbe; now?: () => number } = {}) {
    this.sshConfigPath = options.sshConfigPath ?? join(homedir(), '.ssh', 'config');
    this.probe = options.probe ?? sshProbe;
    this.now = options.now ?? Date.now;
  }

  async sshEntries(): Promise<SshEntry[]> {
    try { return parseSshConfig(await readFile(this.sshConfigPath, 'utf8')); } catch { return []; }
  }

  async overview() {
    const entries = await this.sshEntries();
    const rows = this.db.prepare(`SELECT alias,label,note,added_at,checked_at,reachable,detail FROM hosts
      WHERE owner_id=? ORDER BY added_at`).all(this.ownerId) as Array<Record<string, string | number | null>>;
    const added = new Set(rows.map(row => String(row.alias)));
    const address = (alias: string) => {
      const entry = entries.find(item => item.alias === alias);
      return entry ? (entry.user ? entry.user + '@' : '') + (entry.hostName ?? alias) : null;
    };
    const hosts: Host[] = [
      { id: 'local', kind: 'local', label: '本机', note: 'Perpetua 运行在这台机器上', address: hostname(), addedAt: null,
        check: { reachable: true, checkedAt: this.now(), detail: (systems[platform()] ?? platform()) + ' · ' + arch() } },
      ...rows.map(row => ({
        id: String(row.alias), kind: 'ssh' as const, label: String(row.label), note: String(row.note),
        address: address(String(row.alias)), addedAt: Number(row.added_at),
        check: row.checked_at === null ? null
          : { reachable: row.reachable === 1, checkedAt: Number(row.checked_at), detail: String(row.detail) },
      })),
    ];
    return {
      hosts,
      // Git remotes (user git, or a GitHub/GitLab/Bitbucket host) are not machines Perpetua can work on.
      candidates: entries.filter(entry => !added.has(entry.alias) && entry.user !== 'git'
        && !/(^|\.)(github\.com|gitlab\.com|bitbucket\.org)$/i.test(entry.hostName ?? entry.alias)).map(entry => ({ alias: entry.alias, address: address(entry.alias) })),
    };
  }

  add(raw: unknown): boolean {
    const input = (raw ?? {}) as Record<string, unknown>;
    const alias = text(input.alias, 64);
    if (!aliasPattern.test(alias) || alias === 'local') return false;
    this.db.prepare(`INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id,alias) DO UPDATE SET label=excluded.label, note=excluded.note`)
      .run(this.ownerId, alias, text(input.label, 40) || alias, text(input.note, 200), this.now());
    return true;
  }

  remove(alias: unknown): boolean {
    const name = text(alias, 64);
    const removed = Number(this.db.prepare('DELETE FROM hosts WHERE owner_id=? AND alias=?').run(this.ownerId, name).changes) > 0;
    // Work that was pointed at this host has no host any more; it must be chosen again rather than revive on re-add.
    if (removed) this.db.prepare('DELETE FROM operations_publish_hosts WHERE owner_id=? AND host=?').run(this.ownerId, name);
    return removed;
  }

  async check(alias: unknown): Promise<boolean> {
    const name = text(alias, 64);
    const known = this.db.prepare('SELECT 1 FROM hosts WHERE owner_id=? AND alias=?').get(this.ownerId, name);
    if (!known) return false;
    const result = await this.probe(name);
    const detail = result.ok ? result.output.split('\n').reverse().join(' · ') : result.output.split('\n').at(-1) || '连接失败';
    this.db.prepare('UPDATE hosts SET checked_at=?, reachable=?, detail=? WHERE owner_id=? AND alias=?')
      .run(this.now(), result.ok ? 1 : 0, detail.slice(0, 200), this.ownerId, name);
    return true;
  }
}
