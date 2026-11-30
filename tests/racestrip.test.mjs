/**
 * Which round the home page calls the last one.
 *
 * A result was saved for Florida and the strip went on showing Paris.
 * The cause was that "last race" meant "last element of the calendar
 * array", so a round added or re-saved anywhere but the end of that array
 * was invisible to it — while the championship table, which sorts by
 * round, had it right all along.
 *
 * These drive the real page through jsdom rather than calling the sorter,
 * because the sorter was never the thing that was wrong: the wiring was.
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

// Resolved against this file, not the working directory: the suite runner
// does not promise to run from the repository root.
const at = f => new URL('../' + f, import.meta.url);

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };

const OPEN = [];
const PTS = { table: [20, 15, 12, 10, 8, 6, 4, 3, 2, 1], fastestLap: 1, dotd: 0 };
const drivers = [{ id: 'd1', name: 'Ben', team: 'Apex' }, { id: 'd2', name: 'TangyCard', team: 'Nord' }];
const res = () => [{ driver: 'Ben', driverId: 'd1', pos: 1 }, { driver: 'TangyCard', driverId: 'd2', pos: 2 }];
const past = '2026-11-01', later = '2026-11-20', future = '2099-01-01';

async function page(races) {
    const record = {
        gt3: { drivers: [], teams: [], races: [], points: PTS },
        gt4: { drivers, teams: [], races, points: PTS },
        truck: { drivers: [], teams: [], races: [], points: PTS },
    };
    // jsdom does not fetch <script src> unless resources are enabled, and
    // enabling them would make this test reach the network for app.js and
    // for every font and image on the page. Inlining the one script keeps
    // it hermetic, and it is still the real file running against the real
    // markup.
    const html = readFileSync(at('index.html'), 'utf8').replace(
        '<script src="app.js" defer></script>',
        '<script>' + readFileSync(at('app.js'), 'utf8').split('<' + '/script>').join('<\\/script>') + '</script>');
    const dom = new JSDOM(html, {
        url: 'https://fp-league.github.io/FGE/',
        runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(w) {
            w.fetch = async () => ({ ok: true, json: async () => ({ record }) });
            w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener(){}, removeListener(){},
                                                     addEventListener(){}, removeEventListener(){} }));
            // jsdom has no scrollTo and logs a stack for every navigate().
            w.scrollTo = () => {};
        },
    });
    const w = dom.window;
    OPEN.push(w);
    await new Promise(r => w.addEventListener('load', r));
    for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r));
    const el = () => w.document.getElementById('raceStrip');
    w.eval("switchClass('GT4')");
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    return { w, text: () => (el() ? el().textContent.replace(/\s+/g, ' ').trim() : ''),
             btn: () => { const b = el() && el().querySelector('.nb-btn');
                          return b ? { label: b.textContent.trim(), page: b.dataset.page } : null; } };
}

console.log('\nTHE LAST RACE');
{
    // Exactly the shape that was reported: a later round saved, but sitting
    // before the older one in the array.
    const p = await page([
        { round: 11, name: 'Florida 500', track: 'Daytona Loop', date: later, results: res() },
        { round: 10, name: '25 Mins of Paris', track: 'Paris Royale Circuit', date: past, results: res() },
    ]);
    ok('a later round saved out of array order is the one shown',
       /Florida/.test(p.text()) && !/Paris/.test(p.text()), p.text());
    ok('and it is labelled as the last race', /Last race/i.test(p.text()), p.text());
    ok('with a button to the result', p.btn() && p.btn().page === 'results', JSON.stringify(p.btn()));
}
{
    const p = await page([
        { round: 10, name: '25 Mins of Paris', track: 'Paris', date: past, results: res() },
        { round: 11, name: 'Florida 500', track: 'Daytona', date: later, results: res() },
    ]);
    ok('array order still works when it happens to agree',
       /Florida/.test(p.text()), p.text());
}
{
    // An unraced round later in the array must not win: it is scheduled,
    // not finished, and offering "see the result" for it leads nowhere.
    const p = await page([
        { round: 10, name: '25 Mins of Paris', track: 'Paris', date: past, results: res() },
        { round: 11, name: 'Florida 500', track: 'Daytona', date: past, results: [] },
    ]);
    ok('a round with no results is not the last race', /Paris/.test(p.text()), p.text());
}
{
    const p = await page([
        { round: 10, name: '25 Mins of Paris', track: 'Paris', date: past, results: res() },
        { round: 11, name: 'Florida 500', track: 'Daytona', date: future, results: [] },
    ]);
    ok('a scheduled round in the future is the NEXT race, not the last',
       /Florida/.test(p.text()) && /Next race/i.test(p.text()), p.text());
    ok('and its button goes to the calendar', p.btn() && p.btn().page === 'calendar',
       JSON.stringify(p.btn()));
}
{
    // No rounds blank: dates have to carry the ordering on their own.
    const p = await page([
        { name: 'Florida 500', track: 'Daytona', date: later, results: res() },
        { name: '25 Mins of Paris', track: 'Paris', date: past, results: res() },
    ]);
    ok('without round numbers it falls back to the date',
       /Florida/.test(p.text()), p.text());
}
{
    const p = await page([
        { round: 1, name: 'Opening Round', track: 'Somewhere', date: past, results: [] },
    ]);
    ok('a calendar with nothing run yet does not claim a result',
       p.btn() && p.btn().page === 'calendar', JSON.stringify(p.btn()));
}
{
    const p = await page([]);
    ok('an empty calendar says so', /Calendar to come|No rounds/i.test(p.text()), p.text());
}

for (const w of OPEN) { try { w.close(); } catch {} }
console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
