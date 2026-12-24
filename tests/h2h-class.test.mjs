/**
 * Head to head must follow the division switch.
 *
 * The archived seasons behind the comparison are fetched per class and
 * cached. Switching GT3 → GT4 changes the live season and the roster, but
 * a cache that is not cleared keeps GT3's back catalogue underneath —
 * so the GT4 picker lists GT3 drivers and the record compares two people
 * over races in a different division.
 *
 * The engine in lib/headtohead.js cannot catch this: it is handed rows and
 * has no idea which class they came from. The fault is at the join, which
 * is why this drives the real page rather than the engine.
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import * as h2hlib from '../lib/headtohead.js';
import * as perms from '../lib/permutations.js';
import { seasonSummary, seasonFinale, records, careerTotals } from '../lib/season.js';

const at = f => new URL('../' + f, import.meta.url);

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };

const PTS = { table: [25, 18, 15, 12], fastestLap: 1, dotd: 0 };
const roster = p => ['A', 'B', 'C', 'D'].map((n, i) => ({ id: p + i, name: p + '-' + n, team: 'T' + (i % 2) }));
const GT3 = roster('gt3'), GT4 = roster('gt4');
const races = (ds, n) => Array.from({ length: n }, (_, k) => ({
    round: k + 1, name: 'R' + (k + 1), date: '2026-0' + (k + 1) + '-01',
    results: ds.map((d, i) => ({ driver: d.name, driverId: d.id, pos: ((i + k) % ds.length) + 1 }))
               .sort((a, b) => a.pos - b.pos),
}));
const rec = (ds, n, name) => ({ drivers: ds, teams: [], races: races(ds, n), points: PTS,
                                seasonName: name, news: [], fantasy: {}, stewards: [] });

const asked = [];

async function openPage() {
    const record = { gt3: rec(GT3, 3, 'S2'), gt4: rec(GT4, 3, 'S2'), truck: rec([], 0, 'S2') };
    const html = readFileSync(at('index.html'), 'utf8').replace(
        '<script src="app.js" defer></script>',
        '<script>' + readFileSync(at('app.js'), 'utf8').split('<' + '/script>').join('<\\/script>') + '</script>');
    const dom = new JSDOM(html, {
        url: 'https://fp-league.github.io/FGE/',
        runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(w) {
            // index.html hands these to the page from a <script type="module">,
            // which jsdom does not run. The page is what is under test, not
            // the module bridge, so they go on before anything renders.
            w.h2h = h2hlib;
            w.perms = perms;
            w.seasonSummary = seasonSummary;
            w.seasonFinale = seasonFinale;
            w.seasonRecords = records;
            w.careerTotals = careerTotals;
            // The Christmas snow wants a 2D canvas context jsdom has not
            // got. A stub that swallows every call keeps the page's own
            // init from throwing on its way to the part being tested.
            w.HTMLCanvasElement.prototype.getContext = () =>
                new Proxy({}, { get: () => () => {} });
            w.fetch = async (url) => {
                const u = String(url);
                if (/api\/archive/.test(u)) {
                    const id = (u.match(/[?&]id=([^&]+)/) || [])[1];
                    asked.push(id ? 'id:' + id : 'list');
                    if (id) return { ok: true, json: async () =>
                        rec(id.startsWith('gt3') ? GT3 : GT4, 4, 'S1') };
                    return { ok: true, json: async () => ({ ok: true, seasons: [
                        { id: 'gt3-s1', class: 'gt3', name: 'S1', ended_at: 1, rounds: 4, summary: { rounds: 4, drivers: [] } },
                        { id: 'gt4-s1', class: 'gt4', name: 'S1', ended_at: 1, rounds: 4, summary: { rounds: 4, drivers: [] } },
                    ] }) };
                }
                return { ok: true, json: async () => ({ record }) };
            };
            w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {},
                                                     addEventListener() {}, removeEventListener() {} }));
            w.scrollTo = () => {};
        },
    });
    const w = dom.window;
    await new Promise(r => w.addEventListener('load', r));
    for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r));
    return w;
}

const settle = async w => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); return w; };
const picker = w => [...w.document.querySelectorAll('[aria-label="First driver"] option')].map(o => o.textContent);

const w = await openPage();
w.eval("navigate('drivers'); toggleCompare();");
await settle(w);

const gt3list = picker(w);
ok('the GT3 picker lists GT3 drivers', gt3list.length === 4, gt3list.join(','));
ok('and nobody from GT4', !gt3list.some(n => n.startsWith('gt4-')), gt3list.join(','));
ok('the GT3 archive was fetched', asked.includes('id:gt3-s1'), asked.join(' '));

w.eval("switchClass('GT4')");
await settle(w);
w.eval("if (!compareOpen) toggleCompare();");
await settle(w);

const gt4list = picker(w);
ok('the GT4 picker lists GT4 drivers', gt4list.length === 4, gt4list.join(','));
ok('and nobody from GT3', !gt4list.some(n => n.startsWith('gt3-')), gt4list.join(','));
ok('the GT4 archive was fetched after the switch', asked.includes('id:gt4-s1'), asked.join(' '));

// The comparison itself must be over GT4 races only. Four drivers over
// three live rounds plus four archived is seven shared races; GT3's
// seasons leaking in would push it higher.
const shared = w.eval(`(function(){
  const rows = h2hRows();
  const r = window.h2h.rosterOf(rows);
  return window.h2h.headToHead(rows, r[0].key, r[1].key).shared;
})()`);
ok('the record covers GT4 races only', shared === 7, 'shared = ' + shared);

w.close();
console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
