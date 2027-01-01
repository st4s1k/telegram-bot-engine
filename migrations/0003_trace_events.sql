CREATE TABLE IF NOT EXISTS trace_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  chat_id    TEXT    NOT NULL,
  trace      TEXT    NOT NULL,
  ms         INTEGER NOT NULL,
  stage      TEXT    NOT NULL,
  kind       TEXT,
  outcome    TEXT,
  elapsed_ms INTEGER,
  cost       REAL,
  detail     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trace_events_chat  ON trace_events(chat_id, id);
CREATE INDEX IF NOT EXISTS idx_trace_events_trace ON trace_events(trace, id);
CREATE INDEX IF NOT EXISTS idx_trace_events_ts    ON trace_events(ts);
