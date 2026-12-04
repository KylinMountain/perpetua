/** Workspace, native-session and artifact indexes. Existing domain execution
 * records remain the only scheduler, authorization and accounting authority. */
export const workspaceRegistryMigration = `
CREATE TABLE workspace_locations (
  id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('employee','project','idea','execution')),
  employee_id TEXT,project_id TEXT,idea_id TEXT,parent_id TEXT,node_id TEXT NOT NULL,
  path TEXT NOT NULL,purpose TEXT NOT NULL,managed INTEGER NOT NULL CHECK(managed IN (0,1)),
  version INTEGER NOT NULL CHECK(version>0),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
  UNIQUE(owner_id,id),UNIQUE(node_id,path),
  FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
  FOREIGN KEY(owner_id,idea_id) REFERENCES ideas(owner_id,id),
  FOREIGN KEY(owner_id,parent_id) REFERENCES workspace_locations(owner_id,id)
) STRICT;
CREATE UNIQUE INDEX workspace_employee_home ON workspace_locations(owner_id,employee_id) WHERE kind='employee';
CREATE UNIQUE INDEX workspace_project_root ON workspace_locations(owner_id,project_id) WHERE kind='project';
CREATE UNIQUE INDEX workspace_idea_root ON workspace_locations(owner_id,idea_id) WHERE kind='idea';
CREATE TABLE workspace_location_history (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,workspace_id TEXT NOT NULL,
  version INTEGER NOT NULL,operation_id TEXT,record TEXT NOT NULL CHECK(json_valid(record)),created_at INTEGER NOT NULL,
  UNIQUE(owner_id,workspace_id,version)
) STRICT;
CREATE TABLE workspace_changes (
  owner_id TEXT NOT NULL,operation_id TEXT NOT NULL,kind TEXT NOT NULL,
  payload_digest TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),
  receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),created_at INTEGER NOT NULL,finished_at INTEGER,
  PRIMARY KEY(owner_id,operation_id)
) STRICT;
CREATE TABLE workspace_sessions (
  id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,employee_id TEXT,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('owner','project','idea','unassigned')),
  project_id TEXT,idea_id TEXT,task_ref TEXT,work_request_id TEXT,task_id TEXT,dispatch_id TEXT,
  execution_ref TEXT,attempt INTEGER,backend TEXT NOT NULL CHECK(backend IN ('claude','codex','dsh','tool')),
  integration_ref TEXT NOT NULL,backend_version TEXT,node_id TEXT NOT NULL,cwd TEXT NOT NULL,workspace_id TEXT,
  context_digest TEXT,context_snapshot TEXT CHECK(context_snapshot IS NULL OR json_valid(context_snapshot)),
  native_session_id TEXT,native_workspace_id TEXT,capabilities TEXT NOT NULL CHECK(json_valid(capabilities)),open_target TEXT,
  predecessor_session_ref TEXT,reason TEXT,source_ref TEXT,
  availability TEXT NOT NULL DEFAULT 'available' CHECK(availability IN ('available','unavailable','closed','unassigned')),
  created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
  UNIQUE(owner_id,id),UNIQUE(node_id,backend,integration_ref,native_session_id),
  CHECK(scope_kind!='owner' OR (project_id IS NULL AND idea_id IS NULL)),
  CHECK(scope_kind NOT IN ('project','idea') OR project_id IS NOT NULL),
  CHECK(scope_kind!='idea' OR idea_id IS NOT NULL),
  FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
  FOREIGN KEY(owner_id,idea_id) REFERENCES ideas(owner_id,id),
  FOREIGN KEY(owner_id,workspace_id) REFERENCES workspace_locations(owner_id,id),
  FOREIGN KEY(owner_id,predecessor_session_ref) REFERENCES workspace_sessions(owner_id,id)
) STRICT;
CREATE INDEX workspace_session_scope ON workspace_sessions(owner_id,employee_id,project_id,idea_id,task_ref,created_at);
-- These rows describe native-call intent/receipts and an exclusive writer.
-- They never authorize execution or change Task/Dispatch/budget state.
CREATE TABLE workspace_session_uses (
  owner_id TEXT NOT NULL,operation_id TEXT NOT NULL,session_ref TEXT NOT NULL,
  payload_digest TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),
  state TEXT NOT NULL CHECK(state IN ('prepared','launching','finished','unknown')),
  execution_ref TEXT,attempt INTEGER,receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
  created_at INTEGER NOT NULL,launched_at INTEGER,finished_at INTEGER,
  PRIMARY KEY(owner_id,operation_id),FOREIGN KEY(owner_id,session_ref) REFERENCES workspace_sessions(owner_id,id)
) STRICT;
CREATE UNIQUE INDEX workspace_session_writer ON workspace_session_uses(session_ref) WHERE state IN ('launching','unknown');
CREATE TABLE workspace_artifacts (
  id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,operation_id TEXT NOT NULL,payload_digest TEXT NOT NULL,
  workspace_id TEXT NOT NULL,project_id TEXT,idea_id TEXT,employee_id TEXT,session_ref TEXT,task_ref TEXT,
  relative_path TEXT NOT NULL,path TEXT NOT NULL,node_id TEXT NOT NULL,digest TEXT NOT NULL,size INTEGER NOT NULL,
  media_type TEXT NOT NULL,source_ref TEXT,source_digest TEXT,created_at INTEGER NOT NULL,
  CHECK(project_id IS NOT NULL OR (employee_id IS NOT NULL AND session_ref IS NOT NULL AND idea_id IS NULL)),
  UNIQUE(owner_id,id),UNIQUE(owner_id,operation_id),
  FOREIGN KEY(owner_id,workspace_id) REFERENCES workspace_locations(owner_id,id),
  FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
  FOREIGN KEY(owner_id,idea_id) REFERENCES ideas(owner_id,id),
  FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,session_ref) REFERENCES workspace_sessions(owner_id,id)
) STRICT;
CREATE TABLE workspace_artifact_manifests (
  owner_id TEXT NOT NULL,workspace_id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),created_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,workspace_id,revision),FOREIGN KEY(owner_id,workspace_id) REFERENCES workspace_locations(owner_id,id)
) STRICT;
`;
