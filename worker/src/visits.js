/**
 * Counting what people actually look at.
 *
 * Nothing on the site measured anything, so every decision about it was a
 * guess — which page is worth the work, whether anyone reaches signup,
 * whether a round brings people back. Four numbers would have answered
 * most of it and there were none.
 *
 * This is deliberately first-party, on the Worker and D1 that already
 * exist, rather than a third-party script:
 *
 *   - No cookie and no persistent identifier, so no consent banner and
 *     nothing to explain to players who are mostly under 18.
 *   - No IP address and no user agent stored. A visit is a row with a
 *     path, a day, and where it came from.
 *   - The data stays in the league's own database rather than someone
 *     else's product.
 *
 * What that costs: it cannot tell you unique visitors, only visits and
 * sessions, and a session is "a browser tab since it was opened". That
 * is honest about what it measures, which a cookieless third party
 * usually is not.
 */

/** Keep a rolling window. Nothing here needs last year's traffic. */
export const KEEP_DAYS = 120;

/** Paths longer than this are truncated rather than refused. */
const MAX_PATH = 120;

/** A day key in UTC, which is what the aggregates group by. */
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Referrers are reduced to a host before they are stored.
 *
 * A full referrer URL can carry a search query, a Discord channel id or
 * somebody's user id in a path. The useful part is which site sent them,
 * which is the host alone.
 */
export function refHost(ref) {
  if (!ref) return '';
  try {
    const h = new URL(String(ref)).hostname.replace(/^www\./, '');
    return h.slice(0, 60);
  } catch (e) { return ''; }
}

/** Our own pages are not a referrer worth recording. */
export function isSelf(host, siteHost) {
  if (!host) return true;
  return !!siteHost && host === String(siteHost).replace(/^www\./, '');
}

/**
 * Tidy a reported path into something groupable.
 *
 * It arrives from the page, so it is untrusted: anything could be in it.
 * It is cut to the site's own route shape (class / page / thing) and
 * anything else is dropped, which also stops the table filling with one
 * row per spam URL if the endpoint is found.
 */
export function cleanPath(path) {
  let p = String(path == null ? '' : path).trim();
  if (!p || p[0] !== '/') return '';
  p = p.split('?')[0].split('#')[0];
  if (p.length > MAX_PATH) p = p.slice(0, MAX_PATH);
  // Printable ASCII only. A path is a slug here, by construction.
  if (/[^\x20-\x7e]/.test(p)) return '';
  return p;
}

export function tableSql() {
  return `CREATE TABLE IF NOT EXISTS page_view (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      INTEGER NOT NULL,
    day     TEXT    NOT NULL,
    path    TEXT    NOT NULL,
    page    TEXT    NOT NULL DEFAULT '',
    cls     TEXT    NOT NULL DEFAULT '',
    ref     TEXT    NOT NULL DEFAULT '',
    entry   INTEGER NOT NULL DEFAULT 0
  )`;
}

/**
 * Record one view.
 *
 * Returns what it stored rather than a bare ok, so a test can assert the
 * shaping rather than the insert.
 */
export async function recordView(env, body, now = Date.now()) {
  const path = cleanPath(body && body.path);
  if (!path) return { ok: false, error: 'bad path' };

  const page = String((body && body.page) || '').slice(0, 24).replace(/[^a-z]/g, '');
  const cls = String((body && body.cls) || '').toLowerCase().slice(0, 8).replace(/[^a-z0-9]/g, '');
  let ref = refHost(body && body.ref);
  if (isSelf(ref, env && env.SITE_HOST)) ref = '';
  // The first view in a browser tab. Not a unique visitor: a session.
  const entry = (body && body.entry) ? 1 : 0;

  const row = { at: now, day: dayOf(now), path, page, cls, ref, entry };
  if (!env || !env.DB) return { ok: true, stored: false, row };

  await env.DB.prepare(
    `INSERT INTO page_view (at, day, path, page, cls, ref, entry)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(row.at, row.day, row.path, row.page, row.cls, row.ref, row.entry).run();

  return { ok: true, stored: true, row };
}

/** Drop anything past the window. Called from the daily cron. */
export async function sweepViews(env, now = Date.now()) {
  if (!env || !env.DB) return 0;
  const cut = dayOf(now - KEEP_DAYS * 86400000);
  const r = await env.DB.prepare(`DELETE FROM page_view WHERE day < ?`).bind(cut).run();
  return (r && r.meta && r.meta.changes) || 0;
}

/**
 * The numbers worth looking at, for the last `days` days.
 *
 * Four questions, in the order they matter: how many visits, how many
 * sessions, which pages, and where people came from.
 */
export async function viewStats(env, days = 14, now = Date.now()) {
  if (!env || !env.DB) return { ok: false, error: 'no database' };
  const span = Math.max(1, Math.min(Number(days) || 14, KEEP_DAYS));
  const from = dayOf(now - (span - 1) * 86400000);

  const all = async (sql, ...bind) => {
    const r = await env.DB.prepare(sql).bind(...bind).all();
    return (r && r.results) || [];
  };

  const [totals, byDay, byPath, byRef, byClass] = await Promise.all([
    all(`SELECT COUNT(*) AS views, SUM(entry) AS sessions
           FROM page_view WHERE day >= ?`, from),
    all(`SELECT day, COUNT(*) AS views, SUM(entry) AS sessions
           FROM page_view WHERE day >= ? GROUP BY day ORDER BY day`, from),
    all(`SELECT path, COUNT(*) AS views
           FROM page_view WHERE day >= ? GROUP BY path
          ORDER BY views DESC LIMIT 25`, from),
    // An empty referrer is a direct visit or one from an app that strips
    // it, which is most of Discord. Worth showing, not worth hiding.
    all(`SELECT ref, COUNT(*) AS views
           FROM page_view WHERE day >= ? AND ref <> '' GROUP BY ref
          ORDER BY views DESC LIMIT 15`, from),
    all(`SELECT cls, COUNT(*) AS views
           FROM page_view WHERE day >= ? AND cls <> '' GROUP BY cls
          ORDER BY views DESC`, from),
  ]);

  const t = totals[0] || {};
  return {
    ok: true,
    days: span,
    from,
    views: Number(t.views) || 0,
    sessions: Number(t.sessions) || 0,
    byDay, byPath, byRef, byClass,
  };
}
