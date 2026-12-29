/**
 * The site has addresses now.
 *
 * Before this, navigate() swapped the visible section and never touched the
 * URL: nothing could be linked, the back button left the site, a refresh
 * lost your place, and a crawler saw one page. The risk in fixing that is
 * not the happy path — it is the quiet failures. A slug that resolves to
 * nobody, a page name that does not exist, a focus that the renderer used
 * to clear behind the router's back.
 *
 * jsdom does table-free DOM and real history, which is enough for all of
 * it. What it cannot do is the GitHub Pages 404 bounce, so that is checked
 * by hand in a browser; the ?p= handover it ends in is checked here.
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import * as h2hlib from '../lib/headtohead.js';
import * as perms from '../lib/permutations.js';
import { seasonSummary, seasonFinale, records, careerTotals } from '../lib/season.js';

const at = f => new URL('../' + f, import.meta.url);
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x !== undefined ? '  →  ' + JSON.stringify(x) : '')); } };

const TEAMS = [{ id: 't0', name: 'Apex Racing', color: '#E8192C' },
               { id: 't1', name: 'Vortex', color: '#7FB2FF' }];
const DRIVERS = ['Ben Westley', 'Harry Platt', 'Arda K']
    .map((n, i) => ({ id: 'd' + i, name: n, number: String(i + 1), team: TEAMS[i % 2].name }));
const RACES = [1, 2, 3].map(r => ({
    round: r, name: 'Round ' + r, track: 'Circuit ' + r, date: '2026-0' + r + '-01',
    results: DRIVERS.map((d, i) => ({ driver: d.name, driverId: d.id, pos: ((i + r) % 3) + 1 })),
}));
const cls = () => ({ drivers: DRIVERS, teams: TEAMS, races: RACES,
                     points: { table: [25, 18, 15], fastestLap: 1, dotd: 0 },
                     seasonName: 'S2', news: [], fantasy: {}, stewards: [] });
const RECORD = { gt3: cls(), gt4: cls(), truck: cls() };

const html = readFileSync(at('index.html'), 'utf8').replace(
    '<script src="app.js" defer></script>',
    '<script>' + readFileSync(at('app.js'), 'utf8').split('<' + '/script>').join('<\\/script>') + '</script>');

async function open(path) {
    const dom = new JSDOM(html, {
        url: 'https://fp-league.github.io' + path,
        runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(w) {
            w.h2h = h2hlib; w.perms = perms;
            w.seasonSummary = seasonSummary; w.seasonFinale = seasonFinale;
            w.seasonRecords = records; w.careerTotals = careerTotals;
            w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {} });
            w.scrollTo = () => {};
            w.fetch = async (u) => /api\/archive/.test(String(u))
                ? { ok: true, json: async () => ({ ok: true, seasons: [] }) }
                : { ok: true, json: async () => ({ record: RECORD }) };
        },
    });
    const w = dom.window;
    await new Promise(r => w.addEventListener('load', r));
    for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r));
    return w;
}
const settle = async w => { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); return w; };
const look = w => w.eval('({path:location.pathname,page:currentPage,cls:currentClass,' +
                         'drv:driverFocusId,team:teamFocusId,race:raceFocusIdx,title:document.title})');

// ── the pure parts ──
{
    const w = await open('/FGE/');
    const slug = s => w.eval(`slugify(${JSON.stringify(s)})`);
    ok('slugify lowercases and hyphenates', slug('Harry Platt') === 'harry-platt', slug('Harry Platt'));
    ok('slugify strips punctuation', slug("O'Neill #7!") === 'o-neill-7', slug("O'Neill #7!"));
    ok('slugify folds accents', slug('Kimi Räikkönen') === 'kimi-raikkonen', slug('Kimi Räikkönen'));
    ok('slugify survives nothing', slug('') === '' && slug(null) === '', [slug(''), slug(null)]);

    const parse = p => JSON.parse(w.eval(`JSON.stringify(parsePath(${JSON.stringify(p)}))`));
    ok('the root is home', parse('/FGE/').page === 'home');
    ok('a class and page', JSON.stringify(parse('/FGE/gt4/standings')) === JSON.stringify({ page: 'standings', cls: 'gt4', thing: null }), parse('/FGE/gt4/standings'));
    ok('a driver slug is carried', parse('/FGE/gt3/drivers/harry-platt').thing === 'harry-platt');
    // A round turns the results list into the race page; the bare path does not.
    ok('results with a round is the race page', parse('/FGE/gt3/results/2').page === 'race');
    ok('results without one is the list', parse('/FGE/gt3/results').page === 'results');
    ok('an unknown page falls back to home', parse('/FGE/gt3/nonsense').page === 'home');
    ok('a class on its own is home', parse('/FGE/gt4').page === 'home' && parse('/FGE/gt4').cls === 'gt4');
    ok('rubbish does not throw', parse('/FGE/%%%/x').page === 'home');
    w.close();
}

// ── arriving at a deep link ──
for (const [path, want] of [
    ['/FGE/gt3/standings',           { page: 'standings', cls: 'GT3' }],
    ['/FGE/gt4/drivers/harry-platt', { page: 'drivers', cls: 'GT4', drv: 'd1' }],
    ['/FGE/gt3/teams/apex-racing',   { page: 'teams', cls: 'GT3', team: 't0' }],
    ['/FGE/gt3/results/2',           { page: 'race', cls: 'GT3', race: 1 }],
    ['/FGE/truck/calendar',          { page: 'calendar', cls: 'TRUCK' }],
]) {
    const w = await open(path);
    const s = await look(w);
    const good = s.page === want.page && s.cls === want.cls && s.path === path
        && (want.drv === undefined || s.drv === want.drv)
        && (want.team === undefined || s.team === want.team)
        && (want.race === undefined || s.race === want.race);
    ok('arriving at ' + path, good, s);
    w.close();
}

// ── the handover from 404.html ──
{
    const w = await open('/FGE/?p=gt3%2Fdrivers%2Fharry-platt');
    const s = await look(w);
    ok('?p= is put back in the address bar', s.path === '/FGE/gt3/drivers/harry-platt', s.path);
    ok('and the page it names is the one shown', s.page === 'drivers' && s.drv === 'd1', s);
    w.close();
}

// ── a focus that does not exist ──
{
    const w = await open('/FGE/gt3/drivers/nobody-at-all');
    const s = await look(w);
    ok('an unknown driver shows the list, not an error', s.page === 'drivers' && !s.drv, s);
    // The address is corrected rather than left pointing at nobody.
    ok('and the address is tidied to the list', s.path === '/FGE/gt3/drivers', s.path);
    w.close();
}

// ── moving around ──
{
    const w = await open('/FGE/');
    w.eval("navigate('standings')"); await settle(w);
    ok('navigating writes the URL', (await look(w)).path === '/FGE/gt3/standings', (await look(w)).path);

    w.eval("navigate('drivers', {driverFocusId:'d1'})"); await settle(w);
    ok('a profile gets its own URL', (await look(w)).path === '/FGE/gt3/drivers/harry-platt', (await look(w)).path);

    // The renderer used to clear the focus as it drew, which made the URL
    // and the screen disagree one frame later.
    ok('the profile is still the focus after rendering', (await look(w)).drv === 'd1');

    w.eval("navigate('drivers')"); await settle(w);
    const back = await look(w);
    ok('going to the list clears the profile', !back.drv && back.path === '/FGE/gt3/drivers', back);

    w.eval("switchClass('GT4')"); await settle(w);
    ok('the division is in the URL', (await look(w)).path === '/FGE/gt4/drivers', (await look(w)).path);
    w.close();
}

// ── back and forward ──
{
    const w = await open('/FGE/');
    w.eval("navigate('standings')"); await settle(w);
    w.eval("navigate('calendar')"); await settle(w);
    const popped = () => new Promise(r => w.addEventListener('popstate', r, { once: true }));
    let p1 = popped(); w.history.back(); await p1; await settle(w);
    const b = await look(w);
    ok('back returns to the previous page', b.page === 'standings' && b.path === '/FGE/gt3/standings', b);
    let p2 = popped(); w.history.forward(); await p2; await settle(w);
    ok('forward goes on again', (await look(w)).page === 'calendar', (await look(w)).page);
    w.close();
}

// ── what the tab and the search result say ──
{
    for (const [path, want] of [
        ['/FGE/',                        'FGE — Fortnite Global Endurance'],
        ['/FGE/gt3/standings',           'Standings — GT3 — FGE'],
        ['/FGE/gt4/drivers/harry-platt', 'Harry Platt — GT4 — FGE'],
        ['/FGE/gt3/results/2',           'Round 2 — GT3 — FGE'],
        ['/FGE/gt3/teams/apex-racing',   'Apex Racing — GT3 — FGE'],
    ]) {
        const w = await open(path);
        const s = await look(w);
        ok('title at ' + path, s.title === want, s.title);
        const desc = w.eval("document.head.querySelector('meta[name=\"description\"]').content");
        const named = path === '/FGE/' ? /Fortnite Global Endurance/ : /GT3|GT4|Harry|Apex|Round/;
        ok('description at ' + path + ' is its own', desc.length > 20 && named.test(desc), desc.slice(0, 50));
        w.close();
    }
}

// ── the nav is real links ──
{
    const w = await open('/FGE/gt4/standings');
    const hrefs = w.eval("[...document.querySelectorAll('a.nav-link[data-page]')].map(a => a.getAttribute('href'))");
    ok('every nav link has an href', hrefs.length > 5 && hrefs.every(h => h && h !== '#'), hrefs.slice(0, 3));
    ok('and they follow the division being viewed',
       hrefs.some(h => /gt4\/standings$/.test(h)) && !hrefs.some(h => /gt3\//.test(h)), hrefs.slice(0, 4));
    w.close();
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
