/** Host-owned SQLite mailbox schema. */
export const MESH_SCHEMA = `CREATE TABLE IF NOT EXISTS mesh_peers (
  address TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  machine TEXT,
  project TEXT,
  status TEXT NOT NULL,
  agentGroupId TEXT
);
-- A runner that outlives a host upgrade refuses unknown mesh_peers columns, so launch data has its own tables.
CREATE TABLE IF NOT EXISTS mesh_launchers (address TEXT PRIMARY KEY, spawnedBy TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mesh_machines (name TEXT PRIMARY KEY, status TEXT NOT NULL, projects TEXT NOT NULL);
-- The cascade clears client rows when a rolled-back host rewrites mesh_machines, so a runner stops offering Codex.
CREATE TABLE IF NOT EXISTS mesh_machine_clients (
  name TEXT PRIMARY KEY REFERENCES mesh_machines(name) ON DELETE CASCADE,
  clients TEXT NOT NULL
);`;

export const INBOUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS messages_in (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,
  kind           TEXT NOT NULL,
  timestamp      TEXT NOT NULL,
  status         TEXT DEFAULT 'pending',
  process_after  TEXT,
  recurrence     TEXT,
  series_id      TEXT,
  tries          INTEGER DEFAULT 0,
  trigger        INTEGER NOT NULL DEFAULT 1,
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  content        TEXT NOT NULL,
  source_session_id TEXT,
  on_wake        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_in_series ON messages_in(series_id);
-- The mention-sticky wake check and the conversation root find their first
-- waking or silent row without a scan or a sort.
CREATE INDEX IF NOT EXISTS idx_messages_in_trigger_seq ON messages_in("trigger", seq);

CREATE TABLE IF NOT EXISTS delivered (
  message_out_id      TEXT PRIMARY KEY,
  platform_message_id TEXT,
  status              TEXT NOT NULL DEFAULT 'delivered',
  delivered_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivered_platform_message ON delivered(platform_message_id);

${MESH_SCHEMA}

CREATE TABLE IF NOT EXISTS destinations (
  name            TEXT PRIMARY KEY,
  display_name    TEXT,
  type            TEXT NOT NULL,
  channel_type    TEXT,
  platform_id     TEXT,
  agent_group_id  TEXT
);

CREATE TABLE IF NOT EXISTS session_routing (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  channel_type TEXT,
  platform_id  TEXT,
  thread_id    TEXT
);
`;

/** Runner-owned SQLite mailbox schema. */
export const OUTBOUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS messages_out (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,
  in_reply_to    TEXT,
  timestamp      TEXT NOT NULL,
  deliver_after  TEXT,
  recurrence     TEXT,
  kind           TEXT NOT NULL,
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  content        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS processing_ack (
  message_id     TEXT PRIMARY KEY,
  status         TEXT NOT NULL,
  status_changed TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS container_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  current_tool             TEXT,
  tool_declared_timeout_ms INTEGER,
  tool_started_at          TEXT,
  turn                     TEXT,
  updated_at               TEXT NOT NULL
);
`;
