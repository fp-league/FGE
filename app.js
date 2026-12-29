/* ===== FGE — FORTNITE GLOBAL ENDURANCE — app.js ===== */
'use strict';

// ── CONFIG ──────────────────────────────────────────────
// Defined in the head of index.html, not here, because the head starts the
// league-record fetch before this file has finished downloading and needs
// the values to do it. One copy, so the two cannot drift apart.
//
// There is deliberately no fallback: if the head block is missing, this
// throws on load and the page fails loudly, rather than quietly falling
// back to a second copy of the id that nobody remembers to keep in step.
const BIN_ID      = window.FGE.BIN_ID;
// Read-only key. The public site never writes, so the master (read/write)
// key must never appear in the repo.
const ACCESS_KEY  = window.FGE.ACCESS_KEY;
const BIN_URL     = window.FGE.BIN_URL;
// Worker that holds the state a static site can't: race control / live timing.
const API_BASE    = window.FGE.API_BASE;

// ── DIVISIONS ────────────────────────────────────────────
// Every division the league runs, in the order they appear in the
// switcher. These were spelled out as CLASSES in eight places, so
// adding Truck meant finding all eight; now it is this line.
const CLASSES = ['gt3', 'gt4', 'truck'];
const CLASS_LABEL = { gt3: 'GT3', gt4: 'GT4', truck: 'TRUCK' };
const classKey = cls => String(cls || '').toLowerCase();
const dataFor = cls => (rawData && rawData[classKey(cls)]) || null;

/**
 * The car in the hero, per division.
 *
 * GT3 and GT4 share the Porsche. Truck has its own art, supplied at
 * 498x245 — far smaller than the Porsche's 1440, so it carries no srcset:
 * offering widths the file does not have would just make the browser pick
 * a size it then has to upscale anyway. Swap in a larger render and this
 * is the only place that needs to know.
 */
const GT_CAR = {
    src: 'porsche.webp',
    srcset: 'porsche-480.webp 480w, porsche-720.webp 720w, ' +
            'porsche-1080.webp 1080w, porsche.webp 1440w',
    sizes: '(max-width: 820px) 118vw, 62vw',
    width: 1440, height: 810,
};
const CLASS_CAR = {
    gt3: GT_CAR,
    gt4: GT_CAR,
    truck: { src: 'truck-car.webp', srcset: '', sizes: '',
             width: 470, height: 293 },
};

/** Point the hero image at the current division's art. */
function applyClassCar(cls) {
    const img = document.getElementById('heroCar');
    const car = CLASS_CAR[classKey(cls)] || GT_CAR;
    if (!img || img.getAttribute('src') === car.src) return;
    // srcset first: leaving a stale one set would override the new src.
    if (car.srcset) { img.srcset = car.srcset; img.sizes = car.sizes; }
    else { img.removeAttribute('srcset'); img.removeAttribute('sizes'); }
    img.src = car.src;
    // Keep the intrinsic size honest so the box does not jump as it loads.
    img.width = car.width;
    img.height = car.height;
}

// ── STATE ────────────────────────────────────────────────
let rawData       = null;           // full JSONBin record { gt3:{…}, gt4:{…}, truck:{…} }
let currentClass  = (() => {
    // Reading storage throws outright in some privacy modes. This runs at the
    // very top of the file, so an exception here would stop app.js loading at
    // all and leave the site on a blank page.
    try { return localStorage.getItem('fge_class') || 'GT3'; } catch (e) { return 'GT3'; }
})();
let currentPage   = 'home';
let standingsTab  = 'drivers';
let driverFocusId = null;
let teamFocusId   = null;
let raceFocusIdx  = null;

// User identity (DOTD / Fantasy / Predictions)
let userId   = (() => { try { return localStorage.getItem('fge_userId'); }   catch (e) { return null; } })();
let userName = (() => { try { return localStorage.getItem('fge_userName'); } catch (e) { return null; } })();

// Driver of the Day — the real tally, fetched from the Worker. Votes used to
// live in localStorage, which meant every visitor saw only their own vote and
// the bar always read 100%.
let dotdData   = null;     // { races: {round: {driver: n}}, myVotes: {round: driver} }
let dotdLoaded = false;
let dotdBusy   = false;

// Live timing, pushed from race control in the admin panel
let liveState     = { status: 'idle', running: [] };
let liveSkew      = 0;      // server clock minus ours, so clocks agree
let livePollTimer = null;
let liveSig       = null;   // so the tower only repaints when it changes

// ── HELPERS: DATA ───────────────────────────────────────
function cls() { return rawData?.[currentClass.toLowerCase()] || emptyClass(); }

function closeNav() {
    document.getElementById('navOverlay')?.classList.remove('open');
    document.getElementById('navToggle')?.classList.remove('open');
}

const blankByClass = () =>
    Object.fromEntries(CLASSES.map(k => [CLASS_LABEL[k], 0]));

function emptyClass() {
    return { drivers:[], teams:[], races:[], news:[], fantasy:{}, archive:{}, seasonName:'Season 1' };
}

// Driver/team names and image URLs are admin-entered and get interpolated
// into HTML attributes, so they must be escaped.
function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
        .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Team colours are admin-entered free text and get written into style
// attributes and parsed with parseInt. Anything that isn't a clean 6-digit
// hex is rejected, so a stray value can't break out of the attribute or
// turn into NaN,NaN,NaN inside rgba().
function safeHex(v, fallback) {
    const s = String(v == null ? '' : v).trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
        return ('#' + s[1]+s[1] + s[2]+s[2] + s[3]+s[3]).toUpperCase();
    }
    return fallback;
}

// ── DRIVER IDENTITY ──────────────────────────────────────
// Results used to reference drivers by name alone, so renaming a driver
// orphaned every result they had scored and two drivers sharing a name
// silently merged. Drivers now carry a stable id; everything resolves by
// id first and falls back to the name so existing data keeps working.

function driverKey(drv) {
    if (!drv) return '';
    return drv.id || drv.name || '';
}

/** The driver record a result entry refers to. */
function resolveDriver(res, driversArr) {
    if (!res) return null;
    const list = driversArr || cls().drivers || [];
    if (typeof res === 'object' && res.driverId) {
        const byId = list.find(x => x.id === res.driverId);
        if (byId) return byId;
    }
    const name = (typeof res === 'string') ? res : res.driver;
    if (!name) return null;
    // Unknown driver (deleted, or a typo in old data): keep showing the name
    return list.find(x => x.name === name) || { name };
}

const resultKey  = (res, arr) => driverKey(resolveDriver(res, arr));
const resultName = (res, arr) => {
    const d = resolveDriver(res, arr);
    if (d && d.name) return d.name;
    return (typeof res === 'string') ? res : ((res && res.driver) || '');
};

/** Match a stored fastestLap/dotdWinner (a name, or an id) to a driver key. */
function nameOrIdKey(v, driversArr) {
    if (!v) return '';
    const list = driversArr || cls().drivers || [];
    const hit = list.find(x => x.id === v) || list.find(x => x.name === v);
    return hit ? driverKey(hit) : String(v);
}

function colourFor(name, teamsArr) {
    if (!name) return autoColor('');
    const arr = teamsArr || cls().teams || [];
    let t = arr.find(x => x.name === name);
    if (!t) t = arr.find(x => (x.name||'').toLowerCase() === name.toLowerCase());
    if (!t) t = arr.find(x => (x.name||'').toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes((x.name||'').toLowerCase()));
    return safeHex(t && t.color, autoColor(name));
}

function autoColor(name) {
    const p = ['#E10600','#0067FF','#00D2BE','#FF8000','#DC0000','#005AFF','#900000','#2B4562','#006F62','#B6BABD','#FF1E00','#0090FF','#00A3E0'];
    let h = 0;
    for (let i = 0; i < (name||'').length; i++) h = (h * 31 + name.charCodeAt(i)) % p.length;
    return p[h];
}

/**
 * Black or white, whichever can actually be read on `hex`.
 *
 * Team colours are whatever an admin typed, so anything from navy to
 * daffodil yellow turns up, and a fixed white letter disappears on the
 * light ones -- which is how Nord's yellow crest ended up with an
 * invisible N.
 *
 * This measures both candidates against the colour and returns the better,
 * rather than guessing a luminance cutoff: a cutoff picked by eye put five
 * of the palette's own colours below 4.5:1. Measured, the worst case over
 * the whole sRGB cube is 4.33:1 on a mid orange-red, so anything set in
 * this ink is sized as large text (>=18.66px at weight 700, where the bar
 * is 3:1) and smaller marks carry no letter at all.
 */
function inkOn(hex) {
    const c = safeHex(hex, '#888888');
    const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const lum = h => 0.2126 * lin(parseInt(h.slice(1, 3), 16))
                   + 0.7152 * lin(parseInt(h.slice(3, 5), 16))
                   + 0.0722 * lin(parseInt(h.slice(5, 7), 16));
    const against = lum(c);
    const ratio = l => { const hi = Math.max(l, against), lo = Math.min(l, against);
                         return (hi + 0.05) / (lo + 0.05); };
    return ratio(lum('#FFFFFF')) >= ratio(lum('#121214')) ? '#FFFFFF' : '#121214';
}

function hex2rgb(hex) {
    const r = parseInt(hex.slice(1,3),16), g = parseInt(hex.slice(3,5),16), b = parseInt(hex.slice(5,7),16);
    return `${r},${g},${b}`;
}

// Races are timed, not lap-counted. `laps` is read as a fallback so any
// race entered before the switch still shows its length.
function raceLength(r) {
    const m = (r && (r.minutes ?? r.laps)) || 0;
    if (!m) return '';
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60), rem = m % 60;
    return rem ? `${h}h ${rem}m` : `${h}h`;
}

const hasTime = s => Boolean(s) && !/^\d{4}-\d{2}-\d{2}$/.test(String(s).trim());

function fmtDate(str) {
    if (!str) return '';
    const d = raceStart(str);
    if (!d) return '';
    const date = d.toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' });
    // A stored time is a real moment, so show it in each viewer's own zone.
    if (!hasTime(str)) return date;
    return `${date}, ${d.toLocaleTimeString('en-GB', { hour:'2-digit', minute:'2-digit' })}`;
}

function ago(str) {
    if (!str) return '';
    const diff = Date.now() - new Date(str).getTime();
    const m = Math.floor(diff/60000), h = Math.floor(m/60), d = Math.floor(h/24);
    if (d > 0) return `${d}d ago`;
    if (h > 0) return `${h}h ago`;
    if (m > 0) return `${m}m ago`;
    return 'just now';
}

function ordinal(n) {
    const s = ['th','st','nd','rd'], v = n%100;
    return n + (s[(v-20)%10] || s[v] || s[0]);
}

function driverName(d) { return d ? (d.name || d.username || 'Unknown') : 'TBC'; }

// Scoring is editable per class from the admin Season tab. These are only
// the fallbacks used before anything has been saved.
const DEFAULT_POINTS = {
    table: [20, 15, 12, 10, 8, 6, 4, 3, 2, 1],
    fastestLap: 1,
    dotd: 0,            // DOTD is an award, not points
};

function pointsCfg(data) {
    const p = ((data || cls()).points) || {};
    const table = Array.isArray(p.table) && p.table.length
        ? p.table.map(n => Number(n) || 0)
        : DEFAULT_POINTS.table;
    const num = (v, d) => (v === '' || v == null || isNaN(Number(v)) ? d : Number(v));
    return {
        table,
        fastestLap: num(p.fastestLap, DEFAULT_POINTS.fastestLap),
        dotd:       num(p.dotd,       DEFAULT_POINTS.dotd),
    };
}

function pointsTable() { return pointsCfg().table; }

function calcStandings(races, drivers, teams, cfg) {
    const pts = {};
    const tpts = {};
    const scoring = cfg || pointsCfg();
    races.forEach(r => {
        if (!r.results) return;
        r.results.forEach((res, i) => {
            // Results come in two shapes: a bare driver name (legacy) or
            // { driver, time }. The old guard required .driver, which a
            // string never has, so legacy results silently scored nothing.
            if (!res) return;
            const p = resultKey(res, drivers);
            if (!p) return;
            const pos = (typeof res === 'object' && res.pos != null) ? res.pos : (i + 1);
            if (String(pos).toUpperCase() === 'DNF') return;
            const earn = scoring.table[Number(pos) - 1] || 0;
            if (!pts[p]) pts[p] = 0;
            pts[p] += earn;
            // fastest lap bonus
            if (r.fastestLap && nameOrIdKey(r.fastestLap, drivers) === p) pts[p] += scoring.fastestLap;
        });
        // DOTD bonus
        if (r.dotdWinner && scoring.dotd) {
            const dk = nameOrIdKey(r.dotdWinner, drivers);
            if (dk) { if (!pts[dk]) pts[dk] = 0; pts[dk] += scoring.dotd; }
        }
    });
    // Team standings
    drivers.forEach(d => {
        const tc = d.team;
        if (!tc) return;
        if (!tpts[tc]) tpts[tc] = 0;
        tpts[tc] += pts[driverKey(d)] || 0;
    });
    return { pts, tpts };
}

function formGuide(driver, races, driversArr) {
    // Accepts a driver record or, for older call sites, a bare name.
    const target = (driver && typeof driver === 'object')
        ? driverKey(driver)
        : nameOrIdKey(driver, driversArr);
    const results = [];
    const racesCopy = [...races].reverse();
    racesCopy.forEach(r => {
        if (!r.results) return;
        const idx = r.results.findIndex(res => resultKey(res, driversArr) === target);
        if (idx === -1) return;
        const res = r.results[idx];
        const pos = typeof res === 'object' ? (res.pos != null ? res.pos : idx + 1) : idx + 1;
        results.push(pos);
        if (results.length >= 5) return;
    });
    return results.slice(0, 5);
}

function formHTML(guide) {
    return guide.map(pos => {
        const ps = String(pos).toUpperCase();
        let cls = 'fg-fin', label = ps;
        if (ps === 'DNF') { cls = 'fg-dnf'; label = 'X'; }
        else if (Number(pos) === 1) cls = 'fg-win';
        else if (Number(pos) <= 3) cls = 'fg-pod';
        return `<div class="fg-dot ${cls}" title="P${pos}">${label}</div>`;
    }).join('');
}

// A bare "YYYY-MM-DD" parses as UTC midnight, which shifts the race by the
// viewer's UTC offset — east of UTC the race reads as already gone hours
// before the day starts. Parse date-only strings as LOCAL midnight instead.
function isDateOnly(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '').trim()); }

function raceStart(dateStr) {
    if (!dateStr) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
    const dt = new Date(dateStr);
    return isNaN(dt.getTime()) ? null : dt;
}

// A date-only race counts as upcoming until the end of that day, so race day
// itself shows "RACE DAY" rather than jumping to the following round.
function raceEnd(dateStr) {
    const s = raceStart(dateStr);
    if (!s) return null;
    return isDateOnly(dateStr) ? new Date(s.getTime() + 86400000) : s;
}

function findNextRace(races) {
    const now = Date.now();
    return (races || [])
        .filter(r => { const e = raceEnd(r.date); return e && e.getTime() > now; })
        .sort((a, b) => raceStart(a.date) - raceStart(b.date))[0] || null;
}

/**
 * Most recent first.
 *
 * The file used to hold three different ideas of "most recent": the race
 * strip took the last element of the calendar array, the results page
 * reversed that array, and the championship table sorted by round number.
 * They agree only while every round is appended in order and every one of
 * them has been run — and the moment a result is saved for a round that
 * sits earlier in the array, the first two point at the wrong race while
 * the third is right.
 *
 * Round wins, because it is the league's own ordering, it is what the
 * championship already trusts, and it is the number people say out loud.
 * The date breaks ties for leagues that leave rounds blank, and the array
 * order breaks whatever is left, since sort is stable.
 */
function byRecency(a, b) {
    const ra = Number(a.round), rb = Number(b.round);
    const aNum = Number.isFinite(ra), bNum = Number.isFinite(rb);
    if (aNum && bNum && ra !== rb) return rb - ra;
    const da = raceStart(a.date), db = raceStart(b.date);
    if (da && db && da.getTime() !== db.getTime()) return db.getTime() - da.getTime();
    if (aNum !== bNum) return aNum ? -1 : 1;
    return 0;
}

/** The latest round that has actually been run, or null if none have. */
function findLastRace(races) {
    return (races || []).filter(r => (r.results || []).length)
                        .slice().sort(byRecency)[0] || null;
}

/** The latest round whose date has passed, run or not. */
function findLatestPast(races) {
    const now = Date.now();
    return (races || []).filter(r => { const e = raceEnd(r.date); return e && e.getTime() <= now; })
                        .slice().sort(byRecency)[0] || null;
}

