-- Lookup tables for card filters (SPEC.md, Decision 8). len is the length bucket: 0 short (1-4 words), 1 medium (5-9), 2 long (10+).
-- ep 0 means "all episodes"; every sentence also has one row per episode it occurs in.
-- card_index holds the sentences that have no review yet. Its primary key walks one episode in id order (the stable shuffle) for
-- broad filters; card_index_cell seeks straight to rare filter cells. card_counts holds how many sentences (reviewed or not) are in each cell.
-- Triggers keep both in step with sentences and reviews, so imports and review writes need no extra statements.
CREATE TABLE card_index (
  ep INTEGER NOT NULL,
  id INTEGER NOT NULL,
  level TEXT NOT NULL,
  type TEXT NOT NULL,
  len INTEGER NOT NULL,
  PRIMARY KEY (ep, id)
) WITHOUT ROWID;
CREATE INDEX card_index_cell ON card_index (ep, level, type, len, id);
CREATE TABLE card_counts (
  ep INTEGER NOT NULL,
  level TEXT NOT NULL,
  type TEXT NOT NULL,
  len INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (ep, level, type, len)
) WITHOUT ROWID;
INSERT INTO card_index
  SELECT 0, id, level, type, (words > 4) + (words > 9) FROM sentences;
INSERT OR IGNORE INTO card_index
  SELECT e.value, s.id, s.level, s.type, (s.words > 4) + (s.words > 9) FROM sentences s, json_each(s.eps) e;
INSERT INTO card_counts SELECT ep, level, type, len, COUNT(*) FROM card_index GROUP BY ep, level, type, len;
DELETE FROM card_index WHERE id IN (SELECT id FROM reviews);
CREATE INDEX reviews_due ON reviews (due);

-- The importer upserts (INSERT ... ON CONFLICT(id) DO UPDATE): a new row fires the insert trigger and an existing row the update
-- trigger. Never write sentences with INSERT OR REPLACE: it replaces the old row without firing the delete trigger, which would
-- count the sentence twice (and it would wipe breakdown).
CREATE TRIGGER sentences_after_insert AFTER INSERT ON sentences BEGIN
  INSERT INTO card_counts
    SELECT e.value, NEW.level, NEW.type, (NEW.words > 4) + (NEW.words > 9), 0
    FROM (SELECT 0 AS value UNION SELECT value FROM json_each(NEW.eps)) e
    WHERE NOT EXISTS (SELECT 1 FROM card_counts c WHERE c.ep = e.value AND c.level = NEW.level AND c.type = NEW.type AND c.len = (NEW.words > 4) + (NEW.words > 9));
  UPDATE card_counts SET n = n + 1
    WHERE ep IN (SELECT 0 UNION SELECT value FROM json_each(NEW.eps))
    AND level = NEW.level AND type = NEW.type AND len = (NEW.words > 4) + (NEW.words > 9);
  INSERT OR IGNORE INTO card_index
    SELECT e.value, NEW.id, NEW.level, NEW.type, (NEW.words > 4) + (NEW.words > 9)
    FROM (SELECT 0 AS value UNION SELECT value FROM json_each(NEW.eps)) e
    WHERE NOT EXISTS (SELECT 1 FROM reviews r WHERE r.id = NEW.id);
END;
CREATE TRIGGER sentences_after_delete AFTER DELETE ON sentences BEGIN
  UPDATE card_counts SET n = n - 1
    WHERE ep IN (SELECT 0 UNION SELECT value FROM json_each(OLD.eps))
    AND level = OLD.level AND type = OLD.type AND len = (OLD.words > 4) + (OLD.words > 9);
  DELETE FROM card_index WHERE ep IN (SELECT 0 UNION SELECT value FROM json_each(OLD.eps)) AND id = OLD.id;
END;
-- An update that changes a filter field is a delete of the old row followed by an insert of the new one. Updates that leave the
-- filter fields as they were (a re-upload of the same translation, a breakdown) write nothing here.
CREATE TRIGGER sentences_after_update AFTER UPDATE OF id, level, type, words, eps ON sentences
WHEN OLD.id <> NEW.id OR OLD.level <> NEW.level OR OLD.type <> NEW.type OR OLD.eps <> NEW.eps
  OR (OLD.words > 4) + (OLD.words > 9) <> (NEW.words > 4) + (NEW.words > 9) BEGIN
  UPDATE card_counts SET n = n - 1
    WHERE ep IN (SELECT 0 UNION SELECT value FROM json_each(OLD.eps))
    AND level = OLD.level AND type = OLD.type AND len = (OLD.words > 4) + (OLD.words > 9);
  DELETE FROM card_index WHERE ep IN (SELECT 0 UNION SELECT value FROM json_each(OLD.eps)) AND id = OLD.id;
  INSERT INTO card_counts
    SELECT e.value, NEW.level, NEW.type, (NEW.words > 4) + (NEW.words > 9), 0
    FROM (SELECT 0 AS value UNION SELECT value FROM json_each(NEW.eps)) e
    WHERE NOT EXISTS (SELECT 1 FROM card_counts c WHERE c.ep = e.value AND c.level = NEW.level AND c.type = NEW.type AND c.len = (NEW.words > 4) + (NEW.words > 9));
  UPDATE card_counts SET n = n + 1
    WHERE ep IN (SELECT 0 UNION SELECT value FROM json_each(NEW.eps))
    AND level = NEW.level AND type = NEW.type AND len = (NEW.words > 4) + (NEW.words > 9);
  INSERT OR IGNORE INTO card_index
    SELECT e.value, NEW.id, NEW.level, NEW.type, (NEW.words > 4) + (NEW.words > 9)
    FROM (SELECT 0 AS value UNION SELECT value FROM json_each(NEW.eps)) e
    WHERE NOT EXISTS (SELECT 1 FROM reviews r WHERE r.id = NEW.id);
END;

-- A reviewed sentence leaves card_index: it comes back through the due list, never as a new card.
CREATE TRIGGER reviews_after_insert AFTER INSERT ON reviews BEGIN
  DELETE FROM card_index
    WHERE ep IN (SELECT 0 UNION SELECT e.value FROM sentences s, json_each(s.eps) e WHERE s.id = NEW.id) AND id = NEW.id;
END;
CREATE TRIGGER reviews_after_delete AFTER DELETE ON reviews BEGIN
  INSERT OR IGNORE INTO card_index
    SELECT 0, s.id, s.level, s.type, (s.words > 4) + (s.words > 9) FROM sentences s WHERE s.id = OLD.id
    UNION
    SELECT e.value, s.id, s.level, s.type, (s.words > 4) + (s.words > 9) FROM sentences s, json_each(s.eps) e WHERE s.id = OLD.id;
END;
