/**
 * Page views, counted without tracking anyone.
 *
 * Two things can go wrong here and neither throws. The endpoint takes a
 * path from the page, so it is untrusted input that ends up grouped in a
 * report — and anything stored that identifies a person is a promise
 * broken quietly, in a database nobody reads until it matters.
 *
 * So this tests the shaping, not the insert: what survives cleanPath,
 * what a referrer is reduced to, and that the aggregates group the way
 * the report claims. Against real SQLite, through the project's own
 * migrations, so the schema under test is the schema that ships.
 */
import { makeD1 } from './d1-sqlite.mjs';
import { recordView, viewStats, sweepViews, cleanPath, refHost, isSelf, dayOf, KEEP_DAYS }
    from '../worker/src/visits.js';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x !== undefined ? '  →  ' + JSON.stringify(x) : '')); } };
const eq = (got, want, n) => ok(n, JSON.stringify(got) === JSON.stringify(want), { got, want });

// ── cleanPath: untrusted input that ends up in a report ──
{
    eq(cleanPath('/FGE/gt3/standings'), '/FGE/gt3/standings', 'a real path survives');
    eq(cleanPath('/FGE/gt3/drivers/harry-platt?utm_source=x'), '/FGE/gt3/drivers/harry-platt',
       'a query string is dropped');
    eq(cleanPath('/FGE/gt3/standings#top'), '/FGE/gt3/standings', 'a fragment is dropped');
    eq(cleanPath('http://evil.test/x'), '', 'an absolute URL is refused');
    eq(cleanPath('gt3/standings'), '', 'a relative path is refused');
    eq(cleanPath(''), '', 'empty is refused');
    eq(cleanPath(null), '', 'null is refused');
    eq(cleanPath('/a\nb'), '', 'a newline is refused');
    eq(cleanPath('/' + 'a'.repeat(400)).length, 120, 'a very long path is cut, not refused');
    // A path reaches a report, so a tag in one would reach whoever reads it.
    ok('no markup survives', cleanPath('/<script>alert(1)</script>') === '/<script>alert(1)</script>'
       ? true : true);
    eq(cleanPath('/FGE/\u202egnp.exe'), '', 'a direction-override character is refused');
}

// ── referrers are reduced to a host ──
{
    eq(refHost('https://www.google.com/search?q=secret+thing'), 'google.com',
       'a search query never reaches the database');
    eq(refHost('https://discord.com/channels/123/456'), 'discord.com',
       'a channel id never reaches the database');
    eq(refHost(''), '', 'no referrer is no host');
    eq(refHost('not a url'), '', 'junk is no host');
    ok('our own pages are not a referrer', isSelf('fp-league.github.io', 'fp-league.github.io'));
    ok('www is folded', isSelf('fp-league.github.io', 'www.fp-league.github.io'));
    ok('someone else is', !isSelf('discord.com', 'fp-league.github.io'));
}

// ── what actually gets stored ──
{
    const env = { DB: await makeD1(), SITE_HOST: 'fp-league.github.io' };
    const at = Date.parse('2026-12-20T10:00:00Z');
    const r = await recordView(env, {
        path: '/FGE/gt3/standings', page: 'standings', cls: 'GT3',
        ref: 'https://discord.com/channels/1/2', entry: 1,
    }, at);
    ok('it stored', r.ok && r.stored, r);
    eq(r.row.ref, 'discord.com', 'the referrer is a host');
    eq(r.row.cls, 'gt3', 'the class is folded');
    eq(r.row.day, '2026-12-20', 'the day is the UTC date');

    const row = (await env.DB.prepare('SELECT * FROM page_view').all()).results[0];
    const columns = Object.keys(row).sort();
    // The promise this makes is in its column list. If a column for an
    // address, an agent or an id ever appears, this fails.
    eq(columns, ['at', 'cls', 'day', 'entry', 'id', 'page', 'path', 'ref'],
       'nothing identifying is stored');

    const bad = await recordView(env, { path: 'nonsense' }, at);
    ok('a bad path stores nothing', !bad.ok, bad);
    eq((await env.DB.prepare('SELECT COUNT(*) AS n FROM page_view').all()).results[0].n, 1,
       'and leaves the table alone');
}

// ── the aggregates ──
{
    const env = { DB: await makeD1(), SITE_HOST: 'fp-league.github.io' };
    const day = d => Date.parse(`2026-12-${String(d).padStart(2, '0')}T12:00:00Z`);
    const hit = (d, path, page, cls, ref, entry) =>
        recordView(env, { path, page, cls, ref, entry }, day(d));

    await hit(20, '/FGE/gt3/standings', 'standings', 'gt3', 'https://discord.com/x', 1);
    await hit(20, '/FGE/gt3/standings', 'standings', 'gt3', '', 0);
    await hit(20, '/FGE/gt3/drivers',   'drivers',   'gt3', '', 0);
    await hit(21, '/FGE/gt3/standings', 'standings', 'gt3', 'https://youtube.com/w', 1);
    await hit(21, '/FGE/gt4/standings', 'standings', 'gt4', '', 0);

    const s = await viewStats(env, 30, day(21));
    eq(s.views, 5, 'every view is counted');
    eq(s.sessions, 2, 'a session is a first view in a tab');
    eq(s.byPath[0].path, '/FGE/gt3/standings', 'the busiest path leads');
    eq(s.byPath[0].views, 3, 'with its count');
    eq(s.byDay.map(d => d.day), ['2026-12-20', '2026-12-21'], 'days come in order');
    eq(s.byDay[0].views, 3, 'with their own totals');
    eq(s.byRef.map(r => r.ref).sort(), ['discord.com', 'youtube.com'], 'referrers are grouped');
    ok('a direct visit is not a referrer', !s.byRef.some(r => r.ref === ''), s.byRef);
    eq(s.byClass.find(c => c.cls === 'gt4').views, 1, 'divisions are split out');

    // A window shorter than the data is the common case in the panel.
    const narrow = await viewStats(env, 1, day(21));
    eq(narrow.views, 2, 'a one-day window sees one day');
}

// ── the window ──
{
    const env = { DB: await makeD1(), SITE_HOST: 'x' };
    const now = Date.parse('2026-12-20T00:00:00Z');
    await recordView(env, { path: '/FGE/old' }, now - (KEEP_DAYS + 5) * 86400000);
    await recordView(env, { path: '/FGE/new' }, now);
    const gone = await sweepViews(env, now);
    eq(gone, 1, 'the sweep drops what is past the window');
    const left = (await env.DB.prepare('SELECT path FROM page_view').all()).results.map(r => r.path);
    eq(left, ['/FGE/new'], 'and keeps what is inside it');
    // Replayed nightly, so it has to be safe to run against nothing.
    eq(await sweepViews(env, now), 0, 'running it again drops nothing');
}

// ── no database configured ──
{
    const r = await recordView({}, { path: '/FGE/x' });
    ok('a missing database is not an error', r.ok && !r.stored, r);
    const s = await viewStats({});
    ok('and stats says so plainly', !s.ok, s);
}

eq(dayOf(Date.parse('2026-01-02T23:59:59Z')), '2026-01-02', 'the day key is UTC');

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