function countdownHTML(targetDate) {
    if (!targetDate) return '';
    const start = raceStart(targetDate);
    if (!start) return '';
    const diff = start.getTime() - Date.now();
    if (diff <= 0) return '<span class="cb-raceday">RACE DAY</span>';
    const d = Math.floor(diff / 86400000);
    const h = Math.floor((diff % 86400000) / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    return `
      <span class="cb-unit"><span id="cd-d">${d}</span><label>DAYS</label></span>
      <span class="cb-sep">:</span>
      <span class="cb-unit"><span id="cd-h">${String(h).padStart(2,'0')}</span><label>HRS</label></span>
      <span class="cb-sep">:</span>
      <span class="cb-unit"><span id="cd-m">${String(m).padStart(2,'0')}</span><label>MIN</label></span>
      <span class="cb-sep">:</span>
      <span class="cb-unit"><span id="cd-s">${String(s).padStart(2,'0')}</span><label>SEC</label></span>`;
}

// ── CLASS SWITCHER ──────────────────────────────────────
// Keeps the browser/PWA chrome in step with the class background
function applyThemeColor(cls) {
    const meta = document.getElementById('themeColorMeta');
    if (meta) meta.setAttribute('content', cls === 'GT4' ? '#071C45' : '#450A07');
}

function switchClass(cls) {
    if (cls === currentClass) return;
    currentClass = cls;
    try { localStorage.setItem('fge_class', cls); } catch(e) {}
    // Drives --class-color and --page-bg: red for GT3, blue for GT4,
    // white for Truck. One mode class per division, all mutually exclusive.
    CLASSES.forEach(k => document.body.classList.toggle(
        `${k}-mode`, classKey(cls) === k));
    applyClassCar(cls);
    applyThemeColor(cls);
    syncFviNav();
    syncStewardsNav();
    syncRecordsNav();
    CLASSES.forEach(k => document.getElementById(`cs${CLASS_LABEL[k]}`)
        ?.classList.toggle('active', classKey(cls) === k));
    // Tallies are per class, so the cached one is wrong now.
    dotdData = null; dotdLoaded = false;
    // So are the archived seasons behind head to head. Leaving them would
    // compare two GT4 drivers over GT3's back catalogue.
    h2hFull = null; compareA = null; compareB = null;
    renderCurrentPage();
    syncUrl(false);
    syncNavHrefs();
    syncMeta();
    countView();
}

// ── END OF SEASON ───────────────────────────────────────
/**
 * The sequence that plays when a season is put to bed.
 *
 * The admin panel writes a recap into the class record when END SEASON is
 * pressed; this plays it. Deliberately not driven by "no rounds remain",
 * because that is true for weeks before anyone actually ends the season,
 * and a celebration that fires on a quiet Tuesday is not a celebration.
 *
 * Three rules it has to obey, in this order of importance:
 *   - It must never trap anyone. Escape closes it, the button closes it,
 *     and clicking the backdrop closes it.
 *   - It must never play twice for the same person.
 *   - It must never stop the site working if any of the data is missing.
 */
const FINALE_DAYS = 14;          // after this it is history, not news
let finaleTimers = [];

const finaleSeen = key => {
    try { return localStorage.getItem(key) === '1'; } catch (e) { return false; }
};
const markFinaleSeen = key => {
    try { localStorage.setItem(key, '1'); } catch (e) { /* private mode */ }
};

function closeFinale() {
    finaleTimers.forEach(clearTimeout);
    finaleTimers = [];
    const el = document.getElementById('finale');
    if (!el) return;
    el.remove();
    document.body.style.overflow = '';
    document.removeEventListener('keydown', finaleKeys);
}

function finaleKeys(e) {
    if (e.key === 'Escape') { closeFinale(); return; }
    // A dialog that can be tabbed out of leaves a keyboard user lost
    // behind it, so focus is kept inside while it is open.
    if (e.key !== 'Tab') return;
    const f = document.getElementById('finale');
    if (!f) return;
    const stops = f.querySelectorAll('button');
    if (!stops.length) return;
    const first = stops[0], last = stops[stops.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/** Play it, if there is one to play and this visitor has not seen it. */
function maybePlayFinale(cls, data) {
    const f = data && data.finale;
    if (!f || !f.champion) return;
    if (f.endedAt && Date.now() - f.endedAt > FINALE_DAYS * 864e5) return;

    const key = `fge_finale_${classKey(cls)}_${f.season}`;
    if (finaleSeen(key)) return;
    if (document.getElementById('finale')) return;

    const calm = window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const stat = (label, value, sub) => !value ? '' : `
        <div class="fin-stat">
          <span class="fin-stat-label">${esc(label)}</span>
          <span class="fin-stat-value">${esc(value)}</span>
          ${sub ? `<span class="fin-stat-sub">${esc(sub)}</span>` : ''}
        </div>`;

    const el = document.createElement('div');
    el.id = 'finale';
    el.className = 'fin' + (calm ? ' fin-calm' : '');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', `${f.season} complete`);
    el.innerHTML = `
      <div class="fin-sheet">
        <button class="fin-close" type="button" aria-label="Close">\u00d7</button>

        <div class="fin-stage fin-1">
          <p class="fin-eyebrow">${esc(CLASS_LABEL[classKey(cls)] || cls)} \u00b7 ${esc(f.season)}</p>
          <p class="fin-done">Season complete</p>
        </div>

        <div class="fin-stage fin-2">
          <p class="fin-label">Champion</p>
          <h2 class="fin-champ">${esc(f.champion.name)}</h2>
          <p class="fin-champ-sub">${esc(f.champion.team || '')}${
            f.champion.team ? ' \u00b7 ' : ''}${f.champion.points} points</p>
        </div>

        <div class="fin-stage fin-3">
          <div class="fin-stats">
            ${stat('Runner-up', f.runnerUp && f.runnerUp.name,
                   f.runnerUp ? `${f.gap} point${f.gap === 1 ? '' : 's'} behind` : '')}
            ${stat('Teams', f.teamChampion && f.teamChampion.team,
                   f.teamChampion ? `${f.teamChampion.points} points` : '')}
            ${stat('Most wins', f.mostWins && f.mostWins.name,
                   f.mostWins ? `${f.mostWins.wins} win${f.mostWins.wins === 1 ? '' : 's'}` : '')}
            ${stat('Biggest climber', f.climber && f.climber.name,
                   f.climber ? `P${f.climber.from} to P${f.climber.to}` : '')}
          </div>
          ${(f.winners || []).length ? `
            <div class="fin-rounds">
              <p class="fin-label">${f.rounds} round${f.rounds === 1 ? '' : 's'}</p>
              <ul class="fin-round-list">
                ${f.winners.map(w => `
                  <li><span class="fin-round-name">${esc(w.name)}</span>
                      <span class="fin-round-win">${esc(w.winner)}</span></li>`).join('')}
              </ul>
            </div>` : ''}
          <button class="btn btn-primary fin-dismiss" type="button">Into the next one</button>
        </div>
      </div>`;

    document.body.appendChild(el);
    // Marked only once it is actually on screen. Marking it earlier meant
    // that if building the markup threw, the visitor was recorded as
    // having seen a celebration they never got.
    markFinaleSeen(key);
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', finaleKeys);

    el.querySelector('.fin-close').addEventListener('click', closeFinale);
    el.querySelector('.fin-dismiss').addEventListener('click', closeFinale);
    // Clicking the backdrop, but not the sheet itself.
    el.addEventListener('click', e => { if (e.target === el) closeFinale(); });
    el.querySelector('.fin-close').focus();

    if (calm) {
        // Reduced motion: no reveal, no timers. Everything at once.
        el.classList.add('fin-all');
        return;
    }
    // Each stage is added rather than swapped, so the champion stays on
    // screen while the recap arrives underneath.
    finaleTimers.push(setTimeout(() => el.classList.add('fin-show-2'), 900));
    finaleTimers.push(setTimeout(() => el.classList.add('fin-show-3'), 2300));
}

// ── FETCH DATA ──────────────────────────────────────────
async function fetchData() {
    try {
        // The head started this request before this file had finished
        // downloading, so by the time init() gets here it is usually
        // already in hand. Falling back to a fresh request keeps the
        // function honest on its own, and covers a re-fetch later.
        const json = (window.FGE_BOOT && await window.FGE_BOOT)
            || await (await fetch(`${BIN_URL}/latest`,
                     { headers: { 'X-Access-Key': ACCESS_KEY } })).json();
        if (!json || !json.record) throw new Error('no record in the response');
        rawData = json.record;
    } catch(e) {
        console.error('FGE data fetch error', e);
        rawData = Object.fromEntries(CLASSES.map(k => [k, emptyClass()]));
    }
}

// ── NAVIGATION ──────────────────────────────────────────
// ── ROUTING ─────────────────────────────────────────────
//
// Until this, the whole site lived at one address. navigate() swapped the
// visible section and never touched the URL, so nothing could be linked,
// the back button left the site, a refresh lost your place, and a search
// engine had exactly one page to index.
//
// Routes are <class>/<page>[/<thing>], under whatever path the site is
// deployed at:
//
//   /FGE/                          home, in the division you last used
//   /FGE/gt3/standings
//   /FGE/gt3/drivers/harry-platt
//   /FGE/gt3/teams/apex-racing
//   /FGE/gt3/results/5             round 5
//
// Two things make that work on GitHub Pages, which has no such files:
// 404.html hands the path back to the app, and <base href> in the document
// keeps every relative asset resolving against the site root instead of
// against the route. Without the <base>, a visit to /FGE/gt3/standings
// would look for /FGE/gt3/styles.css.
//
// A driver is addressed by a slug of their name rather than their id,
// because the URL is meant to be read and shared. A race is addressed by
// its round number, not its index in the array, for the same reason and
// because an index moves when a round is inserted.

const ROUTE_PAGES = ['home', 'standings', 'results', 'calendar', 'teams', 'drivers',
                     'fantasy', 'live', 'race', 'cards', 'signup', 'records',
                     'stewards', 'dotd'];

const slugify = s => String(s == null ? '' : s)
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** Where the site is deployed, from <base href>. Always ends in a slash. */
function basePath() {
    try {
        const p = new URL(document.baseURI).pathname;
        return p.endsWith('/') ? p : p + '/';
    } catch (e) { return '/'; }
}

/** The path a given page and focus should live at. */
function routePath(page, opts) {
    const o = opts || {};
    const base = basePath();
    const cl = classKey(o.cls || currentClass);
    if (page === 'home') return base;
    // The race page is a result, so it reads as one.
    if (page === 'race' && o.round != null) return `${base}${cl}/results/${o.round}`;
    let tail = `${cl}/${page}`;
    if (page === 'drivers' && o.driver) tail += '/' + slugify(o.driver);
    if (page === 'teams'   && o.team)   tail += '/' + slugify(o.team);
    return base + tail;
}

/** A pathname back into {cls, page, thing}. Unknown pages fall to home. */
function parsePath(pathname) {
    let rest = String(pathname || '');
    try { rest = decodeURIComponent(rest); } catch (e) {}
    const base = basePath();
    if (rest.indexOf(base) === 0) rest = rest.slice(base.length);
    const parts = rest.split('/').filter(Boolean);
    if (!parts.length) return { page: 'home', cls: null, thing: null };

    let cls = null, i = 0;
    if (CLASSES.indexOf(parts[0].toLowerCase()) !== -1) { cls = parts[0].toLowerCase(); i = 1; }

    let page = (parts[i] || 'home').toLowerCase();
    let thing = parts[i + 1] || null;
    // /gt3/results/5 is the race page; /gt3/results on its own is the list.
    if (page === 'results' && thing) page = 'race';
    if (ROUTE_PAGES.indexOf(page) === -1) return { page: 'home', cls, thing: null };
    return { page, cls, thing };
}

/** Everything the current state would put in the address bar. */
function currentRoutePath() {
    const d = dataFor(currentClass) || {};
    const o = { cls: currentClass };
    if (currentPage === 'drivers' && driverFocusId) {
        const hit = (d.drivers || []).find(x => driverKey(x) === driverFocusId);
        if (hit) o.driver = hit.name;
    }
    if (currentPage === 'teams' && teamFocusId) {
        const hit = (d.teams || []).find(x => (x.id || x.name) === teamFocusId);
        if (hit) o.team = hit.name;
    }
    if (currentPage === 'race' && raceFocusIdx != null) {
        const r = (d.races || [])[raceFocusIdx];
        if (r && r.round != null) o.round = r.round;
    }
    return routePath(currentPage, o);
}

// Off until init has read the first URL, so nothing pushes a history entry
// while the page is still deciding where it is.
let routingReady = false;
// Set while a popstate is being applied: the browser has already moved the
// history, and pushing again from navigate() would fight it.
let suppressPush = false;

function syncUrl(replace) {
    if (!routingReady || suppressPush) return;
    try {
        const url = currentRoutePath();
        if (url === location.pathname) return;
        history[replace ? 'replaceState' : 'pushState']({ fge: 1 }, '', url);
    } catch (e) { /* a sandboxed or file:// page cannot push; the app still works */ }
}

/** Put the app where a parsed route says, without touching history. */
function applyRoute(r) {
    const was = suppressPush;
    suppressPush = true;
    try {
        if (r.cls && classKey(r.cls) !== classKey(currentClass)) {
            switchClass(r.cls.toUpperCase());
        }
        const extra = {};
        const d = dataFor(currentClass) || {};
        if (r.page === 'drivers') {
            const hit = (d.drivers || []).find(x => slugify(x.name) === r.thing);
            extra.driverFocusId = hit ? driverKey(hit) : null;
        }
        if (r.page === 'teams') {
            const hit = (d.teams || []).find(x => slugify(x.name) === r.thing);
            extra.teamFocusId = hit ? (hit.id || hit.name) : null;
        }
        if (r.page === 'race') {
            const idx = (d.races || []).findIndex(x => String(x.round) === String(r.thing));
            extra.raceFocusIdx = idx === -1 ? null : idx;
        }
        navigate(r.page, extra);
    } finally { suppressPush = was; }
}

/**
 * Copy this page's address.
 *
 * Every page has one now, which is the whole point of the routing work,
 * but a URL nobody can get at is a URL nobody shares. On a phone the
 * address bar is often hidden entirely, and asking someone to find it,
 * select it and copy it is asking them not to bother.
 */
function copyLink(btn) {
    const url = location.href;
    const done = (text) => {
        if (!btn) return;
        const had = btn.getAttribute('data-label') || btn.textContent;
        btn.setAttribute('data-label', had);
        btn.textContent = text;
        btn.classList.add('copied');
        clearTimeout(btn._t);
        btn._t = setTimeout(() => {
            btn.textContent = btn.getAttribute('data-label') || 'COPY LINK';
            btn.classList.remove('copied');
        }, 1600);
    };
    // The clipboard API needs a secure context and a permission that can
    // be refused, so there is a fallback and then an honest failure --
    // better than a button that silently does nothing.
    const legacy = () => {
        try {
            const ta = document.createElement('textarea');
            ta.value = url;
            ta.setAttribute('readonly', '');
            ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
            document.body.appendChild(ta);
            ta.select();
            const won = document.execCommand && document.execCommand('copy');
            document.body.removeChild(ta);
            done(won ? 'COPIED' : 'PRESS CTRL+C');
        } catch (e) { done('COPY FAILED'); }
    };
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(url).then(() => done('COPIED'), legacy);
        } else legacy();
    } catch (e) { legacy(); }
}

/** The button itself, so every page spells it the same way. */
const linkButton = () =>
    `<button type="button" class="btn btn-secondary copy-link" onclick="copyLink(this)">COPY LINK</button>`;

/**
 * Tell the Worker which page was opened.
 *
 * Nothing measured anything before this, so which pages are worth the
 * work, and whether anyone ever reaches signup, were both guesses.
 *
 * sendBeacon rather than fetch: it is queued by the browser and survives
 * the page being closed, it cannot block a render, and it carries no
 * cookies. The Worker answers 204 whatever happens, so a visitor never
 * sees a console error because a count failed.
 *
 * Nothing identifying is sent. No id, no cookie, no storage that
 * outlives the tab -- `entry` marks the first view in this tab, which
 * makes a session countable without making a person trackable.
 */
let hitSent = '';
function countView() {
    if (!API_BASE) return;
    const path = location.pathname;
    // Re-rendering the same page is not a second view. navigate() runs on
    // a class switch and on a poll, and without this the busiest pages
    // would look busiest because they redraw most.
    if (path === hitSent) return;
    hitSent = path;

    let entry = 0;
    try {
        if (!sessionStorage.getItem('fge_seen')) {
            sessionStorage.setItem('fge_seen', '1');
            entry = 1;
        }
    } catch (e) { /* private mode: it just never counts as an entry */ }

    try {
        const body = JSON.stringify({
            path, page: currentPage, cls: classKey(currentClass),
            ref: document.referrer || '', entry,
        });
        const url = `${API_BASE}/api/hit`;
        if (navigator.sendBeacon) {
            navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
        } else {
            fetch(url, { method: 'POST', body, keepalive: true,
                         headers: { 'Content-Type': 'application/json' } }).catch(() => {});
        }
    } catch (e) { /* never let counting break the page */ }
}

// Titles and descriptions, per page.
//
// Every page shared the one title from index.html, so thirteen different
// pages all appeared in a search result, a browser tab and a bookmark as
// "FGE - Fortnite Global Endurance". A title is the clickable line in a
// search result and the only thing visible in a tab strip, so it should
// say which page this is.
const PAGE_META = {
    home:      ['',           'Live standings, results, calendar and driver profiles for Fortnite Global Endurance.'],
    standings: ['standings',  'Championship standings for the {c} division of Fortnite Global Endurance.'],
    results:   ['results',    'Every round and full classification for the {c} division of Fortnite Global Endurance.'],
    calendar:  ['calendar',   'The {c} race calendar: every round, circuit and date.'],
    teams:     ['teams',      'Every team on the {c} grid, ranked by championship points.'],
    drivers:   ['drivers',    'Every driver on the {c} grid, with profiles, form and head to head.'],
    fantasy:   ['fantasy',    'Pick a team and score it against the real {c} results.'],
    live:      ['live timing', 'Live timing for the {c} session in progress.'],
    race:      ['results',    'Full classification for this {c} round.'],
    cards:     ['cards',      'The FGE card collection: packs, trades and the set list.'],
    signup:    ['sign up',    'Join the {c} grid at Fortnite Global Endurance.'],
    records:   ['records',    'Champions, all-time records and career totals for the {c} division.'],
    stewards:  ['stewards',   'Steward decisions and penalties for the {c} division.'],
    dotd:      ['driver of the day', 'Vote for the {c} driver of the day.'],
};

function syncMeta() {
    const d = dataFor(currentClass) || {};
    const cl = String(currentClass || '').toUpperCase();
    const spec = PAGE_META[currentPage] || PAGE_META.home;
    // The page words are stored lower case so they read as prose in a
    // sentence; a title is not a sentence.
    let what = spec[0] ? spec[0].charAt(0).toUpperCase() + spec[0].slice(1) : '';
    let desc = String(spec[1]).split('{c}').join(cl);

    // A profile is named after whoever it is about -- that name is what
    // somebody searches for, and what they want to see in a shared tab.
    if (currentPage === 'drivers' && driverFocusId) {
        const hit = (d.drivers || []).find(x => driverKey(x) === driverFocusId);
        if (hit) { what = hit.name; desc = `${hit.name}: results, form and career record in ${cl} at Fortnite Global Endurance.`; }
    }
    if (currentPage === 'teams' && teamFocusId) {
        const hit = (d.teams || []).find(x => (x.id || x.name) === teamFocusId);
        if (hit) { what = hit.name; desc = `${hit.name}: drivers, results and championship position in ${cl}.`; }
    }
    if (currentPage === 'race' && raceFocusIdx != null) {
        const r = (d.races || [])[raceFocusIdx];
        if (r) { what = `${r.name || r.track || 'Round ' + r.round}`;
                 desc = `Full ${cl} classification for ${what}.`; }
    }

    const title = !what ? 'FGE — Fortnite Global Endurance'
                : currentPage === 'home' ? 'FGE — Fortnite Global Endurance'
                : `${what} — ${cl} — FGE`;
    try {
        document.title = title;
        const set = (sel, val) => { const el = document.head.querySelector(sel); if (el) el.setAttribute('content', val); };
        set('meta[name="description"]', desc);
        set('meta[property="og:title"]', title);
        set('meta[name="twitter:title"]', title);
        set('meta[property="og:description"]', desc);
        set('meta[name="twitter:description"]', desc);
        set('meta[property="og:url"]', location.href);
    } catch (e) {}
}

/** Point the nav's real hrefs at the division currently being viewed. */
function syncNavHrefs() {
    const base = basePath();
    document.querySelectorAll('a.nav-link[data-page]').forEach(a => {
        const page = a.getAttribute('data-page');
        a.setAttribute('href', page === 'home' ? base : routePath(page, {}));
    });
}

/** Read the address bar and go there. Called once, from init(). */
function startRouting() {
    // 404.html cannot serve a path, so it redirects here with the path it
    // was asked for. Put it back before anyone sees the query string.
    let path = location.pathname;
    try {
        const asked = new URLSearchParams(location.search).get('p');
        if (asked) {
            path = basePath() + String(asked).replace(/^\/+/, '');
            history.replaceState({ fge: 1 }, '', path);
        }
    } catch (e) {}

    const r = parsePath(path);
    routingReady = true;
    applyRoute(r);
    syncUrl(true);
    syncNavHrefs();   // tidy the address bar for /gt3/drivers/nobody and the like

    window.addEventListener('popstate', () => {
        const back = parsePath(location.pathname);
        suppressPush = true;
        try { applyRoute(back); } finally { suppressPush = false; }
    });

    // Internal links carry a real href so they can be crawled, opened in a
    // new tab and copied. The click is still handled in the page.
    document.addEventListener('click', e => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey ||
            e.shiftKey || e.altKey) return;
        const a = e.target.closest && e.target.closest('a[data-page]');
        if (!a || a.target === '_blank') return;
        e.preventDefault();
        navigate(a.getAttribute('data-page'));
        closeNav();
    });
}

function navigate(page, extra) {
    currentPage = page;
    const x = extra || {};
    // Set it or clear it, every time: arriving at /gt3/drivers shows the
    // list, arriving at /gt3/drivers/harry-platt shows Harry. Leaving the
    // old focus in place would make the nav's DRIVERS link reopen whichever
    // profile you last looked at.
    if (page === 'drivers') driverFocusId = x.driverFocusId != null ? x.driverFocusId : null;
    if (page === 'teams')   teamFocusId   = x.teamFocusId   != null ? x.teamFocusId   : null;
    if (page === 'race')    raceFocusIdx  = x.raceFocusIdx  != null ? x.raceFocusIdx  : null;
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    const el = document.getElementById(`page-${page}`) || document.getElementById(page);
    if (el) el.classList.add('active');
    document.querySelectorAll('.nav-link').forEach(a => {
        a.classList.toggle('active', a.dataset.page === page);
    });
    // Leaving the standings arms the settle again, so coming back to them
    // plays it rather than showing a board that is already resolved.
    if (page !== 'standings') boardKey = '';
    // Close nav overlay
    closeNav();
    window.scrollTo(0,0);
    renderCurrentPage();
    // The address bar, the nav's hrefs and the page's title all describe
    // where you now are, so they are updated together, after the render
    // that decided it.
    syncUrl(false);
    syncNavHrefs();
    syncMeta();
}

