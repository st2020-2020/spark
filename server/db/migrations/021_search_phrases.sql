-- Search phrases are model output kept beside the current title and summary.
-- They follow the same row lifecycle, including purge.
ALTER TABLE organization_current
 ADD COLUMN search_phrases jsonb NOT NULL DEFAULT '[]'::jsonb,
 ADD CONSTRAINT organization_current_search_phrases_array CHECK (jsonb_typeof(search_phrases)='array');
