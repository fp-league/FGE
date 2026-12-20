-- The Discord message that a live session keeps editing.
--
-- Its own table rather than two more columns on race_control, because
-- the migrate workflow replays every file in this folder on every run
-- and SQLite has no ADD COLUMN IF NOT EXISTS: the second run would fail
-- on a column that is already there. CREATE TABLE IF NOT EXISTS replays
-- safely forever.
--
-- One row, id 'live'. message_id is the Discord message being edited in
-- place; last_edit throttles how often that happens; posted_sig is the
-- last thing actually sent, so an update that changes nothing visible
-- does not spend an edit.

CREATE TABLE IF NOT EXISTS live_post (
  id         TEXT PRIMARY KEY,
  channel_id TEXT,
  message_id TEXT,
  posted_at  INTEGER,
  last_edit  INTEGER,
  posted_sig TEXT
);