function renderCurrentPage() {
    // Checked on every render rather than only on load, so switching to a
    // division whose season has just ended plays its finale too. It bails
    // immediately once seen, so the cost of asking is a map lookup.
    try { maybePlayFinale(currentClass, dataFor(currentClass)); }
    catch (e) { console.error('finale', e); }   // never block the page

    switch(currentPage) {
        case 'home':       renderHome(); break;
        case 'standings':  renderStandings(); break;
        case 'results':    renderResults(); break;
        case 'calendar':   renderCalendar(); break;
        case 'teams':      renderTeams(); break;
        case 'drivers':    renderDrivers(); break;
        case 'fantasy':    renderFantasy(); break;
        case 'race':       renderRace(); break;
        case 'records':    renderRecords(); break;
        case 'live':       renderLive(); break;
        case 'cards':      renderCards(); break;
        case 'stewards':   renderStewards(); break;
        case 'dotd':       renderDOTD(); break;
    }

    // On the next frame, so the markup the renderers just wrote is in the
    // document before it is stamped. The only two callers of this function
    // are navigating and switching division, both of which are things the
    // reader did — nothing on a timer reaches here, so the reveal cannot
    // replay underneath someone who is reading.
    requestAnimationFrame(revealPage);
}

// ── HOME PAGE ────────────────────────────────────────────
function renderHome() {
    const d = cls();
    renderHero(d);
    renderLiveBanner();
    renderRaceStrip(d);
    renderCountdown(d);
    renderHomeNews(d);
    renderHomeStandings(d);
}

/**
 * The headline is the league's current state, not its name.
 *
 * A site whose first line is its own title tells a returning driver
 * nothing they did not know. When the championship has been scored, the
 * leader's name goes there instead — it is the one fact everyone in the
 * league is actually tracking. Before a round has scored there is nothing
 * true to put in its place, so it falls back to the name.
 */
function renderHero(d) {
    const eyebrow = document.getElementById('heroEyebrow');
    const title   = document.getElementById('heroTitle');
    const sub     = document.getElementById('heroSub');
    const cta     = document.getElementById('heroCta');
    if (!title) return;

    const drivers = d.drivers || [];
    const scored  = (d.races || []).filter(r => (r.results || []).length);
    const { pts } = calcStandings(d.races || [], drivers, d.teams || []);

    const ranked = drivers.slice()
        .sort((a, b) => (pts[driverKey(b)] || 0) - (pts[driverKey(a)] || 0));
    const leader = ranked[0];
    const lead   = leader ? (pts[driverKey(leader)] || 0) : 0;

    const set = (el, text) => { if (el) el.textContent = text; };
    // The headline is set as large as the name allows, not as large as the
    // longest name allows — so a short one still fills the hero.
    const fit = text => {
        if (!title) return;
        const n = String(text).length;
        title.classList.toggle('is-long',  n > 14 && n <= 18);
        title.classList.toggle('is-xlong', n > 18);
    };
    const rounds = n => `${n} round${n === 1 ? '' : 's'}`;

    if (leader && lead > 0) {
        const second = ranked[1] ? (pts[driverKey(ranked[1])] || 0) : 0;
        const margin = lead - second;
        set(eyebrow, `${currentClass} championship leader`);
        set(title, leader.name); fit(leader.name);
        set(sub, ranked[1]
            ? `${lead} points after ${rounds(scored.length)} — ` +
              (margin ? `${margin} clear of ${ranked[1].name}.` : `level with ${ranked[1].name}.`)
            : `${lead} points after ${rounds(scored.length)}.`);
        set(cta, 'See the standings');
        cta.setAttribute('data-page', 'standings');
    } else {
        set(eyebrow, `${currentClass} · Fortnite Global Endurance`);
        set(title, 'Fortnite Global Endurance'); fit('Fortnite Global Endurance');
        set(sub, drivers.length
            ? `${drivers.length} driver${drivers.length === 1 ? '' : 's'} on the grid. ` +
              'No points scored yet — the championship opens with the first round.'
            : 'The grid is being put together. Check the calendar for the opening round.');
        set(cta, 'See the calendar');
        cta.setAttribute('data-page', 'calendar');
    }
}

/**
 * The next round, on the one light panel on the page.
 *
 * It used to be a thin strip of grey text among other thin strips of grey
 * text, which is a poor showing for the single thing most people come to
 * the site to check. White against the charcoal makes it the first thing
 * the eye lands on after the hero.
 */
function renderRaceStrip(d) {
    const el = document.getElementById('raceStrip');
    if (!el) return;

    const upcoming = findNextRace(d.races);
    // A finished round is one with results on it. Only when none have been
    // run does this fall back to a date that has merely passed — and that
    // case must not offer a "see the result" button to a race that has no
    // result, which is what the old array-order fallback could do.
    const done = upcoming ? null : findLastRace(d.races);
    const stale = (upcoming || done) ? null : findLatestPast(d.races);
    const race = upcoming || done || stale;
    if (!race) {
        el.innerHTML = `
          <p class="nb-label">Next race</p>
          <h3 class="nb-title">Calendar to come</h3>
          <p class="nb-where">No rounds have been scheduled yet.</p>`;
        return;
    }

    const when = fmtDate(race.date);
    el.innerHTML = `
      <p class="nb-label">${upcoming ? 'Next race' : 'Last race'}</p>
      <p class="nb-date">Round ${esc(String(race.round ?? '?'))}${when ? ` · ${esc(when)}` : ''}</p>
      <h3 class="nb-title">${esc(race.name || 'To be confirmed')}</h3>
      ${race.track ? `<p class="nb-where">${esc(race.track)}</p>` : ''}
      <button class="nb-btn" data-page="${done ? 'results' : 'calendar'}">
        ${done ? 'See the result' : 'See the calendar'}
      </button>`;
}

function renderCountdown(d) {
    const el = document.getElementById('countdownBar');
    if (!el) return;
    const next = findNextRace(d.races);
    if (!next) {
        el.style.display = 'flex';
        el.innerHTML = '<span class="cb-label">Nothing scheduled</span>';
        return;
    }
    el.style.display = 'flex';
    el.innerHTML = `<div class="cb-units">${countdownHTML(next.date)}</div>`;
}

function renderHomeNews(d) {
    const el = document.getElementById('homeNews');
    if (!el) return;
    const news = (d.news || []).slice().reverse();
    if (!news.length) {
        el.innerHTML = `<div class="news-empty">
            <div class="news-empty-icon">📰</div>
            <p>No news published yet.</p>
          </div>`;
        return;
    }
    const hero = news[0];
    const mini = news.slice(1, 4);
    const snippet = s => {
        const t = String(s||'').replace(/\s+/g,' ').trim();
        return t.length > 150 ? t.slice(0,150).replace(/\s\S*$/,'') + '…' : t;
    };

    el.innerHTML = `
      <article class="nh" onclick="openNewsModal(0)">
        ${hero.image
          ? `<div class="nh-bg" style="background-image:url('${esc(hero.image)}')"></div>`
          : `<div class="nh-bg nh-placeholder"></div>`}
        <div class="nh-overlay"></div>
        <div class="nh-content">
          <div class="nh-meta">
            <span class="nh-tag">${esc(hero.tag || currentClass)}</span>
            ${hero.date ? `<span class="nh-date">${ago(hero.date)}</span>` : ''}
          </div>
          <h2>${esc(hero.title || 'FGE News')}</h2>
          <p>${esc(snippet(hero.excerpt || hero.body))}</p>
          <span class="nh-read">READ FULL STORY</span>
        </div>
      </article>

      <div class="news-side">
        ${mini.length ? mini.map((n,i) => `
          <article class="nm" onclick="openNewsModal(${i+1})">
            ${n.image
              ? `<div class="nm-img" style="background-image:url('${esc(n.image)}')"></div>`
              : `<div class="nm-img nm-placeholder"><span>FGE</span></div>`}
            <div class="nm-body">
              <div class="nm-meta">
                <span class="nm-tag">${esc(n.tag || currentClass)}</span>
                ${n.date ? `<span class="nm-date">${ago(n.date)}</span>` : ''}
              </div>
              <h4>${esc(n.title || '')}</h4>
            </div>
          </article>`).join('')
        : `<div class="nm nm-none"><p>More stories coming soon.</p></div>`}
      </div>`;
}

function openNewsModal(idx) {
    const d = cls();
    const news = (d.news || []).slice().reverse();
    const n = news[idx];
    if (!n) return;
    const m = document.getElementById('modal');
    const mc = document.getElementById('modalContent');
    if (!m || !mc) return;
    mc.innerHTML = `
      <button class="modal-close" onclick="closeModal()">✕</button>
      ${n.image ? `<div class="modal-news-img" style="background-image:url('${esc(n.image)}')"></div>` : ''}
      <div class="na-meta">
        <span class="nh-tag">${esc(n.tag || currentClass)}</span>
        ${n.date ? `<span class="na-date">${fmtDate(n.date)}</span>` : ''}
      </div>
      <h2 class="na-title">${esc(n.title||'')}</h2>
      ${n.excerpt ? `<p class="na-standfirst">${esc(n.excerpt)}</p>` : ''}
      <div class="na-body">${esc(n.body||'').replace(/\n{2,}/g,'</p><p>').replace(/\n/g,'<br>').replace(/^/,'<p>').replace(/$/,'</p>')}</div>`;
    m.classList.remove('hidden');
}

function renderHomeStandings(d) {
    const el = document.getElementById('homeStandings');
    if (!el) return;
    const { pts } = calcStandings(d.races||[], d.drivers||[], d.teams||[]);
    const sorted = [...(d.drivers||[])].sort((a,b) => (pts[driverKey(b)]||0) - (pts[driverKey(a)]||0)).slice(0,5);
    if (!sorted.length) { el.innerHTML = '<p style="color:var(--muted)">No standings yet.</p>'; return; }
    el.innerHTML = sorted.map((drv, i) => {
        const col = colourFor(drv.team, d.teams);
        const p = pts[driverKey(drv)] || 0;
        return `<div style="display:flex;align-items:center;gap:0.8rem;padding:0.6rem 0;border-bottom:1px solid var(--line);cursor:pointer" onclick="navigate('drivers',{driverFocusId:'${esc(drv.id||drv.name)}'})">
          <span style="font-family:var(--font-display);font-size:0.9rem;color:var(--muted);width:22px">${i+1}</span>
          <span class="team-dot" style="background:${col}"></span>
          <span style="flex:1;color:var(--white)">${drv.name}</span>
          <span style="font-family:var(--font-display);color:var(--white)">${p} <span style="color:var(--muted);font-size:0.7rem">PTS</span></span>
        </div>`;
    }).join('');
}

// ── STANDINGS PAGE ───────────────────────────────────────

// ── POINTS PROGRESSION CHART ─────────────────────────────
// Inline SVG so there's no charting library to load. Shows cumulative
// points per driver across the rounds that have results, top N only -
// a full grid of lines is unreadable.

function pointsProgression(d, topN) {
    const cfg = pointsCfg(d);
    const scored = (d.races||[])
        .filter(r => (r.results||[]).length)
        .slice()
        .sort((a,b) => (a.round||0) - (b.round||0));
    if (!scored.length) return null;

    const totals = {};
    const series = {};
    (d.drivers||[]).forEach(dr => { totals[driverKey(dr)] = 0; series[driverKey(dr)] = [0]; });

    scored.forEach(race => {
        const flKey   = nameOrIdKey(race.fastestLap, d.drivers);
        const dotdKey = nameOrIdKey(race.dotdWinner, d.drivers);
        (race.results||[]).forEach((res, i) => {
            const key = resultKey(res, d.drivers);
            if (!key || !(key in totals)) return;
            const pos = (typeof res === 'object' && res.pos != null) ? res.pos : i + 1;
            if (String(pos).toUpperCase() === 'DNF') return;
            let earn = cfg.table[Number(pos) - 1] || 0;
            if (flKey && key === flKey) earn += cfg.fastestLap;
            if (dotdKey && key === dotdKey) earn += cfg.dotd;
            totals[key] += earn;
        });
        Object.keys(series).forEach(k => series[k].push(totals[k]));
    });

    const ranked = (d.drivers||[])
        .map(dr => ({ drv: dr, key: driverKey(dr), pts: totals[driverKey(dr)] || 0 }))
        .sort((a,b) => b.pts - a.pts)
        .filter(x => x.pts > 0)
        .slice(0, topN || 8);

    if (!ranked.length) return null;
    return { rounds: scored, series, ranked, max: Math.max(...ranked.map(r => r.pts), 1) };
}

function renderProgressionChart(d) {
    const data = pointsProgression(d, 8);
    if (!data) return '';
    const { rounds, series, ranked, max } = data;

    const W = 760, H = 300, PL = 38, PR = 12, PT = 14, PB = 30;
    const iw = W - PL - PR, ih = H - PT - PB;
    const n = rounds.length;                 // number of scored rounds
    const x = i => PL + (n === 0 ? iw/2 : (iw * i) / n);
    const y = v => PT + ih - (ih * v) / max;

    // horizontal gridlines at nice intervals
    const step = Math.max(1, Math.ceil(max / 4 / 10) * 10);
    const grid = [];
    for (let v = 0; v <= max; v += step) {
        grid.push(`<line x1="${PL}" y1="${y(v).toFixed(1)}" x2="${W-PR}" y2="${y(v).toFixed(1)}" class="pc-grid"/>
                   <text x="${PL-7}" y="${(y(v)+3.5).toFixed(1)}" class="pc-axis" text-anchor="end">${v}</text>`);
    }

    const xlabels = rounds.map((r, i) =>
        `<text x="${x(i+1).toFixed(1)}" y="${H-10}" class="pc-axis" text-anchor="middle">R${r.round || i+1}</text>`
    ).join('');

    const lines = ranked.map(({ drv, key }) => {
        const col = colourFor(drv.team, d.teams);
        const pts = (series[key] || []).map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
        const last = (series[key] || [])[n] || 0;
        return `<polyline points="${pts}" class="pc-line" style="stroke:${col}"/>
                <circle cx="${x(n).toFixed(1)}" cy="${y(last).toFixed(1)}" r="3.5" style="fill:${col}"/>`;
    }).join('');

    const legend = ranked.map(({ drv, key }) => {
        const col = colourFor(drv.team, d.teams);
        return `<button class="pc-key" onclick="navigate('drivers',{driverFocusId:'${esc(key)}'})">
            <span class="team-dot" style="background:${col}"></span>${esc(drv.name)}
            <b>${series[key][n] || 0}</b>
          </button>`;
    }).join('');

    return `
      <div class="section-head"><h2>POINTS PROGRESSION</h2></div>
      <div class="pc-wrap">
        <svg viewBox="0 0 ${W} ${H}" class="pc-svg" preserveAspectRatio="xMidYMid meet"
             role="img" aria-label="Cumulative championship points by round">
          ${grid.join('')}
          ${xlabels}
          ${lines}
        </svg>
        <div class="pc-legend">${legend}</div>
      </div>`;
}

/**
 * Who can still win the title.
 *
 * A driver is still in it if everything left on the table would take them
 * past the leader's total as it stands — the leader can always score nothing,
 * so that is the fair test. The leader has clinched when even a perfect run
 * from second place cannot reach them.
 */
function titleRace(d, pts, sorted) {
    const races = d.races || [];
    const remaining = races.filter(r => !(r.results || []).length).length;
    if (!sorted.length) return '';

    const cfg = pointsCfg(d);
    const perRace = (cfg.table[0] || 0) + (cfg.fastestLap || 0) + (cfg.dotd || 0);
    const onTable = remaining * perRace;

    const leader     = sorted[0];
    const leaderPts  = pts[driverKey(leader)] || 0;
    const runnerUp   = sorted[1];
    const runnerPts  = runnerUp ? (pts[driverKey(runnerUp)] || 0) : 0;

    if (!remaining) {
        return `
          <div class="tr-panel tr-done">
            <span class="tr-crown">🏆</span>
            <div>
              <div class="tr-head">${esc(leader.name)} wins the championship</div>
              <div class="tr-sub">Season complete — ${leaderPts} points.</div>
            </div>
          </div>`;
    }

    // Clinched: nobody left can reach the leader even with a clean sweep.
    if (runnerUp && runnerPts + onTable < leaderPts) {
        return `
          <div class="tr-panel tr-done">
            <span class="tr-crown">🏆</span>
            <div>
              <div class="tr-head">${esc(leader.name)} has won the championship</div>
              <div class="tr-sub">Unbeatable with ${remaining} round${remaining !== 1 ? 's' : ''} to go.</div>
            </div>
          </div>`;
    }

    const alive = sorted.filter(drv => (pts[driverKey(drv)] || 0) + onTable >= leaderPts);
    const out   = sorted.length - alive.length;

    return `
      <div class="tr-panel">
        <div class="tr-top">
          <h3>WHO CAN STILL WIN IT</h3>
          <span class="tr-meta">${remaining} round${remaining !== 1 ? 's' : ''} left ·
            up to ${onTable} points still on the table</span>
        </div>
        <div class="tr-list">
          ${alive.map((drv, i) => {
              const p    = pts[driverKey(drv)] || 0;
              const gap  = leaderPts - p;
              const col  = safeHex(colourFor(drv.team, d.teams), '#888888');
              const need = gap === 0
                  ? 'Leads the championship'
                  : (gap > onTable - perRace
                      ? `${gap} behind — needs help`
                      : `${gap} behind`);
              return `
                <div class="tr-row">
                  <span class="tr-pos">${i + 1}</span>
                  <span class="tr-bar" style="background:${col}"></span>
                  <span class="tr-name">${esc(drv.name)}</span>
                  <span class="tr-need">${esc(need)}</span>
                  <span class="tr-max">max ${p + onTable}</span>
                </div>`;
          }).join('')}
        </div>
        ${out ? `<div class="tr-out">${out} driver${out !== 1 ? 's are' : ' is'} mathematically out.</div>` : ''}
      </div>`;
}

/**
 * The board latching on.
 *
 * Runs the settle only when what is on screen genuinely changed — the
 * page being opened, the division switched, the tab switched.
 * renderStandings() also runs for reasons that have nothing to do with
 * the reader, such as a background refresh landing, and replaying the
 * whole order every time one of those happened would be motion that
 * answers nobody's action and interrupts someone mid-read.
 */
let boardKey = '';

/**
 * Stamp a list so it resolves in order.
 *
 * Walks past a single wrapper first: a page whose content is one grid
 * inside one container should resolve as its cards, not as one block
 * sliding in. Stops at the first element that actually holds a list.
 *
 * The standings are not in here — they have their own settle, with the
 * leading edge and the counting figures, and running both would be two
 * animations fighting over the same rows.
 */
const REVEAL_ROOTS = ['calendarContent', 'resultsContent', 'driversContent', 'teamsContent',
                      'recordsContent', 'raceContent', 'cardsContent', 'dotdContent',
                      'stewardsContent', 'fantasyContent'];

function stampReveal(root) {
    if (!root) return;
    // Find the page's actual list rather than assuming where it sits. A
    // driver page is a filter bar and then a grid; walking down the first
    // child found the bar and left every card to appear at once. The
    // densest container within a few levels is the list in every case
    // here, and it costs one small walk.
    let best = null, bestN = 1;
    const walk = (el, depth) => {
        const kids = [...el.children].filter(c => c.tagName !== 'THEAD' && c.tagName !== 'SCRIPT');
        if (kids.length > bestN) { best = el; bestN = kids.length; }
        if (depth < 3) kids.forEach(c => walk(c, depth + 1));
    };
    walk(root, 0);
    if (!best) return;

    const kids = [...best.children];
    kids.forEach(el => el.classList.remove('rv'));
    void best.offsetWidth;
    kids.forEach((el, i) => {
        el.style.setProperty('--i', i);
        el.classList.add('rv');
    });
}

/** Re-run the reveal for whichever page is on screen. */
function revealPage() {
    for (const id of REVEAL_ROOTS) {
        const el = document.getElementById(id);
        if (el && el.offsetParent !== null) stampReveal(el);
    }
    const nav = document.querySelector('.nav-overlay');
    if (nav) [...nav.querySelectorAll('.nav-link')].forEach((a, i) => a.style.setProperty('--i', i));
}

