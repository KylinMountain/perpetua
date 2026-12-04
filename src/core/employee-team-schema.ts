// Appended by Storage to the existing, single migration history. Seeding is an
// explicit per-owner operation, never an inference about historical employees.
export const employeeTeamMigration = `
  ALTER TABLE employees ADD COLUMN role TEXT;
  ALTER TABLE employees ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
    CHECK(status IN ('active','suspended','retired'));
  ALTER TABLE employees ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK(version>0);
  ALTER TABLE employees ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
  UPDATE employees SET updated_at=created_at WHERE updated_at=0;

  CREATE TABLE employee_roles (
    owner_id TEXT NOT NULL, employee_id TEXT NOT NULL, role TEXT NOT NULL,
    assigned_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,employee_id,role),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE TABLE employee_role_defaults (
    owner_id TEXT NOT NULL, role TEXT NOT NULL, employee_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    version INTEGER NOT NULL DEFAULT 1 CHECK(version>0), updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,role),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE TABLE employee_teams (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, department TEXT NOT NULL,
    default_employee_id TEXT, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    version INTEGER NOT NULL DEFAULT 1 CHECK(version>0), updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,id),
    FOREIGN KEY(owner_id,default_employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE TABLE employee_profile_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, employee_id TEXT NOT NULL,
    version INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL CHECK(json_valid(detail)),
    created_at INTEGER NOT NULL, UNIQUE(owner_id,employee_id,version),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE TABLE employee_memories (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, employee_id TEXT NOT NULL,
    id TEXT NOT NULL, project_id TEXT, kind TEXT NOT NULL CHECK(kind IN ('note','experience','preference')),
    body TEXT, source_ref TEXT NOT NULL, source_digest TEXT NOT NULL,
    confidence TEXT NOT NULL CHECK(confidence IN ('unverified','verified')),
    observed_at INTEGER NOT NULL, valid_until INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
    supersedes_id TEXT, withdrawn_at INTEGER, version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
    record_digest TEXT NOT NULL, UNIQUE(owner_id,employee_id,id),
    CHECK(valid_until>observed_at), CHECK(withdrawn_at IS NULL OR body IS NULL),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
    FOREIGN KEY(owner_id,employee_id,supersedes_id) REFERENCES employee_memories(owner_id,employee_id,id)
  ) STRICT;
  CREATE INDEX employee_memory_context ON employee_memories(owner_id,employee_id,project_id,sequence);
  CREATE UNIQUE INDEX employee_memory_successor ON employee_memories(owner_id,employee_id,supersedes_id)
    WHERE supersedes_id IS NOT NULL;
`;
