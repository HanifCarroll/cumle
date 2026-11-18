-- Per-word meanings (SPEC.md, Data model): a JSON array, one {"w","base","meaning","parts"} object per spoken word, or NULL until generated.
ALTER TABLE sentences ADD COLUMN breakdown TEXT;