function latchBoard(el, key) {
    if (!el) return;
    const rows = el.querySelectorAll('.standings-table tbody tr');
    rows.forEach((tr, i) => tr.style.setProperty('--i', i));
    if (key === boardKey) return;
    boardKey = key;
    // Cleared on all of them, then one forced reflow for the lot, rather
    // than one per row: forty rows meant forty layouts.
    rows.forEach(tr => tr.classList.remove('settle'));
    void el.offsetWidth;
    rows.forEach(tr => tr.classList.add('settle'));
    countPoints(el);
}

/**
 * The points figures climbing to their values.
 *
 * One timer for the whole column, not one per row. The gap figures are
 * left alone: they are negative and already read as a difference, so
 * animating them would just be numbers moving for the sake of it.
 */
function countPoints(root) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const spans = [...root.querySelectorAll('td.points span:not(.pts-gap)')]
        .map(el => ({ el, to: parseInt(el.textContent, 10) }))
        .filter(x => Number.isFinite(x.to) && x.to > 0);
    if (!spans.length) return;

    const DUR = 460;
    const start = performance.now();
    spans.forEach(x => { x.el.textContent = '0'; });
    const step = now => {
        const t = Math.min(1, (now - start) / DUR);
        // Eased out, so the figures arrive rather than stopping dead.
        const e = 1 - Math.pow(1 - t, 3);
        spans.forEach(x => { x.el.textContent = String(Math.round(x.to * e)); });
        if (t < 1) requestAnimationFrame(step);
        else spans.forEach(x => { x.el.textContent = String(x.to); });
    };
    requestAnimationFrame(step);
}

