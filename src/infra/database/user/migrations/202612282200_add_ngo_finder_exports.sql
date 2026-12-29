-- NGO finder: one row per exported file. The user and the filters leave the row when the
-- account is deleted (see docs/USER-DATA-ANONYMIZATION.md). Mirrors schema.sql.

CREATE TABLE IF NOT EXISTS ngo_finder_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT,
  exported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  filters JSONB CHECK (filters IS NULL OR jsonb_typeof(filters) = 'object'),
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  data_edition TEXT NOT NULL
);
