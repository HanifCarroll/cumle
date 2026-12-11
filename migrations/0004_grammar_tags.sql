-- Additive index table for grammar-tag filtering (each sentence holds 0..N canonical grammar tags).
CREATE TABLE sentence_tags (
  tag TEXT NOT NULL,
  id INTEGER NOT NULL,
  level TEXT NOT NULL,
  type TEXT NOT NULL,
  len INTEGER NOT NULL,
  min_ep INTEGER NOT NULL,
  PRIMARY KEY (tag, id)
) WITHOUT ROWID;

CREATE INDEX sentence_tags_filter ON sentence_tags (tag, level, len, min_ep, id);

CREATE TRIGGER sentences_after_delete_tags AFTER DELETE ON sentences BEGIN
  DELETE FROM sentence_tags WHERE id = OLD.id;
END;