function renderStandings() {
    const d = cls();
    const { pts, tpts } = calcStandings(d.races||[], d.drivers||[], d.teams||[]);
    const el = document.getElementById('standingsContent');
    if (!el) return;

    if (standingsTab === 'drivers') {
        const sorted = [...(d.drivers||[])].sort((a,b) => (pts[driverKey(b)]||0) - (pts[driverKey(a)]||0));
        if (!sorted.length) { el.innerHTML = '<p style="color:var(--muted);padding:2rem">No driver data yet.</p>'; return; }
        const leader = sorted.length ? (pts[driverKey(sorted[0])] || 0) : 0;
        el.innerHTML = `
          <div class="table-container">
            <table class="standings-table">
              <thead><tr>
                <th>POS</th><th>DRIVER</th><th class="std-hide-mobile">TEAM</th><th class="std-hide-mobile">NAT</th><th class="std-hide-mobile">FORM</th><th>PTS</th>
              </tr></thead>
              <tbody>
                ${sorted.map((drv, i) => {
                    const col = colourFor(drv.team, d.teams);
                    const p = pts[driverKey(drv)] || 0;
                    const gap = i === 0 ? '' : `-${leader - p}`;
                    const guide = formGuide(drv, d.races||[], d.drivers);
                    return `<tr onclick="navigate('drivers',{driverFocusId:'${esc(drv.id||drv.name)}'})">
                      <td class="pos">${i+1}</td>
                      <td class="driver"><div class="std-driver"><span class="team-dot" style="background:${col}"></span>${drv.name}</div></td>
                      <td class="rt-team std-hide-mobile"><span class="team-dot" style="background:${col}"></span>${drv.team||'—'}</td>
                      <td class="std-hide-mobile" style="color:var(--muted)">${drv.nationality||''}</td>
                      <td class="std-hide-mobile"><div class="form-guide">${formHTML(guide)}</div></td>
                      <td class="points">${i===0 ? `<span class="pts-leader">${p}</span>` : `<span>${p}</span><br><span class="pts-gap">${gap}</span>`}</td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>` + titleRace(d, pts, sorted) + renderProgressionChart(d);
    } else {
        const sorted = [...(d.teams||[])].sort((a,b) => (tpts[b.name]||0) - (tpts[a.name]||0));
        if (!sorted.length) { el.innerHTML = '<p style="color:var(--muted);padding:2rem">No team data yet.</p>'; return; }
        const leader = tpts[sorted[0]?.name] || 0;
        el.innerHTML = `
          <div class="table-container">
            <table class="standings-table">
              <thead><tr><th>POS</th><th>TEAM</th><th>PTS</th></tr></thead>
              <tbody>
                ${sorted.map((t, i) => `
                  <tr onclick="navigate('teams',{teamFocusId:'${t.id||t.name}'})">
                    <td class="pos">${i+1}</td>
                    <td class="rt-team"><span class="team-dot" style="background:${t.color||autoColor(t.name)}"></span>${t.name}</td>
                    <td class="points">${i===0 ? `<span class="pts-leader">${tpts[t.name]||0}</span>` : `${tpts[t.name]||0}<br><span class="pts-gap">-${leader-(tpts[t.name]||0)}</span>`}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`;
    }

    // The title permutations go under the drivers table only. On the teams
    // tab they would be answering a question nobody asked.
    if (standingsTab !== 'teams') {
        try { el.insertAdjacentHTML('beforeend', permutationsHTML(d)); }
        catch (e) { console.error('permutations', e); }
    }

    // Both branches above end with a table in place, so the settle is run
    // once here rather than repeated in each.
    latchBoard(el, `${currentClass}|${standingsTab}`);
}

/**
 * What is still possible in the title race.
 *
 * Says nothing at all unless there is something true to say — no rounds
 * left, nobody scoring, or a one-driver field all produce an empty
 * string rather than a box explaining that there is no news.
 *
 * The arithmetic is in lib/permutations.js and tested there. This only
 * puts words round it, and the words are chosen to match exactly what
 * was proved: "can still win" where someone can finish strictly ahead,
 * "countback" where the best they can do is draw level.
 */
function permutationsHTML(d) {
    const P = window.perms;
    if (!P) return '';                       // the module has not landed yet

    const cfg = pointsCfg(d);
    const { pts } = calcStandings(d.races || [], d.drivers || [], d.teams || [], cfg);
    const rows = (d.drivers || []).map(drv => {
        const key = driverKey(drv);
        const wins = (d.races || []).filter(r =>
            r.results?.length && resultKey(r.results[0], d.drivers) === key).length;
        return { key, name: drv.name, points: pts[key] || 0, wins };
    }).filter(r => r.name);

    const st = P.titleState(rows, d.races || [], cfg);
    if (!st || st.decided) return '';
    if (!rows.some(r => r.points > 0)) return '';   // nothing has been raced for yet

    const n = st.left;
    const roundWord = `${n} round${n === 1 ? '' : 's'} left`;
    const overRounds = n === 1 ? 'in the final round' : `over the last ${n} rounds`;
    let body;

    if (st.clinched) {
        body = `<p class="perm-lead"><strong>${esc(st.leader.name)}</strong> cannot be caught.
                The title is settled with ${roundWord} to run.</p>`;
    } else {
        const hunt = st.inTheHunt;
        const level = st.contenders.filter(c => c.onlyLevel);
        const lines = hunt.slice(0, 6).map((c, i) => {
            const need = i === 0 ? '' :
                `needs ${c.gap + 1} more than ${esc(st.leader.name)} ${overRounds}`;
            return `<li class="perm-row">
                      <span class="perm-name">${esc(c.name)}</span>
                      <span class="perm-max">max ${c.ceiling}</span>
                      ${need ? `<span class="perm-need">${need}</span>` : ''}
                    </li>`;
        }).join('');

        let clinch = '';
        if (st.canClinchThisRound !== null) {
            const need = st.canClinchThisRound;
            const place = P.positionFor(need, cfg);
            const how = need === 0 ? 'whatever happens'
                      : place === null ? `scoring ${need} — a win with the bonus`
                      : place === 1 ? 'winning'
                      : `finishing ${ordinal(place)} or better`;
            clinch = `<p class="perm-clinch"><strong>${esc(st.leader.name)}</strong>
                      is champion this round by ${how}.</p>`;
        }

        const levelNote = level.length
            ? `<p class="perm-note">${level.map(c => esc(c.name)).join(', ')}
               can only draw level at best — that would go to countback.</p>`
            : '';

        // Six is as many as anyone reads. Say so rather than silently
        // dropping the rest, or the count above contradicts the list below.
        const more = hunt.length > 6
            ? `<p class="perm-note">Showing the top six of ${hunt.length}.</p>` : '';

        body = `<p class="perm-lead">${hunt.length} still in it with ${roundWord}.
                  ${st.available} points are still on the table.</p>
                <ul class="perm-list">${lines}</ul>${more}${clinch}${levelNote}`;
    }

    return `<section class="perm">
              <h3 class="perm-head">Still possible</h3>
              ${body}
            </section>`;
}


// ── RESULTS PAGE ─────────────────────────────────────────
function renderResults() {
    const d = cls();
    // Same ordering as the race strip, so the two can never disagree about
    // which round was the last one.
    const races = (d.races||[]).filter(r=>r.results?.length).slice().sort(byRecency);
    const el = document.getElementById('resultsContent');
    if (!el) return;
    if (!races.length) { el.innerHTML = '<p style="color:var(--muted);padding:2rem">No results yet.</p>'; return; }
    el.innerHTML = races.map((race, idx) => {
        const topRes = race.results.slice(0,3).map((res, i) => {
            const drvName = resultName(res, d.drivers);
            const col = colourFor(resolveDriver(res, d.drivers)?.team, d.teams);
            const pos = typeof res === 'object' && res.pos ? res.pos : i+1;
            return `<div class="cp-row"><span class="cp-pos">${ordinal(pos)}</span><span class="team-dot" style="background:${col}"></span><span class="cp-name">${drvName}</span></div>`;
        }).join('');
        return `
          <div style="background:var(--surface);border:1px solid var(--line);border-radius:4px;margin-bottom:1rem;overflow:hidden;cursor:pointer" onclick="openRaceModal(${d.races.indexOf(race)})">
            <div style="background:linear-gradient(90deg,var(--accent),#0A2050);padding:0.8rem 1.2rem;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.5rem">
              <div>
                <span style="font-family:var(--font-display);font-size:0.7rem;color:rgba(255,255,255,0.5);letter-spacing:0.1em">ROUND ${race.round||'?'}</span>
                <div style="font-family:var(--font-display);font-size:1.1rem;color:#fff;letter-spacing:0.06em">${race.name||'Race'}</div>
              </div>
              <div style="text-align:right">
                <div style="font-size:0.8rem;color:rgba(255,255,255,0.5);font-family:var(--font-ui)">${fmtDate(race.date)}</div>
                <div style="font-size:0.78rem;color:rgba(255,255,255,0.4);font-family:var(--font-ui)">${race.track||''}</div>
              </div>
            </div>
            <div style="padding:1rem 1.2rem">${topRes}</div>
          </div>`;
    }).join('');
}

// Races now get a full page rather than a cramped modal.
function openRaceModal(idx) { navigate('race', { raceFocusIdx: idx }); }

/**
 * Turn a YouTube or Twitch link into something embeddable.
 *
 * Only these two, and only by recognising the id — building an iframe src
 * out of whatever someone pasted is how a page ends up framing an
 * arbitrary site. Anything unrecognised returns null and gets shown as a
 * plain link instead.
 */
function videoEmbed(url) {
    const raw = String(url || '').trim();
    if (!raw) return null;

    let u;
    try { u = new URL(raw); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.replace(/^www\./, '').toLowerCase();

    const YT_ID = /^[A-Za-z0-9_-]{11}$/;
    if (host === 'youtu.be') {
        const id = u.pathname.slice(1);
        return YT_ID.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
        const id = u.searchParams.get('v')
            || (/^\/(embed|shorts|live)\/([A-Za-z0-9_-]{11})$/.exec(u.pathname) || [])[2];
        return id && YT_ID.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
    }
    if (host === 'twitch.tv') {
        const vid = (/^\/videos\/(\d{3,})$/.exec(u.pathname) || [])[1];
        if (vid) return `https://player.twitch.tv/?video=${vid}&parent=${location.hostname}&autoplay=false`;
        const chan = (/^\/([A-Za-z0-9_]{3,25})$/.exec(u.pathname) || [])[1];
        if (chan) return `https://player.twitch.tv/?channel=${chan}&parent=${location.hostname}&autoplay=false`;
        return null;
    }
    return null;
}

/** The video block for a race page, or '' when there isn't one. */
function raceVideoHTML(race) {
    const src = videoEmbed(race && race.video);
    if (!src) {
        const raw = String((race && race.video) || '').trim();
        // A link we cannot embed is still a link worth offering.
        return /^https:\/\//.test(raw)
            ? `<div class="rv-wrap"><a class="btn btn-secondary" href="${esc(raw)}"
                 target="_blank" rel="noopener noreferrer">WATCH THE RACE</a></div>`
            : '';
    }
    return `<div class="rv-wrap">
        <h3 class="rv-head">WATCH THE RACE</h3>
        <div class="rv-frame">
          <iframe src="${esc(src)}" title="Race video" loading="lazy"
                  allow="accelerometer; encrypted-media; picture-in-picture; fullscreen"
                  referrerpolicy="strict-origin-when-cross-origin"
                  allowfullscreen></iframe>
        </div>
      </div>`;
}

function renderRace() {
    const el = document.getElementById('raceContent');
    if (!el) return;
    const d = cls();
    const idx = raceFocusIdx;
    const race = (d.races||[])[idx];
    if (!race) {
        el.innerHTML = `<p class="dp-empty" style="padding:2rem">Race not found.</p>
          <button class="btn btn-secondary" onclick="navigate('results')">&larr; ALL RESULTS</button>`;
        return;
    }

    const results = race.results || [];
    const finished = results.filter(r => String((typeof r==='object'&&r.pos)||'').toUpperCase() !== 'DNF');
    const flKey   = nameOrIdKey(race.fastestLap, d.drivers);
    const dotdKey = nameOrIdKey(race.dotdWinner, d.drivers);
    const cfg = pointsCfg(d);

    const podium = results.slice(0, 3).map((res, i) => {
        const who = resolveDriver(res, d.drivers);
        const col = colourFor(who?.team, d.teams);
        const place = ['gold','silver','bronze'][i];
        return `<div class="rp-step ${place}" style="--tc:${col}">
            <div class="rp-place">${ordinal(i+1)}</div>
            <div class="rp-driver">${esc(resultName(res, d.drivers))}</div>
            <div class="rp-team"><span class="team-dot" style="background:${col}"></span>${esc(who?.team||'—')}</div>
          </div>`;
    }).join('');

    const rows = results.map((res, i) => {
        const who  = resolveDriver(res, d.drivers);
        const key  = resultKey(res, d.drivers);
        const col  = colourFor(who?.team, d.teams);
        const pos  = (typeof res === 'object' && res.pos != null) ? res.pos : i + 1;
        const dnf  = String(pos).toUpperCase() === 'DNF';
        const time = (typeof res === 'object' ? res.time : '') || '';
        let earned = dnf ? 0 : (cfg.table[Number(pos)-1] || 0);
        if (!dnf && flKey && key === flKey) earned += cfg.fastestLap;
        if (!dnf && dotdKey && key === dotdKey) earned += cfg.dotd;
        const medal = pos === 1 ? 'gold' : pos === 2 ? 'silver' : pos === 3 ? 'bronze' : '';
        return `<tr class="${dnf?'rt-dnf':''}" onclick="navigate('drivers',{driverFocusId:'${esc(key)}'})">
            <td class="rp-pos ${medal} ${dnf?'dnf':''}">${dnf ? 'DNF' : pos}</td>
            <td class="rp-name">
              ${esc(resultName(res, d.drivers))}
              ${flKey && key===flKey ? '<span class="rp-badge fl" title="Fastest lap">FL</span>' : ''}
              ${dotdKey && key===dotdKey ? '<span class="rp-badge dotd" title="Driver of the Day">DOTD</span>' : ''}
            </td>
            <td class="rp-teamcell"><span class="team-dot" style="background:${col}"></span>${esc(who?.team||'—')}</td>
            <td class="rp-time">${esc(time) || '—'}</td>
            <td class="rp-pts">${earned || '—'}</td>
          </tr>`;
    }).join('');

    const flName   = flKey   ? (d.drivers||[]).find(x=>driverKey(x)===flKey)?.name   || race.fastestLap : '';
    const dotdName = dotdKey ? (d.drivers||[]).find(x=>driverKey(x)===dotdKey)?.name || race.dotdWinner : '';

    el.innerHTML = `
      <div class="dp-bar">
        <button class="btn btn-secondary dp-back" onclick="navigate('results')">&larr; ALL RESULTS</button>
        ${linkButton()}
      </div>

      <div class="rp-head">
        <span class="rp-round">ROUND ${race.round || '?'}</span>
        <h1 class="rp-title">${esc(race.name || 'Race')}</h1>
        <div class="rp-meta">
          ${race.track ? `<span>${esc(race.track)}</span>` : ''}
          ${race.date ? `<span>${fmtDate(race.date)}</span>` : ''}
          ${raceLength(race) ? `<span>${raceLength(race)}</span>` : ''}
          <span>${finished.length} classified${results.length-finished.length ? ` · ${results.length-finished.length} DNF` : ''}</span>
        </div>
      </div>

      ${results.length ? `
      <div class="rp-podium">${podium}</div>

      ${(flName || dotdName) ? `<div class="rp-awards">
        ${flName ? `<div class="rp-award fl"><span>⚡ FASTEST LAP</span><b>${esc(flName)}</b></div>` : ''}
        ${dotdName ? `<div class="rp-award dotd"><span>⭐ DRIVER OF THE DAY</span><b>${esc(dotdName)}</b></div>` : ''}
      </div>` : ''}

      <div class="section-head"><h2>CLASSIFICATION</h2></div>
      <div class="table-container">
        <table class="rp-table">
          <thead><tr><th>POS</th><th>DRIVER</th><th class="rp-hide">TEAM</th><th class="rp-hide">TIME</th><th>PTS</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`
      : `<p class="dp-empty" style="padding:2rem 0">No results have been entered for this race yet.</p>`}

      ${raceVideoHTML(race)}
    `;
}


// ── CALENDAR PAGE ────────────────────────────────────────
function renderCalendar() {
    const d = cls();
    const races = d.races || [];
    const el = document.getElementById('calendarContent');
    if (!el) return;
    const now = new Date();
    if (!races.length) { el.innerHTML = '<p style="color:var(--muted);padding:2rem">No calendar yet.</p>'; return; }
    el.innerHTML = races.map((race, idx) => {
        const isNext = race.date && new Date(race.date) >= now && !races.slice(0,idx).find(r=>r.date && new Date(r.date) >= now);
        const isPast = race.date && new Date(race.date) < now;
        const { pts } = calcStandings(races, d.drivers||[], d.teams||[]);
        const podium = isPast ? (race.results||[]).slice(0,3).map((res,i) => {
            const n = resultName(res, d.drivers);
            const col = colourFor(resolveDriver(res, d.drivers)?.team, d.teams);
            return `<div class="cp-row"><span class="cp-pos">${ordinal(i+1)}</span><span class="team-dot" style="background:${col}"></span><span class="cp-name">${esc(n)}</span></div>`;
        }).join('') : '';
        return `
          <div class="cal-card ${isNext?'next':''}" onclick="openRaceModal(${idx})">
            <div class="cal-card-head">
              <span class="cal-round">ROUND ${race.round||idx+1}</span>
              ${isNext ? '<span class="cal-next-badge">NEXT</span>' : ''}
            </div>
            <div class="cal-name">${esc(race.name || 'Race')}</div>
            <div class="cal-track">${esc(race.track || '')}</div>
            <div class="cal-date-lg">${fmtDate(race.date)}</div>
            ${podium ? `<div class="cal-podium">${podium}</div>` : ''}
            <div class="cal-card-foot"><span class="cal-fmt">${raceLength(race)}</span></div>
          </div>`;
    }).join('');
    el.style.display = 'grid';
    el.style.gridTemplateColumns = 'repeat(auto-fill, minmax(220px, 1fr))';
    el.style.gap = '1rem';
}

// ── TEAMS PAGE ───────────────────────────────────────────
function renderTeams() {
    const d = cls();
    const el = document.getElementById('teamsContent');
    if (!el) return;
    if (teamFocusId) { renderTeamProfile(teamFocusId); return; }
    const { tpts } = calcStandings(d.races||[], d.drivers||[], d.teams||[]);
    if (!d.teams?.length) { el.innerHTML = '<p style="color:var(--muted);padding:2rem">No teams registered yet.</p>'; return; }
    // Ranked, like the drivers grid next door. This is a championship, and
    // a championship shown in the order somebody happened to type the
    // teams in is not one.
    const ranked = [...d.teams].sort((a, b) =>
        (tpts[b.name] || 0) - (tpts[a.name] || 0) || String(a.name).localeCompare(String(b.name)));

    el.innerHTML = `<div class="f1-teams-grid">` + ranked.map((t, i) => {
        const col = safeHex(t.color, autoColor(t.name));
        const [r,g,b] = [parseInt(col.slice(1,3),16),parseInt(col.slice(3,5),16),parseInt(col.slice(5,7),16)];
        const teamDrivers = d.drivers?.filter(dr => dr.team === t.name) || [];
        const key = esc(t.id || t.name);
        return `
          <div class="f1-team-card" style="--tc:${col};background:linear-gradient(135deg,rgba(${r},${g},${b},0.18) 0%,var(--surface) 60%);border-top:3px solid ${col}" onclick="navigate('teams',{teamFocusId:'${key}'})">
            <span class="ftc-pos">${i + 1}</span>
            <div class="ftc-top">
              <div class="ftc-id">
                <div class="ftc-name">${esc(t.name)}</div>
                <div class="ftc-pts">${tpts[t.name] || 0}<i>PTS</i></div>
              </div>
              <div class="ftc-logo">${t.logo
                ? `<img class="ftc-logo-img" src="${esc(t.logo)}" alt="" loading="lazy" decoding="async">`
                : `<div class="ftc-crest">${esc(String(t.name || '').charAt(0))}</div>`}</div>
            </div>
            <div class="ftc-drivers">
              ${teamDrivers.map(dr => `<div class="tdrv">
                 <span class="tdrv-dot"></span>
                 <div><div><b>${esc(dr.name)}</b></div>
                      <div class="tdrv-no">#${esc(dr.number || '?')}</div></div>
               </div>`).join('')}
            </div>
          </div>`;
    }).join('') + '</div>';
}

function renderTeamProfile(id) {
    const d = cls();
    const t = d.teams?.find(x => (x.id||x.name) === id) || d.teams?.[0];
    if (!t) return;
    const el = document.getElementById('teamsContent');
    const { tpts } = calcStandings(d.races||[], d.drivers||[], d.teams||[]);
    const col = t.color || autoColor(t.name);
    const teamDrivers = d.drivers?.filter(dr => dr.team === t.name) || [];
    el.innerHTML = `
      <button class="btn btn-secondary" style="margin-bottom:1rem" onclick="navigate('teams')">← Back to Teams</button>${linkButton()}
      <div style="background:linear-gradient(135deg,rgba(${parseInt(col.slice(1,3),16)},${parseInt(col.slice(3,5),16)},${parseInt(col.slice(5,7),16)},0.15) 0%,var(--surface) 100%);border:1px solid var(--line);border-top:4px solid ${col};border-radius:4px;padding:2rem;margin-bottom:1.5rem">
        <div style="font-family:var(--font-display);font-size:1.8rem;color:var(--white);letter-spacing:0.08em">${t.name}</div>
        <div style="font-family:var(--font-display);color:var(--accent2);font-size:1.1rem;margin-top:0.3rem">${tpts[t.name]||0} POINTS</div>
        ${t.description ? `<p style="color:var(--muted);margin-top:0.8rem;line-height:1.6">${t.description}</p>` : ''}
        <div style="margin-top:1.2rem">
          <div style="font-family:var(--font-display);font-size:0.72rem;letter-spacing:0.12em;color:var(--muted);margin-bottom:0.6rem">DRIVERS</div>
          <div style="display:flex;flex-wrap:wrap;gap:0.8rem">
            ${teamDrivers.map(dr => `<div style="background:var(--surface2);border-radius:4px;padding:0.6rem 1rem;cursor:pointer" onclick="navigate('drivers',{driverFocusId:'${dr.id||dr.name}'})">
              <div style="font-family:var(--font-ui);color:var(--white)">${dr.name}</div>
              <div style="font-size:0.72rem;color:var(--muted)">#${dr.number||'?'}</div>
            </div>`).join('')}
          </div>
        </div>
      </div>`;
}

// ── DRIVERS PAGE ─────────────────────────────────────────
// ── DRIVER VS DRIVER ─────────────────────────────────────
// Two drivers side by side, including the head-to-head: how many times each
// finished ahead of the other in races they both started.
let compareA = null, compareB = null, compareOpen = false;

function driverStats(drv, d) {
    const key = driverKey(drv);
    const { pts } = calcStandings(d.races || [], d.drivers || [], d.teams || []);
    let starts = 0, wins = 0, podiums = 0, dnfs = 0, finishSum = 0, finishes = 0, best = null;

    (d.races || []).forEach(r => {
        const idx = (r.results || []).findIndex(res => resultKey(res, d.drivers) === key);
        if (idx === -1) return;
        starts++;
        const res = r.results[idx];
        const raw = (typeof res === 'object' && res.pos != null) ? res.pos : idx + 1;
        if (String(raw).toUpperCase() === 'DNF') { dnfs++; return; }
        const pos = Number(raw);
        if (!Number.isFinite(pos)) return;
        finishes++; finishSum += pos;
        if (pos === 1) wins++;
        if (pos <= 3) podiums++;
        if (best == null || pos < best) best = pos;
    });

    return {
        starts, wins, podiums, dnfs, best,
        avg: finishes ? (finishSum / finishes) : null,
        points: pts[key] || 0,
    };
}

/** Races both drivers started: how many each finished ahead. */
function toggleCompare() {
    compareOpen = !compareOpen;
    renderDrivers();
}

function setCompare(which, id) {
    if (which === 'a') compareA = id || null; else compareB = id || null;
    renderDrivers();
}

function renderCompareBox(d) {
    const drivers = d.drivers || [];
    if (drivers.length < 2) return '';

    if (!compareOpen) {
        return `<button class="cmp-open" onclick="toggleCompare()">⇄ COMPARE TWO DRIVERS</button>`;
    }
    // Opening the box is the only thing that needs past seasons, so it is
    // the only thing that fetches them.
    if (h2hFull === null && !h2hLoading && API_BASE) loadH2H();

    const opt = (sel) => drivers.map(x =>
        `<option value="${esc(driverKey(x))}"${driverKey(x) === sel ? ' selected' : ''}>${esc(x.name)}</option>`
    ).join('');

    const a = drivers.find(x => driverKey(x) === compareA) || drivers[0];
    const b = drivers.find(x => driverKey(x) === compareB) || drivers[1];

    let body = '';
    if (a && b && driverKey(a) === driverKey(b)) {
        body = '<p class="cmp-note">Pick two different drivers.</p>';
    } else if (a && b) {
        const ca = safeHex(colourFor(a.team, d.teams), '#888888');
        const cb = safeHex(colourFor(b.team, d.teams), '#888888');
        const num = v => (v == null ? '—' : v);
        const avg = v => (v == null ? '—' : v.toFixed(1));

        // Every figure below is over the races these two actually shared,
        // across the archive as well as this season. A season total would
        // hand one of them points from rounds the other never entered.
        const rows = h2hRows();
        const h = window.h2h
            ? window.h2h.headToHead(rows, driverKey(a), driverKey(b))
            : null;
        const sa = (h && h.a) || {}, sb = (h && h.b) || {};
        const v = (h && window.h2h.verdict(h)) || null;
        // Not yet loaded is not the same as nil, and must not read as 0-0.
        const noLib = !window.h2h;
        const waiting = noLib || h2hFull === null || h2hLoading;

        const row = (label, va, vb, higherWins) => {
            const na = typeof va === 'number' ? va : null;
            const nb = typeof vb === 'number' ? vb : null;
            let aw = false, bw = false;
            if (na != null && nb != null && na !== nb) {
                aw = higherWins ? na > nb : na < nb;
                bw = !aw;
            }
            return `<div class="cmp-row">
                <span class="cmp-v${aw ? ' win' : ''}">${esc(String(va))}</span>
                <span class="cmp-l">${esc(label)}</span>
                <span class="cmp-v${bw ? ' win' : ''}">${esc(String(vb))}</span>
              </div>`;
        };

        body = `
          <div class="cmp-heads">
            <div class="cmp-head" style="--tc:${ca}">
              <span class="cmp-bar"></span>
              <strong>${esc(a.name)}</strong><span>${esc(a.team || '')}</span>
            </div>
            <div class="cmp-vs">V</div>
            <div class="cmp-head cmp-right" style="--tc:${cb}">
              <span class="cmp-bar"></span>
              <strong>${esc(b.name)}</strong><span>${esc(b.team || '')}</span>
            </div>
          </div>
          <div class="cmp-h2h">
            <span class="cmp-h2h-n${sa.ahead > sb.ahead ? ' win' : ''}">${noLib ? '–' : (sa.ahead || 0)}</span>
            <span class="cmp-h2h-l">FINISHED AHEAD</span>
            <span class="cmp-h2h-n${sb.ahead > sa.ahead ? ' win' : ''}">${noLib ? '–' : (sb.ahead || 0)}</span>
          </div>
          <p class="cmp-scope">${!h || !h.shared
              ? (waiting ? 'Working out the record…'
                         : 'These two have never been in the same race.')
              : `${esc(v ? v.text : '')} over ${h.shared} race${h.shared !== 1 ? 's' : ''} together${
                  h.streak && h.streak.n > 1
                    ? ` · ${esc(h.streak.who === 'a' ? sa.name : sb.name)} the last ${h.streak.n}`
                    : ''}${h.bothOut ? ` · ${h.bothOut} neither finished` : ''}`}</p>
          ${!h || !h.shared ? '' : `
          <div class="cmp-table">
            ${row('POINTS',   sa.points,  sb.points,  true)}
            ${row('WINS',     sa.wins,    sb.wins,    true)}
            ${row('PODIUMS',  sa.podiums, sb.podiums, true)}
            ${row('BEST FINISH', num(sa.best), num(sb.best), false)}
            ${row('AVERAGE FINISH', avg(sa.avg), avg(sb.avg), false)}
            ${row('DNFs',     sa.dnfs,    sb.dnfs,    false)}
          </div>
          <ol class="h2h-races">
            ${h.races.slice().reverse().map(r => {
              const cell = (pos, win) =>
                `<span class="h2h-pos${win ? ' win' : ''}${pos === 'DNF' ? ' out' : ''}">${pos === 'DNF' ? 'DNF' : 'P' + pos}</span>`;
              return `<li>${cell(r.a, r.winner === 'a')}
                <span class="h2h-race"><b>${esc(r.name)}</b><i>${esc(r.season)}</i></span>
                ${cell(r.b, r.winner === 'b')}</li>`;
            }).join('')}
          </ol>
          ${waiting ? '<p class="cmp-scope">Still loading earlier seasons…</p>' : ''}`}`;
    }

    return `
      <div class="cmp-box">
        <div class="cmp-picks">
          <select aria-label="First driver" onchange="setCompare('a', this.value)">${opt(driverKey(a || {}))}</select>
          <span class="cmp-vs-sm">vs</span>
          <select aria-label="Second driver" onchange="setCompare('b', this.value)">${opt(driverKey(b || {}))}</select>
          <button class="cmp-close" onclick="toggleCompare()" aria-label="Close comparison">&times;</button>
        </div>
        ${body}
      </div>`;
}

function renderDrivers() {
    const d = cls();
    const el = document.getElementById('driversContent');
    if (!el) return;
    if (driverFocusId) { renderDriverProfile(driverFocusId); return; }
    const { pts } = calcStandings(d.races||[], d.drivers||[], d.teams||[]);
    if (!d.drivers?.length) { el.innerHTML = '<p style="color:var(--muted);padding:2rem">No drivers registered yet.</p>'; return; }
    const compare = renderCompareBox(d);
    // Ranked by points so the grid reads as a championship order
    const ranked = [...d.drivers].sort((a,b) => (pts[driverKey(b)]||0) - (pts[driverKey(a)]||0));
    el.innerHTML = compare + `<div class="f1-drivers-grid">` + ranked.map((drv, i) => {
        const col = colourFor(drv.team, d.teams);
        const [r,g,b] = [parseInt(col.slice(1,3),16),parseInt(col.slice(3,5),16),parseInt(col.slice(5,7),16)];
        const names = (drv.name||'').trim().split(/\s+/);
        const first = names.slice(0,-1).join(' ');
        const last  = names[names.length-1] || drv.name || '';
        const initials = ((first[0]||'') + (last[0]||'')).toUpperCase();
        return `
          <div class="fdc" style="--tc:${col};--tc-rgb:${r},${g},${b}"
               onclick="navigate('drivers',{driverFocusId:'${esc(drv.id||drv.name)}'})">
            <div class="fdc-rank">${i+1}</div>
            <div class="fdc-num">${esc(drv.number||'')}</div>
            <div class="fdc-media">
              ${drv.photo
                ? `<img class="fdc-photo" src="${esc(drv.photo)}" alt="${esc(drv.name)}" loading="lazy" decoding="async">`
                : `<div class="fdc-initials">${esc(initials)}</div>`}
            </div>
            <div class="fdc-body">
              <div class="fdc-name">
                ${first ? `<span class="fdc-first">${esc(first)}</span>` : ''}
                <span class="fdc-last">${esc(last)}</span>
              </div>
              <div class="fdc-team"><span class="fdc-dot"></span>${esc(drv.team||'No team')}</div>
            </div>
            <div class="fdc-foot">
              <span class="fdc-nat">${esc(drv.nationality||'—')}</span>
              <span class="fdc-pts">${pts[driverKey(drv)]||0}<small>PTS</small></span>
            </div>
          </div>`;
    }).join('') + '</div>';
}

function renderDriverProfile(id) {
    const d = cls();
    const drv = d.drivers?.find(x => x.id === id)
             || d.drivers?.find(x => x.name === id)
             || d.drivers?.[0];
    if (!drv) return;
    const el = document.getElementById('driversContent');
    const { pts } = calcStandings(d.races||[], d.drivers||[], d.teams||[]);
    const col = colourFor(drv.team, d.teams);
    const guide = formGuide(drv, d.races||[], d.drivers);
    const key = driverKey(drv);
    const races = (d.races||[]).filter(r=>r.results?.some(res=>resultKey(res, d.drivers)===key));
    const wins = races.filter(r=>resultKey(r.results?.[0], d.drivers)===key).length;
    const pods = races.filter(r=>r.results?.slice(0,3).some(res=>resultKey(res, d.drivers)===key)).length;
    const [r,g,b] = [parseInt(col.slice(1,3),16),parseInt(col.slice(3,5),16),parseInt(col.slice(5,7),16)];
    const names = (drv.name||'').trim().split(/\s+/);
    const first = names.slice(0,-1).join(' ');
    const last  = names[names.length-1] || drv.name || '';
    const initials = ((first[0]||'') + (last[0]||'')).toUpperCase();

    // Championship position among all drivers
    const order = [...(d.drivers||[])].sort((a,b) => (pts[driverKey(b)]||0) - (pts[driverKey(a)]||0));
    const position = order.findIndex(x => driverKey(x) === key) + 1;
    const best = races.reduce((acc, rc) => {
        const i = (rc.results||[]).findIndex(res => resultKey(res, d.drivers) === key);
        return i >= 0 && (acc === null || i < acc) ? i : acc;
    }, null);

    el.innerHTML = `
      <div class="dp-bar">
        <button class="btn btn-secondary dp-back" onclick="navigate('drivers')">&larr; ALL DRIVERS</button>
        ${linkButton()}
      </div>

      <div class="dp" style="--tc:${col};--tc-rgb:${r},${g},${b}">
        <div class="dp-hero">
          <div class="dp-bignum">${esc(drv.number||'')}</div>
          <div class="dp-media">
            ${drv.photo
              ? `<img class="dp-photo" src="${esc(drv.photo)}" alt="${esc(drv.name)}" decoding="async">`
              : `<div class="dp-initials">${esc(initials)}</div>`}
          </div>
          <div class="dp-ident">
            ${position ? `<div class="dp-pos">P${position} <small>IN CHAMPIONSHIP</small></div>` : ''}
            <h1 class="dp-name">
              ${first ? `<span class="dp-first">${esc(first)}</span>` : ''}
              <span class="dp-last">${esc(last)}</span>
            </h1>
            <div class="dp-meta">
              <span class="dp-team"><span class="dp-dot"></span>${esc(drv.team||'No team')}</span>
              ${drv.nationality ? `<span class="dp-nat">${esc(drv.nationality)}</span>` : ''}
              ${drv.number ? `<span class="dp-numtag">#${esc(drv.number)}</span>` : ''}
            </div>
          </div>
        </div>

        <div class="dp-stats">
          <div class="dp-stat hero"><label>POINTS</label><strong>${pts[driverKey(drv)]||0}</strong></div>
          <div class="dp-stat"><label>WINS</label><strong>${wins}</strong></div>
          <div class="dp-stat"><label>PODIUMS</label><strong>${pods}</strong></div>
          <div class="dp-stat"><label>STARTS</label><strong>${races.length}</strong></div>
          <div class="dp-stat"><label>BEST FINISH</label><strong>${best === null ? '—' : 'P'+(best+1)}</strong></div>
        </div>

        <div class="dp-panels">
          <div class="dp-panel">
            <h3>RECENT FORM</h3>
            ${guide && guide.length
              ? `<div class="form-guide">${formHTML(guide)}</div>`
              : `<p class="dp-empty">No races completed yet.</p>`}
          </div>
          ${drv.bio ? `
          <div class="dp-panel">
            <h3>ABOUT</h3>
            <p class="dp-bio">${esc(drv.bio).replace(/\n/g,'<br>')}</p>
          </div>` : ''}
        </div>

        ${races.length ? `
        <div class="dp-panel">
          <h3>RACE BY RACE</h3>
          <div class="dp-results">
            ${races.slice().reverse().map(rc => {
                const i = (rc.results||[]).findIndex(res => resultKey(res, d.drivers) === key);
                const p = i + 1;
                const medal = p===1 ? 'gold' : p===2 ? 'silver' : p===3 ? 'bronze' : '';
                return `<div class="dp-rrow">
                  <span class="dp-rpos ${medal}">P${p}</span>
                  <span class="dp-rname">${esc(rc.name||'Round '+(rc.round||''))}</span>
                  <span class="dp-rtrack">${esc(rc.track||'')}</span>
                </div>`;
            }).join('')}
          </div>
        </div>` : ''}
      </div>`;
}

// ── FANTASY PAGE ─────────────────────────────────────────
// ── FIRE VS ICE ──────────────────────────────────────────
// Season-long faction battle. Every team is assigned Fire or Ice in the
// admin; a team's championship points roll up to its side. Nothing is
// stored for this - it is derived from the same results as the standings.

// Off until the admin turns it on, so it can be set up ahead of a season
// without appearing on the site.
function fviEnabled() {
    // The battle spans both classes, so it's live if either says so.
    return CLASSES.some(k =>
        ((rawData && rawData[k] && rawData[k].fireVsIce) || {}).enabled === true);
}

/** Hide the nav entry while the feature is switched off for this class. */
function syncFviNav() {
    const link = document.querySelector('.nav-link[data-page="fantasy"]');
    if (!link) return;
    const on = fviEnabled();
    const li = link.closest('li') || link;
    li.style.display = on ? '' : 'none';
}

const SIDES = {
    fire: { label: 'FIRE', icon: '🔥', color: '#FF5722' },
    ice:  { label: 'ICE',  icon: '❄️', color: '#29B6F6' },
};

function fireIceStandings() {
    // Fire and Ice are league-wide: each side is made up of GT3 *and* GT4
    // teams, and every point either of them scores counts for the faction.
    const out = {
        fire: { pts: 0, teams: [], byClass: blankByClass() },
        ice:  { pts: 0, teams: [], byClass: blankByClass() },
        unassigned: [],
    };

    CLASSES.forEach(key => {
        const d = (rawData && rawData[key]) || {};
        const label = key.toUpperCase();
        const { tpts } = calcStandings(d.races||[], d.drivers||[], d.teams||[], pointsCfg(d));
        (d.teams||[]).forEach(t => {
            const pts = tpts[t.name] || 0;
            const entry = { ...t, pts, cls: label };
            const side = (t.side === 'fire' || t.side === 'ice') ? t.side : null;
            if (!side) { out.unassigned.push(entry); return; }
            out[side].pts += pts;
            out[side].byClass[label] += pts;
            out[side].teams.push(entry);
        });
    });

    out.fire.teams.sort((a,b) => b.pts - a.pts);
    out.ice.teams.sort((a,b) => b.pts - a.pts);
    return out;
}

/** Which side won a given round, for the round-by-round strip. */
function roundSwing(race, d) {
    const sideOf = {};
    (d.teams||[]).forEach(t => { if (t.side) sideOf[t.name] = t.side; });
    const teamOf = {};
    (d.drivers||[]).forEach(dr => { teamOf[dr.name] = dr.team; });

    const cfg = pointsCfg(d);
    const tally = { fire: 0, ice: 0 };
    (race.results||[]).forEach((res, i) => {
        const name = typeof res === 'string' ? res : res && res.driver;
        if (!name) return;
        const pos = (typeof res === 'object' && res.pos != null) ? res.pos : (i + 1);
        if (String(pos).toUpperCase() === 'DNF') return;
        let earn = cfg.table[Number(pos) - 1] || 0;
        if (race.fastestLap === name) earn += cfg.fastestLap;
        if (race.dotdWinner === name) earn += cfg.dotd;
        const side = sideOf[teamOf[name]];
        if (side) tally[side] += earn;
    });
    return tally;
}

function renderFantasy() {
    const el = document.getElementById('fantasyContent');
    if (!el) return;

    if (!fviEnabled()) {
        el.innerHTML = `<div class="fvi-empty">
            <p><b>Coming next season.</b><br>
               Fire Vs Ice launches with the new season — GT3 and GT4 teams split
               across two sides, with every point they score counting towards
               their faction.</p>
          </div>`;
        return;
    }

    const s = fireIceStandings();
    const assigned = s.fire.teams.length + s.ice.teams.length;
    if (!assigned) {
        el.innerHTML = `<div class="fvi-empty">
            <p>No teams have been assigned a side yet. Set each GT3 and GT4 team to
               Fire or Ice in the admin and the battle starts here.</p>
          </div>`;
        return;
    }

    const total = s.fire.pts + s.ice.pts;
    const firePct = total ? (s.fire.pts / total) * 100 : 50;
    const lead = Math.abs(s.fire.pts - s.ice.pts);
    const leader = s.fire.pts === s.ice.pts ? null : (s.fire.pts > s.ice.pts ? 'fire' : 'ice');

    // Red = GT3, blue = GT4, matching how the sides are announced.
    const clsDot = c => `<span class="fvi-cls ${c.toLowerCase()}" title="${c}"></span>`;

    const sideColumn = key => {
        const side = SIDES[key];
        const data = s[key];
        const byCls = CLASSES.map(k => [CLASS_LABEL[k],
            data.teams.filter(t => t.cls === CLASS_LABEL[k])]);
        const group = (label, list) => !list.length ? '' : `
            <div class="fvi-group">${label} <span>${list.length}</span></div>
            ${list.map(t => `
              <div class="fvi-team">
                ${clsDot(t.cls)}
                <span class="fvi-team-name">${esc(t.name)}</span>
                <span class="fvi-team-pts">${t.pts}</span>
              </div>`).join('')}`;
        return `
          <div class="fvi-col ${key}">
            <div class="fvi-col-head">
              <span class="fvi-icon">${side.icon}</span>
              <span class="fvi-name">${side.label}</span>
              <span class="fvi-col-pts">${data.pts}</span>
            </div>
            <div class="fvi-split">
              ${CLASSES.map(k => `<span>${CLASS_LABEL[k]} <b>${
                  data.byClass[CLASS_LABEL[k]] || 0}</b></span>`).join('')}
            </div>
            ${data.teams.length
              ? byCls.map(([label, list]) => group(label, list)).join('')
              : `<p class="fvi-none">No teams on this side yet.</p>`}
          </div>`;
    };

    // Rounds from both classes, newest first.
    const rounds = [];
    CLASSES.forEach(k => {
        const d = (rawData && rawData[k]) || {};
        (d.races||[]).filter(r => (r.results||[]).length).forEach(r => {
            rounds.push({ race: r, cls: k.toUpperCase(), sw: roundSwing(r, d) });
        });
    });
    rounds.sort((a,b) => (a.race.round||0) - (b.race.round||0));

    const strip = rounds.map(({race, cls: c, sw}) => {
        const won = sw.fire === sw.ice ? 'draw' : (sw.fire > sw.ice ? 'fire' : 'ice');
        return `<div class="fvi-round ${won}" title="${esc(race.name||'')} (${c}): Fire ${sw.fire} – ${sw.ice} Ice">
            <span class="fvi-round-no">${c} R${race.round || '?'}</span>
            <span class="fvi-round-score">${sw.fire}–${sw.ice}</span>
          </div>`;
    }).join('');

    el.innerHTML = `
      <div class="fvi-board">
        <div class="fvi-score">
          <div class="fvi-score-side fire ${leader==='fire'?'winning':''}">
            <span class="fvi-icon">🔥</span>
            <span class="fvi-score-val">${s.fire.pts}</span>
            <span class="fvi-score-label">FIRE</span>
          </div>
          <div class="fvi-vs">VS</div>
          <div class="fvi-score-side ice ${leader==='ice'?'winning':''}">
            <span class="fvi-icon">❄️</span>
            <span class="fvi-score-val">${s.ice.pts}</span>
            <span class="fvi-score-label">ICE</span>
          </div>
        </div>
        <div class="fvi-bar">
          <div class="fvi-bar-fire" style="width:${firePct.toFixed(1)}%"></div>
          <div class="fvi-bar-ice" style="width:${(100-firePct).toFixed(1)}%"></div>
        </div>
        <p class="fvi-verdict">${
          !total ? 'No points scored yet — all square.'
          : leader === null ? 'Dead level.'
          : `<b class="${leader}">${SIDES[leader].label}</b> leads by <b>${lead}</b> point${lead===1?'':'s'}.`
        }</p>
        <p class="fvi-note">GT3 and GT4 points both count. Whichever side is ahead at
           the end of the season takes it.</p>
      </div>

      ${rounds.length ? `
      <div class="section-head"><h2>ROUND BY ROUND</h2></div>
      <div class="fvi-rounds">${strip}</div>` : ''}

      <div class="section-head"><h2>THE SIDES</h2></div>
      <div class="fvi-cols">
        ${sideColumn('fire')}
        ${sideColumn('ice')}
      </div>

      ${s.unassigned.length ? `
      <div class="section-head"><h2>UNASSIGNED</h2></div>
      <div class="fvi-unassigned">
        <p>These teams have no side yet, so their points count for neither:</p>
        ${s.unassigned.map(t => `<span class="fvi-chip">${clsDot(t.cls)}${esc(t.name)} · ${t.pts}</span>`).join('')}
      </div>` : ''}
    `;
}

async function loadDotd() {
    try {
        const r = await fetch(`${API_BASE}/api/dotd?class=${currentClass.toLowerCase()}`,
                              { cache: 'no-store' });
        const body = await r.json();
        if (body && body.ok) dotdData = body;
    } catch (e) {
        // Leave dotdData null — the page explains itself rather than
        // silently showing a tally of zero.
    }
    dotdLoaded = true;
}

/** Key a race the same way the Worker does, so tallies line up. */
function dotdRaceKey(race) { return String(race.round ?? race.name ?? ''); }

function renderDOTD() {
    const d = cls();
    const el = document.getElementById('dotdContent');
    if (!el) return;

    const races = (d.races || []).filter(r => r.results?.length).slice().reverse();
    if (!races.length) {
        el.innerHTML = '<p style="color:var(--muted);padding:2rem">No completed races yet.</p>';
        return;
    }

    if (!dotdLoaded) {
        el.innerHTML = '<p style="color:var(--muted);padding:2rem">Loading votes…</p>';
        loadDotd().then(() => { if (currentPage === 'dotd') renderDOTD(); });
        return;
    }

    const offline = !dotdData;

    el.innerHTML = (offline
        ? `<div class="dotd-offline">Voting is offline at the moment — the results below
             are still correct, but no new votes can be counted.</div>`
        : '') + races.map(race => {
        const key     = dotdRaceKey(race);
        const votes   = (dotdData && dotdData.races && dotdData.races[key]) || {};
        const myVote  = (dotdData && dotdData.myVotes && dotdData.myVotes[key]) || null;
        const total   = Object.values(votes).reduce((a, b) => a + b, 0);
        const winner  = race.dotdWinner ? resultName(race.dotdWinner, d.drivers) : null;

        // Once a vote is in, show the standings. Before that, keep them hidden
        // so the first few voters don't anchor everyone else.
        const reveal = Boolean(myVote) || Boolean(winner);
        const names  = (race.results || []).map(res => resultName(res, d.drivers)).filter(Boolean);

        return `
          <div class="dotd-race-block">
            <div class="dotd-race-header">
              <h2>${esc(race.name || '')} — Round ${esc(String(race.round || '?'))}</h2>
              <span class="dotd-date">${esc(fmtDate(race.date))}</span>
            </div>
            <div class="dotd-hint">${
                offline ? 'Voting unavailable'
              : myVote ? 'Thanks for voting — one vote each.'
              : 'Vote for your Driver of the Day'}</div>
            <div class="dotd-grid">
              ${names.map(name => {
                  const drv = (d.drivers || []).find(x => x.name === name);
                  const col = safeHex(colourFor(drv?.team, d.teams), '#888888');
                  const n   = votes[name] || 0;
                  const pct = total ? Math.round(n / total * 100) : 0;
                  const mine = myVote === name;
                  const won  = winner === name;
                  return `<div class="dotd-card${mine ? ' dotd-voted' : ''}${won ? ' dotd-winner' : ''}"
                               style="${mine ? `--tc:${col}` : ''}"
                               ${offline || myVote ? '' : `onclick="voteDOTD('${esc(name).replace(/'/g, "\\'")}')"`}
                               ${offline || myVote ? '' : 'role="button" tabindex="0"'}>
                    <div class="dotd-name">${esc(name)}</div>
                    <div class="dotd-team">${esc(drv?.team || '')}</div>
                    ${reveal ? `<div class="dotd-bar-wrap"><div class="dotd-bar" style="width:${pct}%;background:${col}"></div></div>
                      <div class="dotd-pct">${pct}%${n ? ` · ${n}` : ''}</div>` : ''}
                    ${mine ? '<div class="dotd-check">✓ YOUR VOTE</div>' : ''}
                    ${won && !mine ? '<div class="dotd-check">★ DRIVER OF THE DAY</div>' : ''}
                  </div>`;
              }).join('')}
            </div>
            ${reveal ? `<div class="dotd-total">${total} vote${total !== 1 ? 's' : ''}</div>` : ''}
          </div>`;
    }).join('');
}

async function voteDOTD(name) {
    if (dotdBusy) return;
    const d = cls();
    const race = (d.races || []).filter(r => r.results?.length).slice().reverse()
        .find(r => (r.results || []).some(res => resultName(res, d.drivers) === name));
    if (!race) return;

    dotdBusy = true;
    try {
        const r = await fetch(`${API_BASE}/api/dotd`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                class: currentClass.toLowerCase(),
                race: dotdRaceKey(race),
                driver: name,
            }),
        });
        const body = await r.json();
        if (body && body.ok) {
            // The response carries the fresh tally and whatever this person
            // had already voted for, so fold it straight in.
            dotdData = dotdData || { races: {}, myVotes: {} };
            dotdData.races = dotdData.races || {};
            dotdData.myVotes = dotdData.myVotes || {};
            dotdData.races[dotdRaceKey(race)] = body.votes || {};
            if (body.myVote) dotdData.myVotes[dotdRaceKey(race)] = body.myVote;
        } else if (body && body.error) {
            console.warn('DOTD vote rejected:', body.error);
        }
    } catch (e) {
        console.error('DOTD vote failed', e);
    }
    dotdBusy = false;
    renderDOTD();
}

