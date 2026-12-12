// Attempts and costs belong to the shared execution protocol and department ledger.
export const designEvents = `CREATE TABLE IF NOT EXISTS design_deliberation_events (
  owner TEXT NOT NULL, project TEXT NOT NULL, room TEXT NOT NULL,
  sequence INTEGER NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
  actor TEXT NOT NULL, command TEXT NOT NULL CHECK(json_valid(command)),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  PRIMARY KEY (owner,project,room,sequence), UNIQUE(owner,project,room,operation)
) STRICT;`;
export const designWorkMigration = designEvents + `
  CREATE TABLE design_work (
    owner TEXT NOT NULL, project TEXT NOT NULL, room TEXT NOT NULL,
    source TEXT NOT NULL, fingerprint TEXT NOT NULL, previous TEXT, request TEXT NOT NULL, mandate TEXT NOT NULL,
    members TEXT NOT NULL, version INTEGER NOT NULL, stage TEXT NOT NULL,
    due INTEGER NOT NULL, remaining INTEGER NOT NULL, updated INTEGER NOT NULL,
    error TEXT, active TEXT, ticket TEXT, grant TEXT,
    PRIMARY KEY(owner,room), UNIQUE(owner,project,source),
    FOREIGN KEY(owner,project) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE INDEX design_pending ON design_work(owner,stage,updated);
  CREATE TABLE design_turns (
    owner TEXT NOT NULL, room TEXT NOT NULL, operation TEXT NOT NULL, stage TEXT NOT NULL,
    actor TEXT NOT NULL, revision TEXT, prompt_digest TEXT NOT NULL, backend TEXT NOT NULL,
    session TEXT, receipt TEXT, accepted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner,operation), UNIQUE(owner,backend,session),
    FOREIGN KEY(owner,room) REFERENCES design_work(owner,room)
  ) STRICT;
`;

// A discussion may belong directly to its owner before there is a project.
// Storage runs migrations with foreign keys off and checks all references before commit.
export const discussionMigration = `
  CREATE TABLE meeting_work (
    owner TEXT NOT NULL, project TEXT, room TEXT NOT NULL,
    source TEXT NOT NULL, fingerprint TEXT NOT NULL, previous TEXT, request TEXT NOT NULL, mandate TEXT NOT NULL,
    members TEXT NOT NULL, version INTEGER NOT NULL, stage TEXT NOT NULL,
    due INTEGER NOT NULL, remaining INTEGER NOT NULL, updated INTEGER NOT NULL,
    error TEXT, active TEXT, ticket TEXT, grant TEXT, subject TEXT,
    PRIMARY KEY(owner,room), UNIQUE(owner,project,source),
    FOREIGN KEY(owner,project) REFERENCES projects(owner_id,id),
    CHECK(subject IS NULL OR (ticket IS NULL AND grant IS NULL))
  ) STRICT;
  INSERT INTO meeting_work SELECT *,NULL FROM design_work;
  DROP TABLE design_work;
  ALTER TABLE meeting_work RENAME TO design_work;
  CREATE INDEX design_pending ON design_work(owner,stage,updated);
  CREATE UNIQUE INDEX discussion_source ON design_work(owner,source) WHERE project IS NULL;
  CREATE TABLE discussion_rounds (
    owner TEXT NOT NULL, room TEXT NOT NULL, number INTEGER NOT NULL, message TEXT NOT NULL,
    revision TEXT NOT NULL, PRIMARY KEY(owner,room,number), UNIQUE(owner,room,revision),
    FOREIGN KEY(owner,room) REFERENCES design_work(owner,room)
  ) STRICT;
  CREATE TABLE discussion_handoffs (
    owner TEXT NOT NULL, room TEXT NOT NULL, revision TEXT NOT NULL, kind TEXT NOT NULL,
    project TEXT NOT NULL, ticket TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(owner,room,revision,kind), UNIQUE(owner,ticket),
    FOREIGN KEY(owner,room) REFERENCES design_work(owner,room),
    FOREIGN KEY(owner,ticket) REFERENCES tickets(owner_id,key)
  ) STRICT;
`;
