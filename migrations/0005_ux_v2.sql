-- Per-sentence normalized content lemmas and corpus frequency rank for i+1 ordering.
CREATE TABLE sentence_vocab (
  id INTEGER PRIMARY KEY,
  lemmas TEXT NOT NULL,
  lemma_count INTEGER NOT NULL,
  max_rank INTEGER NOT NULL,
  freq_score INTEGER NOT NULL
);
CREATE INDEX sentence_vocab_rank ON sentence_vocab (freq_score, id);

-- Corpus-wide lemma frequency ranks (1 = most frequent word in show).
CREATE TABLE lemma_freq (
  lemma TEXT PRIMARY KEY,
  rank INTEGER NOT NULL,
  doc_count INTEGER NOT NULL
);

-- Lemmas the user knows (updated from 'known' reviews and manual word-card toggles).
CREATE TABLE known_lemmas (
  lemma TEXT PRIMARY KEY,
  strength INTEGER NOT NULL DEFAULT 1,
  updated INTEGER NOT NULL
);

-- Chronological subtitle occurrences for Episode Reader and Pre-Watch Prep.
CREATE TABLE episode_lines (
  ep INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  id INTEGER NOT NULL,
  PRIMARY KEY (ep, start_ms, id)
) WITHOUT ROWID;

CREATE TRIGGER sentences_after_delete_ux AFTER DELETE ON sentences BEGIN
  DELETE FROM sentence_vocab WHERE id = OLD.id;
  DELETE FROM episode_lines WHERE id = OLD.id;
END;