// ── TRADING CARDS ────────────────────────────────────────
// The set is shown here; collecting happens in Discord, which is also the
// login — the site has no accounts and this did not seem worth adding them
// for.
//
// The ladder used to be copied out of worker/src/cards.js and kept in step
// by hand. It is now whatever the admin has set: /api/econ/public sends it
// and applyPublicRarities rebuilds these two. The five below are only the
// fallback for a first paint, before that fetch lands.
//
// TIER_ORDER is RAREST FIRST — the order things are listed in on the page.
// The Worker's RARITIES is the other way round. Worth remembering before
// comparing two rarities with indexOf.
let CARD_TIERS = {
    legendary: { label: 'LEGENDARY', colour: '#FFC400' },
    epic:      { label: 'EPIC',      colour: '#9C27B0' },
    rare:      { label: 'RARE',      colour: '#2196F3' },
    uncommon:  { label: 'UNCOMMON',  colour: '#4CAF50' },
    common:    { label: 'COMMON',    colour: '#9E9E9E' },
};
let TIER_ORDER = ['legendary', 'epic', 'rare', 'uncommon', 'common'];

/** Default pack odds, one weight per rarity, when a pack sets none. */
let HOUSE_ODDS = { common: 50, uncommon: 28, rare: 15, epic: 6, legendary: 1 };

/** Anything unknown still renders, in grey, rather than throwing. */
const tierOf = t => CARD_TIERS[t] || { label: String(t || '').toUpperCase() || 'UNKNOWN',
                                       colour: '#9E9E9E' };

function applyPublicRarities(rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    // The API sends them commonest first; the page lists them rarest first.
    const list = rows.slice().sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0));
    TIER_ORDER = list.map(r => String(r.id)).reverse();
    CARD_TIERS = {};
    HOUSE_ODDS = {};
    list.forEach(r => {
        CARD_TIERS[r.id] = { label: String(r.label || r.id).toUpperCase(),
                             colour: String(r.colour || '#9E9E9E') };
        HOUSE_ODDS[r.id] = Number(r.weight) || 0;
    });
}

function cardSetFor(d) {
    const drivers = d.drivers || [];
    const { pts } = calcStandings(d.races || [], drivers, d.teams || []);

    const extra = {};
    drivers.forEach(x => { extra[driverKey(x)] = { wins: 0, podiums: 0, starts: 0 }; });
    (d.races || []).forEach(r => (r.results || []).forEach((res, i) => {
        const k = resultKey(res, drivers);
        const e = extra[k];
        if (!e) return;
        e.starts++;
        const raw = (typeof res === 'object' && res.pos != null) ? res.pos : i + 1;
        if (String(raw).toUpperCase() === 'DNF') return;
        const pos = Number(raw);
        if (!Number.isFinite(pos)) return;
        if (pos === 1) e.wins++;
        if (pos <= 3) e.podiums++;
    }));

    const ranked = drivers.slice()
        .sort((a, b) => (pts[driverKey(b)] || 0) - (pts[driverKey(a)] || 0));

    return ranked.map((drv, i) => {
        const k = driverKey(drv);
        const e = extra[k] || { wins: 0, podiums: 0, starts: 0 };
        const p = pts[k] || 0;
        let rarity;
        if (i === 0 && p > 0)     rarity = 'legendary';
        else if (i <= 2 && p > 0) rarity = 'epic';
        else if (e.wins > 0)      rarity = 'epic';
        else if (e.podiums > 0)   rarity = 'rare';
        else if (p > 0)           rarity = 'uncommon';
        else                      rarity = 'common';
        return { drv, rarity, position: i + 1, points: p, ...e };
    });
}

/**
 * Cards an admin made in the panel. They live in the Worker's database
 * rather than the league bin, so the page fetches them once and re-renders.
 * No Worker, no custom cards, and the driver set still shows — this is a
 * bonus on top of the set, never a dependency of it.
 */
let customCards = null;          // null = not fetched yet, [] = none
let econPublic = null;

async function loadCustomCards() {
    if (customCards || !API_BASE) return;
    try {
        const res = await fetch(`${API_BASE.replace(/\/+$/, '')}/api/econ/public`);
        const body = await res.json();
        customCards = (body && body.cards) || [];
        econPublic = body || null;
        applyPublicRarities(body && body.rarities);
    } catch (e) {
        customCards = [];
    }
    // The section's id is 'cards'; there is no 'page-cards'. Getting this
    // wrong meant the custom cards and the shop never appeared, because the
    // first render runs before this fetch finishes and nothing re-ran it.
    if (document.getElementById('cards')?.classList.contains('active')) renderCards();
}

/** Custom cards, shaped like the driver entries above. */
function customFor() {
    return (customCards || []).map(c => ({
        drv: { name: c.name, team: c.subtitle || '', number: '',
               cardImage: c.image || '', photo: '', nationality: '' },
        rarity: TIER_ORDER.includes(c.rarity) ? c.rarity : 'rare',
        position: 0, points: 0, wins: 0, podiums: 0, starts: 0,
        custom: true, blurb: c.blurb || '',
    }));
}

/**
 * One set. Rarity is still earned inside a class — the GT4 leader is the
 * best in GT4, and ranking them against GT3 points would be comparing two
 * championships — so each class is rated on its own and then poured into
 * one list. This mirrors combinedSet() in worker/src/cards.js; the two must
 * agree or the page shows a different set from the one in the packs.
 */
function wholeSet() {
    const out = [];
    const seen = new Map();
    CLASSES.forEach(k => {
        const cd = rawData && rawData[k];
        if (!cd) return;
        cardSetFor(cd).forEach(c => {
            const id = driverKey(c.drv);
            const prev = seen.get(id);
            const card = { ...c, cls: k };
            if (!prev) { seen.set(id, card); out.push(card); return; }
            // Entered in both classes: one card, at the better rarity.
            // TIER_ORDER is rarest first, so the better rarity is the LOWER
            // index. This read `>`, which kept the worse of the two.
            if (TIER_ORDER.indexOf(card.rarity) < TIER_ORDER.indexOf(prev.rarity)) {
                Object.assign(prev, card);
            }
        });
    });
    return out.concat(customFor());
}

function renderCards() {
    const d = cls();
    const el = document.getElementById('cardsContent');
    if (!el) return;

    if (customCards === null) loadCustomCards();
    const set = wholeSet();
    if (!set.length) {
        el.innerHTML = '<p style="color:var(--muted);padding:2rem">No drivers yet.</p>';
        return;
    }

    const counts = {};
    set.forEach(c => { counts[c.rarity] = (counts[c.rarity] || 0) + 1; });

    const key = `<div class="tc-key">` + TIER_ORDER.filter(t => counts[t]).map(t =>
        `<span class="tc-chip" style="--tc:${tierOf(t).colour}">
           <i></i>${tierOf(t).label} <b>${counts[t]}</b></span>`).join('') + `</div>`;

    const how = `<div class="tc-how">
        <strong>${set.length} cards in the set — GT3 and GT4 together.</strong>
        Collect them in Discord — <code>/cards pack</code> for a free pack every 8 hours,
        <code>/shop</code> to buy more, <code>/cards collection</code> to see yours.
        Rarity comes from the season: the championship leader is Legendary, the
        championship podium and race winners are Epic, a race podium is Rare.
      </div>`;

    const grid = TIER_ORDER.filter(t => counts[t]).map(t => `
        <h2 class="tc-head" style="--tc:${tierOf(t).colour}">
          ${tierOf(t).label}<span>${counts[t]}</span>
        </h2>
        <div class="tc-grid">${
          set.filter(c => c.rarity === t).map(c => cardHTML(c, d)).join('')
        }</div>`).join('');

    // Intro and rarity key belong together — they both describe the set.
    // The shop is its own block, and the cards come last.
    el.innerHTML = how + key + shopHTML() + grid;
}

