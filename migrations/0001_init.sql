CREATE TABLE IF NOT EXISTS chats (
  chat_id       TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL DEFAULT '',
  role          TEXT,
  paused        INTEGER NOT NULL DEFAULT 0,
  config        TEXT    NOT NULL DEFAULT '{}',
  photo_cache   TEXT    NOT NULL DEFAULT '{}',
  persona_state TEXT    NOT NULL DEFAULT '{}',
  spend         REAL    NOT NULL DEFAULT 0,
  spend_count   INTEGER NOT NULL DEFAULT 0,
  summary       TEXT    NOT NULL DEFAULT '',
  updated_at    INTEGER NOT NULL DEFAULT 0,

  daily_upto_id INTEGER NOT NULL DEFAULT 0,
  cmd_upto_id   INTEGER NOT NULL DEFAULT 0,
  cmd_day       TEXT    NOT NULL DEFAULT '',
  mem_upto_id   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT    NOT NULL,
  role       TEXT    NOT NULL,
  content    TEXT    NOT NULL,
  meta       TEXT,
  message_id INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_msg_chat ON messages(chat_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_dedup ON messages(chat_id, role, message_id) WHERE message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS memories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT    NOT NULL,
  text       TEXT    NOT NULL,
  source     TEXT    NOT NULL DEFAULT 'auto',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_chat ON memories(chat_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_uniq ON memories(chat_id, text);
