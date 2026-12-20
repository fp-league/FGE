/**
 * Loading a session in race control.
 *
 * Pressing LOAD SESSION sent the grid to the Worker, turned the flag to
 * FORMATION and said "23 drivers" — and the running order underneath
 * went on reading "No session loaded", so there was nothing to drag and
 * nothing to time with.
 *
 * The cause was a convention with one hole in it. Everything that
 * changes the order edits the local list and redraws it itself, and
 * rcPush deliberately does not redraw, so a reply landing mid-drag
 * cannot pull a row out from under the pointer. Loading a session is the
 * one case where the order arrives FROM the server, and it was the one
 * case that never redrew.
 *
 * So this drives the real panel rather than calling the renderer: the
 * renderer was never broken, the wiring was.
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };
const OPEN = [];
const at = f => new URL('../' + f, import.meta.url);

const DRIVERS = ['Cainep', 'Rivers', 'Xristos', 'Chongas', 'DGK']
  .map((n, i) => ({ id: 'd' + i, name: n, number: String(60 + i), team: 'Apex' }));
const RECORD = {
  gt3: { drivers: DRIVERS, teams: [{ name: 'Apex', color: '#E8192C' }],
         races: [{ round: 1, name: '30 Minutes of Shang', track: 'Shang', date: '2026-12-20', results: [] }],
         news: [], fantasy: {}, archive: {}, seasonName: 'Season 1' },
  gt4: { drivers: [], teams: [], races: [], news: [], fantasy: {}, archive: {}, seasonName: 'Season 1' },
  truck: { drivers: [], teams: [], races: [], news: [], fantasy: {}, archive: {}, seasonName: 'Season 1' },
};

/** The Worker's /api/live, behaving as the real one does: it echoes back. */
function liveWorker() {
  let state = { ok: true, status: 'idle', running: [] };
  return {
    state: () => state,
    reply: patch => {
      state = { ...state, ...patch, ok: true, now: Date.now() };
      return { ok: true, status: 200, json: async () => state, text: async () => JSON.stringify(state) };
    },
  };
}

async function panel() {
  const html = readFileSync(at('manage.html'), 'utf8');
  const worker = liveWorker();
  const dom = new JSDOM(html, {
    url: 'https://fp-league.github.io/FGE/manage.html',
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(win) {
      win.__toasts = [];
      win.fetch = async (url, opt = {}) => {
        const u = String(url);
        if (u.includes('/api/live')) {
          const patch = opt.body ? JSON.parse(opt.body) : {};
          return worker.reply(patch);
        }
        return { ok: true, status: 200, text: async () => '{}', json: async () => ({ ok: true }) };
      };
      win.alert = () => {}; win.confirm = () => true;
      win.__logged = [];
      win.console.error = (...a) => win.__logged.push(a.map(String).join(' '));
    },
  });
  const win = dom.window;
  OPEN.push(win);
  await new Promise(r => setTimeout(r, 300));
  const run = code => {
    const el = win.document.createElement('script');
    el.textContent = code; win.document.body.appendChild(el); el.remove();
  };
  run(`adminData = ${JSON.stringify(RECORD)};
       CLASSES.forEach(k => { if (!adminData[k]) adminData[k] = emptyClass(); });
       adminClass = 'GT3';
       toast = (m, k) => window.__toasts.push(String(m));
       rcPopulateRaces(); rcPopulateEntry(); rcRenderOrder();`);
  return { win, run, worker,
    orderText: () => (win.document.getElementById('rcOrder') || {}).textContent || '',
    rows: () => win.document.querySelectorAll('#rcOrder .rc-row').length,
    toasts: () => win.__toasts };
}

console.log('\nLOAD SESSION');
{
  const p = await panel();
  ok('the order starts empty, as it should before a session',
     /No session loaded/i.test(p.orderText()), p.orderText().slice(0, 60));
  ok('and the entry list has the drivers in it',
     p.win.document.querySelectorAll('#rcEntry input[data-entry]').length === DRIVERS.length,
     String(p.win.document.querySelectorAll('#rcEntry input[data-entry]').length));

  p.run('window.__load = rcLoadSession();');
  await p.win.__load;
  await new Promise(r => setTimeout(r, 50));

  ok('the running order is drawn once the session is loaded',
     !/No session loaded/i.test(p.orderText()), p.orderText().slice(0, 80));
  ok('with a row for every driver who was ticked',
     p.rows() === DRIVERS.length, `${p.rows()} rows for ${DRIVERS.length} drivers`);
  ok('and they are the right drivers', DRIVERS.every(dr => p.orderText().includes(dr.name)),
     p.orderText().slice(0, 140));
  ok('the flag moves to formation',
     p.worker.state().status === 'formation', String(p.worker.state().status));
  ok('the grid actually reached the Worker',
     (p.worker.state().running || []).length === DRIVERS.length,
     String((p.worker.state().running || []).length));
  ok('and it says so', /loaded/i.test(p.toasts().join(' ')), p.toasts().join(' | '));
  ok('with nothing logged as an error', p.win.__logged.length === 0, p.win.__logged.join(' | '));
}

console.log('\nONLY THE TICKED DRIVERS');
{
  const p = await panel();
  p.run(`document.querySelectorAll('#rcEntry input[data-entry]').forEach((c,i) => { c.checked = i < 2; });
         window.__load = rcLoadSession();`);
  await p.win.__load;
  await new Promise(r => setTimeout(r, 50));
  ok('two ticked means two rows', p.rows() === 2, String(p.rows()));
  ok('and the ones left out stay off the timing screen',
     !p.orderText().includes('Xristos'), p.orderText().slice(0, 120));
}

console.log('\nWHEN THE WORKER SAYS NO');
{
  const p = await panel();
  p.win.fetch = async () => ({ ok: false, status: 500,
    json: async () => ({ ok: false, error: 'worker down' }), text: async () => 'err' });
  p.run('window.__load = rcLoadSession();');
  await p.win.__load;
  await new Promise(r => setTimeout(r, 50));
  ok('a failed load does not claim the session is loaded',
     !/loaded —/i.test(p.toasts().join(' ')), p.toasts().join(' | '));
  ok('it says what went wrong instead', /worker down|failed/i.test(p.toasts().join(' ')),
     p.toasts().join(' | '));
  ok('and the order is left alone rather than half drawn',
     /No session loaded/i.test(p.orderText()), p.orderText().slice(0, 60));
}

console.log('\nNOTHING TICKED');
{
  const p = await panel();
  p.run(`document.querySelectorAll('#rcEntry input[data-entry]').forEach(c => { c.checked = false; });
         window.__load = rcLoadSession();`);
  await p.win.__load;
  ok('an empty grid is refused with a reason',
     /tick at least one/i.test(p.toasts().join(' ')), p.toasts().join(' | '));
}

for (const w of OPEN) { try { w.close(); } catch {} }
console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