const money = n => Number(n || 0).toLocaleString('en-GB');

function fmtCooldown(min) {
    const m = Number(min) || 0;
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60), r = m % 60;
    return `${h}h${r ? ` ${r}m` : ''}`;
}

/**
 * The shop, as the site shows it.
 *
 * Buying happens in Discord — the site has no accounts to charge — so this
 * is the window: what is on sale, what is in each pack, the real odds, and
 * how to afford any of it. All of it comes from the Worker, so changing a
 * price in the admin panel changes this page too.
 */
function shopHTML() {
    if (!econPublic) return '';
    const packs = econPublic.packs || [];
    const jobs  = econPublic.jobs  || [];
    const cfg   = econPublic.settings || {};
    if (!packs.length && !jobs.length) return '';

    const coin = cfg.currency_emoji || '🪙';
    let sell = {};
    try { sell = JSON.parse(cfg.sell_values || '{}'); } catch (e) {}
    let prize = [];
    try { prize = JSON.parse(cfg.prize_table || '[]'); } catch (e) {}

    const packCards = packs.map(p => {
        let odds = null;
        try { odds = p.odds ? JSON.parse(p.odds) : null; } catch (e) {}
        const w = odds || HOUSE_ODDS;
        const total = TIER_ORDER.reduce((n, t) => n + (Number(w[t]) || 0), 0) || 1;
        const bar = TIER_ORDER.slice().reverse().filter(t => Number(w[t]) > 0).map(t =>
            `<i style="--tc:${tierOf(t).colour};flex:${Number(w[t])}"
                title="${tierOf(t).label} ${Math.round(Number(w[t]) / total * 100)}%"></i>`).join('');
        const odds_line = TIER_ORDER.slice().reverse().filter(t => Number(w[t]) > 0).map(t =>
            `<span style="color:${tierOf(t).colour}">${Math.round(Number(w[t]) / total * 100)}%</span>`
        ).join(' · ');
        return `<div class="shop-pack">
            <div class="shop-pack-top">
              <span class="shop-emoji">${esc(p.emoji || '🃏')}</span>
              <span class="shop-name">${esc(p.name)}</span>
              <span class="shop-price">${money(p.price)} ${coin}</span>
            </div>
            <p class="shop-blurb">${esc(p.blurb || '')}</p>
            <div class="shop-meta">${p.size} card${p.size !== 1 ? 's' : ''}${
              p.guarantee ? ` · ${tierOf(p.guarantee).label} or better guaranteed` : ''}</div>
            <div class="shop-bar">${bar}</div>
            <div class="shop-odds">${odds_line}</div>
            <code class="shop-cmd">/buy pack:${esc(p.id)}</code>
          </div>`;
    }).join('');

    const jobRows = jobs.map(j => `<tr>
        <td>${esc(j.emoji || '')} ${esc(j.name)}</td>
        <td class="num">${money(j.min_pay)}–${money(j.max_pay)}</td>
        <td class="num">every ${fmtCooldown(j.cooldown_min)}</td>
      </tr>`).join('');

    const sellRows = TIER_ORDER.slice().reverse().filter(t => sell[t] != null).map(t =>
        `<span class="tc-chip" style="--tc:${tierOf(t).colour}">
           <i></i>${tierOf(t).label} <b>${money(sell[t])}</b></span>`).join('');

    return `
      <h2 class="tc-head" style="--tc:var(--accent)">THE SHOP<span>${packs.length}</span></h2>
      <p class="tc-how">Packs are bought in Discord with <code>/shop</code> and
         <code>/buy</code>. Prices and odds below are live — they are whatever the
         league is actually running right now.</p>
      <div class="shop-grid">${packCards}</div>

      <h2 class="tc-head" style="--tc:var(--accent)">EARNING CREDITS</h2>
      <div class="shop-earn">
        <div>
          <h3>Work for it — <code>/work</code></h3>
          <table class="shop-table"><tbody>${jobRows}</tbody></table>
          <p class="shop-note">Once a day you can also claim <code>/daily</code> —
            ${money(cfg.daily_amount)} ${coin} plus ${money(cfg.daily_streak_bonus)} a day for
            a streak, up to ${esc(String(cfg.daily_streak_max || 7))} days.</p>
        </div>
        <div>
          <h3>Race for it</h3>
          <p class="shop-note">Finishing pays${prize.length
            ? ` from <b>${money(prize[0])}</b> ${coin} for a win down to
               <b>${money(prize[prize.length - 1])}</b>` : ''}, plus
            ${money(cfg.prize_fastest)} ${coin} for the fastest lap. Paid automatically when a
            result is published, to drivers with a Discord account linked.</p>
          <h3 style="margin-top:1.1rem">Sell your spares — <code>/sell</code></h3>
          <div class="tc-key">${sellRows}</div>
          <p class="shop-note">Your last copy of a card is never sold.</p>
        </div>
      </div>`;
}

function cardHTML(c, d) {
    const drv = c.drv;
    const tier = tierOf(c.rarity);
    const team = safeHex(colourFor(drv.team, d.teams), '#888888');
    const names = String(drv.name || '').trim().split(/\s+/);
    const initials = ((names[0] || '')[0] || '') + ((names[names.length - 1] || '')[0] || '');
    return `
      <div class="tc" style="--tc:${tier.colour};--team:${team}"
           onclick="navigate('drivers',{driverFocusId:'${esc(driverKey(drv))}'})"
           role="button" tabindex="0"
           onkeydown="if(event.key==='Enter')navigate('drivers',{driverFocusId:'${esc(driverKey(drv))}'})">
        <div class="tc-rar">${tier.label}</div>
        <div class="tc-media">
          ${(drv.cardImage || drv.photo)
            ? `<img src="${esc(drv.cardImage || drv.photo)}" alt="${esc(drv.name)}" loading="lazy" decoding="async">`
            : `<span class="tc-initials">${esc(initials.toUpperCase())}</span>`}
          ${drv.number ? `<span class="tc-num">${esc(String(drv.number))}</span>` : ''}
        </div>
        <div class="tc-name">${esc(drv.name)}</div>
        <div class="tc-team">${esc(drv.team || '—')}</div>
        <div class="tc-stats">
          <span><b>P${c.position}</b>POS</span>
          <span><b>${c.points}</b>PTS</span>
          <span><b>${c.wins}</b>WINS</span>
          <span><b>${c.podiums}</b>POD</span>
        </div>
      </div>`;
}

// ── STEWARDS' DECISIONS ──────────────────────────────────
// Hidden until there is something to show, so the nav doesn't carry an
// empty page around for the first half of a season.

// ── SIGNUP ───────────────────────────────────────────────
// Goes to the Worker and sits in a queue. Nothing here puts anyone on the
// grid; an admin reads it and decides.

