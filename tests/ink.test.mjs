/**
 * inkOn(): the letter on a team's crest has to be readable on it.
 *
 * Team colours are typed in by an admin, so the function has to hold for
 * any colour, not just the ones in the league today. A first version used
 * a luminance cutoff picked by eye and put five of the site's own palette
 * colours below 4.5:1 — white letters on pale blue, on orange, on cyan.
 *
 * So this does not test the implementation, it tests the promise: of black
 * and white, return whichever actually reads better on the colour. That is
 * checked against a sweep of the whole sRGB cube rather than a handful of
 * examples, because the colours that break it are mid-tones nobody thinks
 * to try.
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const at = f => new URL('../' + f, import.meta.url);
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };

const html = readFileSync(at('index.html'), 'utf8').replace(
    '<script src="app.js" defer></script>',
    '<script>' + readFileSync(at('app.js'), 'utf8').split('<' + '/script>').join('<\\/script>') + '</script>');
const dom = new JSDOM(html, {
    url: 'https://fp-league.github.io/FGE/',
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(w) {
        w.fetch = async () => ({ ok: true, json: async () => ({ record: {} }) });
        w.scrollTo = () => {};
        w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {} });
    },
});
const w = dom.window;
await new Promise(r => w.addEventListener('load', r));
for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));

const WHITE = '#FFFFFF', DARK = '#121214';
const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const lum = h => 0.2126 * lin(parseInt(h.slice(1, 3), 16))
               + 0.7152 * lin(parseInt(h.slice(3, 5), 16))
               + 0.0722 * lin(parseInt(h.slice(5, 7), 16));
const ratio = (a, b) => {
    const x = lum(a), y = lum(b), hi = Math.max(x, y), lo = Math.min(x, y);
    return (hi + 0.05) / (lo + 0.05);
};
const hex = (r, g, b) => '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
const inkOn = c => w.eval(`inkOn(${JSON.stringify(c)})`);

ok('the function is on the page', typeof w.inkOn === 'function');

// ── it returns one of the two inks, and the better one ──
{
    let wrong = 0, worst = Infinity, worstAt = '', notAnInk = 0;
    for (let r = 0; r < 256; r += 7)
        for (let g = 0; g < 256; g += 7)
            for (let b = 0; b < 256; b += 7) {
                const c = hex(r, g, b);
                const got = inkOn(c);
                if (got !== WHITE && got !== DARK) { notAnInk++; continue; }
                const best = Math.max(ratio(WHITE, c), ratio(DARK, c));
                const mine = ratio(got, c);
                // Equal within rounding counts as right: at the crossover
                // the two are the same and either answer is correct.
                if (mine < best - 1e-9) wrong++;
                if (mine < worst) { worst = mine; worstAt = c; }
            }
    ok('always returns black or white', notAnInk === 0, notAnInk + ' other values');
    ok('always the better of the two', wrong === 0, wrong + ' colours got the worse ink');
    // The crest letter is set as large text, where the bar is 3:1.
    ok('clears 3:1 on every colour in the cube', worst >= 3,
       `worst ${worst.toFixed(2)}:1 at ${worstAt}`);
    console.log(`  (worst case across the cube: ${worst.toFixed(2)}:1 at ${worstAt})`);
}

// ── the palette the site actually ships ──
{
    const palette = ['#E8192C', '#7FB2FF', '#FFD426', '#8AE27A', '#E10600', '#0067FF',
                     '#00D2BE', '#FF8000', '#DC0000', '#005AFF', '#900000', '#2B4562',
                     '#006F62', '#B6BABD', '#FF1E00', '#0090FF', '#00A3E0'];
    const bad = palette.filter(c => ratio(inkOn(c), c) < 4.5);
    ok('every colour autoColor can pick clears 4.5:1', bad.length === 0, bad.join(', '));
}

// ── the obvious ends, so a sign flip cannot pass the sweep ──
ok('white ink on black',  inkOn('#000000') === WHITE);
ok('dark ink on white',   inkOn('#FFFFFF') === DARK);
ok('dark ink on yellow',  inkOn('#FFD426') === DARK);
ok('white ink on navy',   inkOn('#2B4562') === WHITE);

// ── junk in ──
ok('a missing colour does not throw', (() => {
    try { const v = inkOn(''); return v === WHITE || v === DARK; } catch { return false; }
})());
ok('a nonsense colour does not throw', (() => {
    try { const v = w.eval('inkOn("not a colour")'); return v === WHITE || v === DARK; } catch { return false; }
})());

w.close();
console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
