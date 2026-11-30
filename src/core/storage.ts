import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';

const migrations = [
  `
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE projects (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    workspace TEXT NOT NULL,
    steward_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('draft', 'active', 'paused')),
    version INTEGER NOT NULL CHECK(version > 0),
    priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 3),
    purpose TEXT,
    report_interval_ms INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, id)
  ) STRICT;

  CREATE TABLE goals (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    baseline TEXT NOT NULL,
    target TEXT NOT NULL,
    criteria TEXT NOT NULL CHECK(json_valid(criteria)),
    review_interval_ms INTEGER NOT NULL CHECK(review_interval_ms > 0),
    version INTEGER NOT NULL CHECK(version > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;

  CREATE TABLE mandates (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    action TEXT NOT NULL,
    max_units INTEGER NOT NULL CHECK(max_units > 0),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    version INTEGER NOT NULL CHECK(version > 0),
    PRIMARY KEY(owner_id, project_id, goal_id),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id)
  ) STRICT;

  CREATE TABLE budget_accounts (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    limit_units INTEGER NOT NULL CHECK(limit_units >= 0),
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;

  CREATE TABLE wakeups (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation > 0),
    due_at INTEGER NOT NULL,
    reasons TEXT NOT NULL CHECK(json_valid(reasons)),
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  CREATE INDEX wakeups_due ON wakeups(due_at);

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    type TEXT NOT NULL,
    digest TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('allow', 'deny')),
    reason TEXT NOT NULL,
    entity_version INTEGER,
    recorded_at INTEGER NOT NULL,
    UNIQUE(actor_id, command_id)
  ) STRICT;

  CREATE TABLE outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    type TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    correlation_id TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  CREATE INDEX outbox_owner_cursor ON outbox(owner_id, sequence);
  `,
];

export class Storage {
  private constructor(readonly db: DatabaseSync) {}

  static async open(path: string): Promise<Storage> {
    const alreadyExists = path !== ':memory:' && existsSync(path);
    const storage = new Storage(new DatabaseSync(path));
    try {
      const db = storage.db;
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      const hasMigrations = tables.some(row => row.name === 'schema_migrations');
      if (!hasMigrations && tables.length) throw new Error('Database is not a Perpetua employee database');
      const readVersions = () => hasMigrations
        ? db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => Number(row.version))
        : [];
      const versions = readVersions();
      if (versions.length > migrations.length || versions.some((version, index) => version !== index + 1)) {
        throw new Error('Unsupported Perpetua schema version');
      }
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      if (versions.length < migrations.length) {
        if (alreadyExists && hasMigrations) {
          await storage.backupTo(`${path}.before-v${versions.length + 1}.${randomUUID()}`);
        }
        storage.transaction(() => {
          if (!hasMigrations && db.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()) {
            throw new Error('Database schema changed while opening. Retry.');
          }
          if (readVersions().length !== versions.length) throw new Error('Database schema changed while opening. Retry.');
          for (const [index, sql] of migrations.entries()) {
            if (index < versions.length) continue;
            db.exec(sql);
            db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(index + 1, Date.now());
          }
        });
      }
      return storage;
    } catch (error) {
      storage.close();
      throw error;
    }
  }

  transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async backupTo(path: string): Promise<void> {
    if (existsSync(path)) throw new Error('Backup destination already exists');
    await backup(this.db, path);
  }

  close(): void { this.db.close(); }
}