async function submitSignup(e) {
    e.preventDefault();
    const form = e.target;
    const btn = document.getElementById('suSubmit');
    const st = document.getElementById('suStatus');
    if (!API_BASE) { st.textContent = 'Signups are not switched on yet.'; st.className = 'su-status err'; return; }

    const data = Object.fromEntries(new FormData(form).entries());
    btn.disabled = true;
    st.className = 'su-status';
    st.textContent = 'sending…';

    try {
        const res = await fetch(`${API_BASE.replace(/\/+$/, '')}/api/signup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ok) throw new Error(body.error || `something went wrong (${res.status})`);

        // Replace the form rather than clearing it — a cleared form looks
        // like it failed, and people send it again.
        form.outerHTML = `<div class="su-done">
            <strong>That's in.</strong><br>
            We'll message you on Discord. If you're not in the server yet, join it —
            that's where everything happens.
          </div>`;
    } catch (err) {
        btn.disabled = false;
        st.className = 'su-status err';
        st.textContent = err.message || 'Could not send that.';
    }
}

// ── RECORDS AND PAST SEASONS ─────────────────────────────
// Past seasons live on the Worker, not in the league file. The page adds
// the season still running to whatever is archived, which is the only way
// a "most wins" list means anything the year a record is broken.

let archiveSeasons = null;      // null = not fetched, [] = none

async function loadArchive() {
    if (archiveSeasons || !API_BASE) return;
    try {
        const res = await fetch(`${API_BASE.replace(/\/+$/, '')}/api/archive`);
        const body = await res.json();
        archiveSeasons = (body && body.seasons) || [];
    } catch (e) {
        archiveSeasons = [];
    }
    syncRecordsNav();
    if (document.getElementById('records')?.classList.contains('active')) renderRecords();
}

/** Hidden until there is something to show, like the Stewards page. */
function syncRecordsNav() {
    const li = document.getElementById('navRecords');
    if (!li) return;
    const scored = (cls().races || []).filter(r => (r.results || []).length).length;
    const past = (archiveSeasons || []).filter(a =>
        a.class === currentClass.toLowerCase()).length;
    li.style.display = (past || scored) ? '' : 'none';
}

// ─────────────────────────────────────────────────────────────────────────
// HEAD TO HEAD
//
// The listing on /api/archive carries only each season's summary, which is
// totals — it cannot answer "who finished ahead at Florida", because that
// needs the finishing order. The full records are in KV behind
// ?id=, so this fetches them, but only when somebody actually opens the
// comparison. Loading every season ever run to draw a page that mostly
// shows league tables would be paying for this feature on every visit.
// ─────────────────────────────────────────────────────────────────────────

let h2hFull = null;        // null = not fetched, [] = none, [...] = records
let h2hLoading = false;

async function loadH2H() {
    if (h2hFull || h2hLoading) return;
    h2hLoading = true;
    try {
        if (archiveSeasons === null) await loadArchive();
        const mine = (archiveSeasons || []).filter(a => a.class === currentClass.toLowerCase());
        const base = API_BASE.replace(/\/+$/, '');
        // Oldest first, so a streak counts back from the most recent race.
        const ordered = mine.slice().sort((a, b) => (a.ended_at || 0) - (b.ended_at || 0));
        const got = await Promise.all(ordered.map(async a => {
            try {
                const res = await fetch(`${base}/api/archive?id=${encodeURIComponent(a.id)}`);
                const rec = await res.json();
                return rec && rec.races ? { name: a.name, record: rec } : null;
            } catch (e) { return null; }
        }));
        h2hFull = got.filter(Boolean);
    } catch (e) {
        h2hFull = [];
    }
    h2hLoading = false;
    if (document.getElementById('drivers')?.classList.contains('active')) renderDrivers();
}

/** Every race that counts, oldest first, with the running season last. */
function h2hRows() {
    if (!window.h2h) return [];
    const past = (h2hFull || []).flatMap(s => window.h2h.flatten(s.record, s.name));
    const d = cls();
    const live = window.h2h.flatten(d, d.seasonName || 'This season');
    return past.concat(live);
}

function renderRecords() {
    const el = document.getElementById('recordsContent');
    if (!el) return;
    if (archiveSeasons === null) { loadArchive(); }

    const d = cls();
    const klass = currentClass.toLowerCase();
    const live = window.seasonSummary
        ? window.seasonSummary(d, d.seasonName || 'This season')
        : null;

    const past = (archiveSeasons || [])
        .filter(a => a.class === klass && a.summary && a.summary.drivers)
        .map(a => a.summary);

    // The running season counts too, otherwise the records are always a
    // year out of date and a record broken today does not show until the
    // season ends.
    const all = live && live.rounds ? past.concat([live]) : past;
    if (!all.length) {
        el.innerHTML = '<p class="dp-empty" style="padding:2rem">No seasons have been run yet.</p>';
        return;
    }

    const rec = window.seasonRecords(all);

    const board = (title, rows, unit) => {
        if (!rows.length) return '';
        return `<div class="rec-board">
            <h3>${esc(title)}</h3>
            <ol class="rec-list">${rows.map((r, i) => `
              <li${i === 0 ? ' class="first"' : ''}>
                <span class="rec-rank">${i + 1}</span>
                <span class="rec-name">${esc(r.name)}</span>
                <span class="rec-val">${r.value}${unit ? `<i>${esc(unit)}</i>` : ''}</span>
              </li>`).join('')}</ol>
          </div>`;
    };

    const champs = rec.champions.length ? `
      <div class="section-head"><h2>CHAMPIONS</h2></div>
      <div class="table-container">
        <table class="rp-table">
          <thead><tr><th>SEASON</th><th>CHAMPION</th><th class="rp-hide">TEAM</th><th>ROUNDS</th><th>PTS</th></tr></thead>
          <tbody>${rec.champions.map(c => `<tr>
            <td><b>${esc(c.season)}</b></td>
            <td>${esc(c.driver)}</td>
            <td class="rp-hide">${esc(c.team || '—')}</td>
            <td>${c.rounds}</td>
            <td>${c.points}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>` : '';

    const totals = rec.career.slice()
        .sort((a, b) => b.points - a.points || b.wins - a.wins)
        .slice(0, 30);

    el.innerHTML = `
      <!-- The season's own name used to be dropped into the middle of this
           sentence, which produced "0 finished and This season still
           running". The name is in the table below anyway. -->
      <p class="tc-how"><strong>${all.length} season${all.length !== 1 ? 's' : ''}</strong>
         counted — ${past.length} finished${live && live.rounds
           ? `, plus the one still running` : ''}.</p>

      ${champs}

      <div class="section-head"><h2>ALL TIME</h2></div>
      <div class="rec-grid">
        ${board('Titles', rec.titles)}
        ${board('Wins', rec.wins)}
        ${board('Podiums', rec.podiums)}
        ${board('Points', rec.points)}
        ${board('Starts', rec.starts)}
        ${board('Fastest laps', rec.fastestLaps)}
      </div>

      <div class="section-head"><h2>CAREER TOTALS</h2></div>
      <div class="table-container">
        <table class="rp-table">
          <thead><tr><th>DRIVER</th><th class="rp-hide">TEAM</th><th>S</th><th>STARTS</th>
            <th>WINS</th><th class="rp-hide">PODIUMS</th><th>PTS</th></tr></thead>
          <tbody>${totals.map(c => `<tr>
            <td><b>${esc(c.name)}</b>${c.titles ? ` <span class="rec-star" title="${c.titles} title${c.titles !== 1 ? 's' : ''}">${'★'.repeat(Math.min(c.titles, 5))}</span>` : ''}</td>
            <td class="rp-hide">${esc(c.team || '—')}</td>
            <td>${c.seasons}</td>
            <td>${c.races}</td>
            <td>${c.wins}</td>
            <td class="rp-hide">${c.podiums}</td>
            <td>${c.points}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>`;
}

function syncStewardsNav() {
    const li = document.getElementById('navStewards');
    if (!li) return;
    const any = CLASSES.some(k => ((rawData && rawData[k] && rawData[k].stewards) || []).length);
    li.style.display = any ? '' : 'none';
}

/** Harsher penalties read as more serious at a glance. */
function penaltyClass(p) {
    const t = String(p || '').toLowerCase();
    if (/disqualif/.test(t))                  return 'dq';
    if (/no further action/.test(t))          return 'nfa';
    if (/warning/.test(t))                    return 'warn';
    return 'pen';
}

function renderStewards() {
    const d = cls();
    const el = document.getElementById('stewardsContent');
    if (!el) return;

    const list = (d.stewards || []).slice();
    if (!list.length) {
        el.innerHTML = `<div class="news-empty">
            <div class="news-empty-icon">⚖️</div>
            <p>No decisions this season.</p>
            <p class="lv-note">Clean racing, or a quiet stewards' room.</p>
          </div>`;
        return;
    }

    // Newest round first, and newest decision first inside a round.
    list.sort((a, b) => (Number(b.round) || 0) - (Number(a.round) || 0) || (b.at || 0) - (a.at || 0));

    const races = d.races || [];
    const raceName = rnd => (races.find(r => String(r.round) === String(rnd)) || {}).name || '';

    let lastRound = null;
    el.innerHTML = `<div class="stw-list">` + list.map(dec => {
        const drv = (d.drivers || []).find(x => (x.id || x.name) === dec.driverId);
        const name = drv ? drv.name : (dec.driverId || 'Unknown');
        const col = safeHex(colourFor(drv?.team, d.teams), '#888888');
        const head = String(dec.round) !== String(lastRound)
            ? `<div class="stw-round">ROUND ${esc(String(dec.round || '?'))}${
                 raceName(dec.round) ? ` — ${esc(raceName(dec.round))}` : ''}</div>` : '';
        lastRound = dec.round;
        return head + `
          <div class="stw-card">
            <span class="stw-bar" style="background:${col}"></span>
            <div class="stw-body">
              <div class="stw-top">
                <span class="stw-driver">${esc(name)}</span>
                <span class="stw-pen stw-${penaltyClass(dec.penalty)}">${esc(dec.penalty || '')}</span>
              </div>
              <div class="stw-reason">${esc(dec.reason || '')}</div>
              ${dec.incident ? `<div class="stw-inc">${esc(dec.incident)}</div>` : ''}
            </div>
          </div>`;
    }).join('') + `</div>`;
}

// ── LIVE TIMING ───────────────────────────────────────────
// Race control (admin) pushes the session to the Worker; this reads it back.
// The nav entry and the home banner only appear while a session is open, so
// the page is invisible the rest of the season.

const LIVE_LABELS = {
    formation: 'FORMATION LAP',
    green:     'GREEN FLAG',
    sc:        'SAFETY CAR',
    vsc:       'VIRTUAL SAFETY CAR',
    red:       'RED FLAG',
    chequered: 'CHEQUERED FLAG',
    finished:  'RACE FINISHED',
};

// Quali has no formation lap and no safety car; the track is simply open,
// then it isn't.
const QUALI_LABELS = {
    green:     'TRACK OPEN',
    red:       'SESSION STOPPED',
    chequered: 'SESSION OVER',
    finished:  'QUALIFYING COMPLETE',
};

function liveIsQuali() { return liveState && liveState.mode === 'quali'; }

function liveLabel(status) {
    return (liveIsQuali() ? QUALI_LABELS[status] : LIVE_LABELS[status]) || '';
}

/** "1:42.391", "42.391" or "1:42" ms. Anything else null. */
function lapMs(v) {
    const m = /^(?:(\d+):)?(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(String(v || '').trim());
    if (!m) return null;
    return (+(m[1] || 0)) * 60000 + (+m[2]) * 1000 + (+((m[3] || '0').padEnd(3, '0')));
}

/** Fastest lap set so far, for the gap-to-pole column. */
function poleMs(rows) {
    const t = (rows || []).map(r => lapMs(r.lap)).filter(v => v != null);
    return t.length ? Math.min(...t) : null;
}

function liveNow() { return Date.now() + liveSkew; }

function liveIsOn() {
    return Boolean(liveState && liveState.status && liveState.status !== 'idle');
}

/** Hide the nav entry unless a session is actually running. */
function syncLiveNav() {
    const link = document.querySelector('.nav-link[data-page="live"]');
    if (!link) return;
    const li = link.closest('li') || link;
    li.style.display = liveIsOn() ? '' : 'none';
}

function liveClock(ms) {
    if (ms == null || isNaN(ms)) return '';
    const neg = ms < 0;
    const t = Math.floor(Math.abs(ms) / 1000);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    const p = n => String(n).padStart(2, '0');
    return (neg ? '-' : '') + (h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`);
}

/**
 * Time left in the race, or the full duration before lights out. With no
 * length set it counts up instead — race control can start a clock without
 * committing to a finish time, and a rising clock beats no clock at all.
 */
function liveRaceClock() {
    const s = liveState;
    if (!s.lightsOut) return '';
    const dur = (s.durationMin || 0) * 60000;
    if (liveNow() < s.lightsOut) return dur ? liveClock(dur) : '';
    if (!dur) return liveClock(liveNow() - s.lightsOut);
    return liveClock(Math.max(0, s.lightsOut + dur - liveNow()));
}

/** A strip on the home page that doubles as the way in to the live page. */
function renderLiveBanner() {
    const el = document.getElementById('liveBanner');
    if (!el) return;
    if (!liveIsOn()) { el.innerHTML = ''; return; }
    const s = liveState;
    const label = liveLabel(s.status);
    el.innerHTML = `
      <div class="lv-banner lv-${esc(s.status)}" data-page="live">
        <span class="lv-dot" data-page="live"></span>
        <span class="lv-bl" data-page="live">${liveIsQuali() ? 'QUALIFYING' : 'LIVE NOW'}</span>
        <span class="lv-bn" data-page="live">${esc(s.raceName || 'Race in progress')}</span>
        <span class="lv-bs" data-page="live">${esc(label)}</span>
        <span class="lv-bgo" data-page="live">WATCH TIMING</span>
      </div>`;
}

function renderLive() {
    const el = document.getElementById('liveContent');
    if (!el) return;

    // The clock ticks every second. Rewriting the whole page that often made
    // the tower flicker and killed text selection, so everything except the
    // clock is rebuilt only when the session state has actually changed.
    const sig = liveIsOn()
        ? JSON.stringify([liveState.status, liveState.mode, liveState.round, liveState.raceName,
                          liveState.track, liveState.message, liveState.running])
        : 'idle';
    if (sig === liveSig) { updateLiveClock(); return; }
    liveSig = sig;

    if (!liveIsOn()) {
        el.innerHTML = `
          <div class="news-empty">
            <div class="news-empty-icon">🏁</div>
            <p>No session running right now.</p>
            <p class="lv-note">This page comes alive on race day, the moment race
               control opens the session.</p>
          </div>`;
        return;
    }

    const s     = liveState;
    const quali = liveIsQuali();
    const label = liveLabel(s.status);
    const pre   = Boolean(s.lightsOut) && liveNow() < s.lightsOut;
    const rows  = Array.isArray(s.running) ? s.running : [];
    const pole  = quali ? poleMs(rows) : null;

    let pos = 0;
    const tower = rows.map(r => {
        if (!r.out && !r.dsq) pos++;
        const cls = (r.out || r.dsq) ? 'out' : (pos <= 3 ? 'p' + pos : '');
        // A penalty people cannot see is a note. It sits next to the name.
        const pen = r.dsq ? '' : (Number(r.pen) > 0
            ? `<span class="lv-pen" title="${esc(r.penNote || 'Time penalty')}">+${
                 Number.isInteger(Number(r.pen)) ? Number(r.pen) : Number(r.pen).toFixed(1)}s</span>`
            : '');
        const num = String(r.number || '').trim();
        let timeCells;
        if (quali) {
            const t = lapMs(r.lap);
            const delta = (t == null || pole == null) ? ''
                : (t === pole ? 'POLE' : '+' + ((t - pole) / 1000).toFixed(3));
            timeCells = `<span class="lv-lap">${esc(r.lap || '')}</span>
                         <span class="lv-gap${t === pole && t != null ? ' pole' : ''}">${esc(delta)}</span>`;
        } else {
            timeCells = `<span class="lv-gap">${esc(r.gap || '')}</span>`;
        }
        return `
          <div class="lv-row ${cls}">
            <span class="lv-pos">${r.dsq ? 'DSQ' : r.out ? 'OUT' : pos}</span>
            <span class="lv-bar" style="background:${esc(safeHex(r.colour, '#888888'))}"></span>
            <span class="lv-num">${num ? '#' + esc(num) : ''}</span>
            <span class="lv-name">${esc(r.name || '')}${pen}</span>
            <span class="lv-team">${esc(r.team || '')}</span>
            ${timeCells}
          </div>`;
    }).join('');

    const head = `
      <div class="lv-head lv-${esc(s.status)}">
        <div class="lv-hl">
          <span class="lv-dot"></span>
          <span class="lv-round">ROUND ${esc(String(s.round ?? '?'))}</span>
          ${quali ? '<span class="lv-sess">QUALIFYING</span>' : ''}
          <span class="lv-race">${esc(s.raceName || '')}</span>
          ${s.track ? `<span class="lv-track">${esc(s.track)}</span>` : ''}
        </div>
        <div class="lv-hr">
          ${label ? `<span class="lv-flag">${esc(label)}</span>` : ''}
          ${pre
            ? `<span class="lv-clock">${quali ? 'STARTS IN' : 'LIGHTS OUT IN'} ${liveClock(s.lightsOut - liveNow())}</span>`
            : (liveRaceClock() ? `<span class="lv-clock">${liveRaceClock()}</span>` : '')}
        </div>
      </div>`;

    const msg = (s.message || '').trim()
        ? `<div class="lv-msg"><span>RACE CONTROL</span>${esc(s.message.trim())}</div>`
        : '';

    el.innerHTML = head + msg + (rows.length
        ? `<div class="lv-tower${quali ? ' is-quali' : ''}">
             <div class="lv-row lv-thead">
               <span class="lv-pos">POS</span><span class="lv-bar"></span>
               <span class="lv-num">NO</span><span class="lv-name">DRIVER</span>
               <span class="lv-team">TEAM</span>
               ${quali ? '<span class="lv-lap">LAP</span><span class="lv-gap">GAP TO POLE</span>'
                       : '<span class="lv-gap">GAP</span>'}
             </div>
             ${tower}
           </div>`
        : `<p class="lv-note">Race control hasn't published a running order yet.</p>`);
}

/** The one bit that really does change every second. */
function updateLiveClock() {
    const el = document.querySelector('#liveContent .lv-clock');
    if (!el) return;
    const s = liveState;
    const pre = Boolean(s.lightsOut) && liveNow() < s.lightsOut;
    el.textContent = pre
        ? `${liveIsQuali() ? 'STARTS IN' : 'LIGHTS OUT IN'} ${liveClock(s.lightsOut - liveNow())}`
        : liveRaceClock();
}

/** Repaints the live clocks without touching the rest of the page. */
function tickLive() {
    if (!liveIsOn()) return;
    if (currentPage === 'live') renderLive();
}

async function pollLive() {
    const wasOn = liveIsOn();
    try {
        const r = await fetch(`${API_BASE}/api/live`, { cache: 'no-store' });
        const body = await r.json();
        if (body && body.ok) {
            if (body.now) liveSkew = body.now - Date.now();
            liveState = body;
        }
    } catch (e) {
        // Keep the last good state rather than blanking a live page.
    }

    try {
        syncLiveNav();
        renderLiveBanner();
        if (currentPage === 'live') renderLive();
        // Someone sitting on the live page when the session ends shouldn't be
        // stranded on a page that has just left the nav.
        if (wasOn && !liveIsOn() && currentPage === 'live') navigate('home');
    } catch (e) { console.error('live render failed', e); }

    // Hard while a session is open, barely at all otherwise — a tab left
    // open for days would otherwise eat the Worker's request budget.
    clearTimeout(livePollTimer);
    livePollTimer = setTimeout(pollLive, liveIsOn() ? 3000 : 60000);
}

// ── MODAL ─────────────────────────────────────────────────
function closeModal() {
    document.getElementById('modal')?.classList.add('hidden');
}

// ── LIGHTS OUT INTRO ──────────────────────────────────────
function killIntro(el) {
    if (!el) return;
    el.classList.add('hidden');
    el.style.display = 'none';
}

function lightsOut() {
    const el = document.getElementById('lightsOut');
    if (!el) return;

    // Failsafe: no matter what happens below (JS error, storage throw,
    // slow network), the overlay is gone after 3s. It must never be able
    // to sit on top of the page forever.
    setTimeout(() => killIntro(el), 3000);

    // styles.css now loads without blocking first paint, which means the
    // overlay can be on screen before the rest of the page has any styling
    // at all. Lifting it then would show a flash of unstyled content, so
    // every path that lifts it waits for the sheet. whenCss fires straight
    // away once it has landed, and the 3s failsafe above is deliberately
    // not gated — a sheet that never arrives must not strand the page.
    const lift = fn => (window.whenCss ? window.whenCss(fn) : fn());

    let alreadyPlayed = false;
    try { alreadyPlayed = !!sessionStorage.getItem('fge_lit'); } catch(e) {}

    // Intro already played this session (eg. a refresh) — drop the overlay now.
    if (alreadyPlayed) { lift(() => killIntro(el)); return; }

    // Marked as played when it HAS played, not when it starts. Setting the
    // flag up front means anything that reloads the page mid-intro — a
    // service worker taking over, a dropped connection, the reader hitting
    // refresh — leaves a flag claiming an intro that nobody saw.
    setTimeout(() => lift(() => {
        try { sessionStorage.setItem('fge_lit','1'); } catch(e) {}
        el.classList.add('hidden');
        setTimeout(() => { el.style.display = 'none'; }, 400);
    }), 1400);
}

// ── PWA INSTALL ───────────────────────────────────────────
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredPrompt = e;
    const banner = document.getElementById('installBanner');
    if (banner) banner.style.display = 'flex';
});

function installPWA() {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    deferredPrompt.userChoice.then(() => {
        deferredPrompt = null;
        const banner = document.getElementById('installBanner');
        if (banner) banner.style.display = 'none';
    });
}

function dismissInstall() {
    const banner = document.getElementById('installBanner');
    if (banner) banner.style.display = 'none';
    try { localStorage.setItem('fge_install_dismissed', '1'); } catch(e) {}
}

// ── CHRISTMAS ─────────────────────────────────────────────
/**
 * On through December and the first days of January, then gone.
 *
 * Date-gated rather than a flag someone has to remember to turn off,
 * because the person who puts the decorations up in December is never
 * the person thinking about them in February.
 *
 * The manual choice is remembered against the season it was made in, so
 * turning the lights off this year does not leave them off next year —
 * a permanent "off" nobody remembers setting is the same bug in the
 * other direction.
 */
const XMAS_KEY = 'fge_xmas';

function xmasSeason(now = new Date()) {
    const m = now.getMonth(), d = now.getDate();
    if (m === 11) return now.getFullYear();          // December
    if (m === 0 && d <= 2) return now.getFullYear() - 1;  // the first two days of January
    return null;
}

function xmasOn() {
    const season = xmasSeason();
    if (season === null) return false;
    try {
        const saved = JSON.parse(localStorage.getItem(XMAS_KEY) || 'null');
        if (saved && saved.season === season) return !!saved.on;
    } catch (e) { /* storage can be off; the season decides */ }
    return true;
}

const XMAS_BULBS = ['var(--class-color)', 'var(--pine)', 'var(--gold)', 'var(--ice)', '#FFFFFF'];

function applyXmas(on) {
    document.body.classList.toggle('xmas', on);

    const strip = document.getElementById('xmasLights');
    if (strip) {
        strip.innerHTML = '';
        if (on) {
            // One bulb per ~54px of viewport, so the string looks the same
            // density on a phone as on a desktop instead of bunching up.
            const n = Math.max(8, Math.min(34, Math.round(window.innerWidth / 54)));
            const frag = document.createDocumentFragment();
            for (let i = 0; i < n; i++) {
                const b = document.createElement('span');
                b.className = 'xbulb';
                b.style.setProperty('--c', XMAS_BULBS[i % XMAS_BULBS.length]);
                // Out of step with each other, or the whole string blinks
                // as one and reads as a warning light.
                b.style.setProperty('--d', (i % 7) * 0.42 + 's');
                frag.appendChild(b);
            }
            strip.appendChild(frag);
        }
    }

    const btn = document.getElementById('xmasToggle');
    if (btn) {
        btn.textContent = on ? 'Christmas lights: on' : 'Christmas lights: off';
        btn.setAttribute('aria-pressed', String(on));
    }

    if (on) startSnow(); else stopSnow();
}

function toggleXmas() {
    const season = xmasSeason();
    const on = !document.body.classList.contains('xmas');
    if (season !== null) {
        try { localStorage.setItem(XMAS_KEY, JSON.stringify({ season, on })); } catch (e) {}
    }
    applyXmas(on);
}

/* ── snow ──
   A canvas rather than a few hundred elements: the flakes move every
   frame, and moving DOM nodes every frame is how a page starts dropping
   them. Small and faint on purpose — it falls in front of the page, so
   anything heavier would be sitting on top of a classification. */
let snowRAF = null, snowFlakes = [], snowCanvas = null, snowCtx = null;

function snowSize() {
    if (!snowCanvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    snowCanvas.width = Math.floor(window.innerWidth * dpr);
    snowCanvas.height = Math.floor(window.innerHeight * dpr);
    snowCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function startSnow() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (snowRAF) return;
    snowCanvas = document.getElementById('snow');
    if (!snowCanvas) return;
    snowCtx = snowCanvas.getContext('2d');
    snowSize();

    const w = window.innerWidth, h = window.innerHeight;
    const n = Math.max(30, Math.min(90, Math.round(w / 20)));
    snowFlakes = Array.from({ length: n }, () => ({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 0.6 + Math.random() * 1.6,
        vy: 0.22 + Math.random() * 0.62,
        drift: (Math.random() - 0.5) * 0.35,
        phase: Math.random() * Math.PI * 2,
        a: 0.25 + Math.random() * 0.45,
    }));

    let last = performance.now();
    const frame = now => {
        // Scaled by real elapsed time, so the fall does not speed up on a
        // 120Hz screen or crawl after the tab has been in the background.
        const dt = Math.min(64, now - last) / 16.67;
        last = now;
        const W = window.innerWidth, H = window.innerHeight;
        snowCtx.clearRect(0, 0, W, H);
        snowCtx.fillStyle = '#FFFFFF';
        for (const f of snowFlakes) {
            f.y += f.vy * dt;
            f.phase += 0.012 * dt;
            f.x += (f.drift + Math.sin(f.phase) * 0.22) * dt;
            if (f.y - f.r > H) { f.y = -f.r; f.x = Math.random() * W; }
            if (f.x < -8) f.x = W + 8; else if (f.x > W + 8) f.x = -8;
            snowCtx.globalAlpha = f.a;
            snowCtx.beginPath();
            snowCtx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
            snowCtx.fill();
        }
        snowCtx.globalAlpha = 1;
        snowRAF = requestAnimationFrame(frame);
    };
    snowRAF = requestAnimationFrame(frame);
    window.addEventListener('resize', snowSize);
}

function stopSnow() {
    if (snowRAF) { cancelAnimationFrame(snowRAF); snowRAF = null; }
    window.removeEventListener('resize', snowSize);
    if (snowCtx) snowCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
}

// A hidden tab should not be drawing snow nobody is looking at.
document.addEventListener('visibilitychange', () => {
    if (!document.body.classList.contains('xmas')) return;
    if (document.hidden) stopSnow(); else startSnow();
});

// ── COUNTDOWN TICK ────────────────────────────────────────
function startCountdownTick() {
    setInterval(() => {
        try { tickLive(); } catch(e) {}
        if (currentPage !== 'home') return;
        // Re-render through renderCountdown so the tick and the initial paint
        // can never drift apart in markup or race selection.
        renderCountdown(cls());
    }, 1000);
}

// ── INIT ──────────────────────────────────────────────────
/**
 * Maintenance screen.
 *
 * The switch lives in the Worker rather than in this file, so turning it on
 * and off is the admin panel rather than a deploy. It is checked without
 * blocking the rest of the boot: the page loads as normal and the screen
 * drops over the top a moment later, which is the right way round — a
 * Worker that is down should never be able to hide the site.
 */
async function checkMaintenance() {
    if (!API_BASE) return;
    const el = document.getElementById('maintScreen');
    if (!el) return;
    try {
        const res = await fetch(`${API_BASE.replace(/\/+$/, '')}/api/econ/public`,
                                { cache: 'no-store' });
        const body = await res.json();
        const cfg = (body && body.settings) || {};
        if (String(cfg.maintenance) !== '1') return;

        // The heading stays "WE'RE WORKING ON IT". maintenance_title is the
        // bot's, where a blunt ERROR is the right answer to a command that
        // will not run; on the site it would read as something broken
        // rather than something being worked on.
        if (cfg.maintenance_message) {
            document.getElementById('maintMsg').textContent = cfg.maintenance_message;
        }
        el.hidden = false;
        // Nothing behind it should scroll or be reachable by tab.
        document.body.style.overflow = 'hidden';
        document.querySelectorAll('body > *:not(#maintScreen)')
            .forEach(n => n.setAttribute('inert', ''));
    } catch (e) {
        // Unreachable Worker means the site carries on, which is correct.
    }
}

async function init() {
    lightsOut();
    checkMaintenance();

    // Full-screen nav overlay toggle
    document.getElementById('navToggle')?.addEventListener('click', () => {
        const overlay = document.getElementById('navOverlay');
        const toggle = document.getElementById('navToggle');
        const isOpen = overlay?.classList.contains('open');
        if (isOpen) { closeNav(); } else { overlay?.classList.add('open'); toggle?.classList.add('open'); }
    });

    // Modal backdrop close
    document.getElementById('modal')?.addEventListener('click', e => {
        if (e.target.id === 'modal') closeModal();
    });

    // Standings DRIVERS/TEAMS tabs — these had no listener at all
    document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
            standingsTab = btn.getAttribute('data-tab');
            document.querySelectorAll('.tab-btn[data-tab]').forEach(b =>
                b.classList.toggle('active', b === btn));
            renderStandings();
        });
    });

    // data-page links (banners, "view full standings", etc.)
    document.addEventListener('click', e => {
        const t = e.target.closest('[data-page]');
        if (!t || t.classList.contains('nav-link')) return;
        e.preventDefault();
        navigate(t.getAttribute('data-page'));
    });

    // Init class switcher UI — apply the saved class colour on first paint
    CLASSES.forEach(k => document.body.classList.toggle(
        `${k}-mode`, classKey(currentClass) === k));
    applyClassCar(currentClass);
    applyThemeColor(currentClass);
    document.getElementById('csGT3')?.classList.toggle('active', currentClass === 'GT3');
    document.getElementById('csGT4')?.classList.toggle('active', currentClass === 'GT4');

    // Hide install banner if dismissed
    try {
        if (localStorage.getItem('fge_install_dismissed')) {
            const b = document.getElementById('installBanner');
            if (b) b.style.display = 'none';
        }
    } catch(e) {}

    // Check PWA already installed. Guarded: everything below depends on init
    // getting this far, and this is the sort of line that throws in an
    // embedded or stripped-down webview.
    try {
        if (window.matchMedia?.('(display-mode: standalone)')?.matches) {
            const b = document.getElementById('installBanner');
            if (b) b.style.display = 'none';
        }
    } catch(e) {}

    // A failed fetch must not stop the page from rendering
    try { await fetchData(); } catch(e) { console.error('fetchData failed', e); }
    try { syncFviNav(); } catch(e) {}
    try { syncStewardsNav(); } catch(e) {}
    // Where the address bar says, not always home. Falls back to home if
    // routing throws, so a bad path can never leave a blank page.
    try { startRouting(); }
    catch (e) {
        console.error('routing failed', e);
        try { navigate('home'); } catch (e2) { console.error('navigate failed', e2); }
    }
    try { startCountdownTick(); } catch(e) {}
    try { applyXmas(xmasOn()); } catch(e) { console.error('xmas', e); }
    try { pollLive(); } catch(e) {}

    // Register service worker
    if ('serviceWorker' in navigator) {
        // updateViaCache:'none' stops the browser serving sw.js itself from
        // its HTTP cache, which is how a worker gets stuck for days. Combined
        // with an explicit update() check, a deploy reaches people promptly.
        navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
            .then(reg => {
                reg.update().catch(()=>{});
                // When a new worker takes over, reload once so the page isn't
                // left running a half-old set of assets.
                //
                // Except on a first visit. With no controller yet, this
                // registration IS the install: the worker claims the page,
                // controllerchange fires, and the page reloads seconds after
                // someone arrived — for no gain, because the markup on screen
                // is the markup the new worker would serve anyway. It also ate
                // the intro, which is marked as played before it finishes, so
                // the reload landed on a flag saying the car had already
                // driven past. A visitor's first ever load was the one that
                // never got to see it.
                const hadController = !!navigator.serviceWorker.controller;
                let reloaded = false;
                navigator.serviceWorker.addEventListener('controllerchange', () => {
                    if (!hadController || reloaded) return;
                    reloaded = true;
                    window.location.reload();
                });
            })
            .catch(()=>{});
    }
}

document.addEventListener('DOMContentLoaded', init);
