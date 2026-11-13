-- One row per unique sentence; no secondary indexes to keep import writes low (SPEC.md, Decisions 7-8).
CREATE TABLE sentences (
  id INTEGER PRIMARY KEY,
  tr TEXT NOT NULL,
  literal TEXT NOT NULL,
  colloquial TEXT NOT NULL,
  level TEXT NOT NULL,
  type TEXT NOT NULL,
  words INTEGER NOT NULL,
  n_occ INTEGER NOT NULL,
  eps TEXT NOT NULL,
  occ TEXT NOT NULL
);
CREATE TABLE reviews (
  id INTEGER PRIMARY KEY,
  due INTEGER NOT NULL,
  interval REAL NOT NULL,
  reps INTEGER NOT NULL,
  lapses INTEGER NOT NULL,
  last INTEGER NOT NULL
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
