-- Migration number: 0003 	 2026-12-09T00:00:00.000Z
-- Adds claimed_at to the two mapping tables (#28). Before creating a Motion
-- task or project, the Worker inserts the mapping row with a NULL Motion ID and
-- claimed_at set to the time in milliseconds since the epoch. A second request
-- that finds this placeholder does not create another Motion object. Once the
-- Motion object exists, the Worker stores its ID and sets claimed_at back to
-- NULL. Existing rows keep claimed_at NULL and are unaffected.
ALTER TABLE issue_task_map ADD COLUMN claimed_at INTEGER;
ALTER TABLE repo_project_map ADD COLUMN claimed_at INTEGER;
