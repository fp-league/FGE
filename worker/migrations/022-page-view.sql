-- Page views, counted first-party.
--
-- No cookie, no identifier, no IP, no user agent: a row is a path, a day
-- and where the visit came from. That is enough to answer which pages are
-- worth the work and whether anyone reaches signup, and little enough
-- that it needs no consent banner from a mostly under-18 audience.
--
-- Replayed on every migration run, so CREATE TABLE IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS page_view (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  day     TEXT    NOT NULL,
  path    TEXT    NOT NULL,
  page    TEXT    NOT NULL DEFAULT '',
  cls     TEXT    NOT NULL DEFAULT '',
  ref     TEXT    NOT NULL DEFAULT '',
  entry   INTEGER NOT NULL DEFAULT 0
);

-- Every query in viewStats() filters by day first.
CREATE INDEX IF NOT EXISTS page_view_day ON page_view (day);
