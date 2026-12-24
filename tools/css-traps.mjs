/**
 * Two CSS mistakes that render without erroring, found the hard way.
 *
 * Both of these shipped. Neither throws, neither shows up in a test that
 * reads the DOM, and both produce a page that looks plausible until you
 * measure it.
 *
 * Run: node tools/css-traps.mjs        (non-zero exit on a finding)
 *
 * ── 1. a centred element un-centred by a later margin shorthand ──
 *
 * This happened twice while building the driver comparison. A rule centres
 * a block:
 *
 *     .cmp-scope, .cmp-table { max-width: 34rem; margin-left: auto;
 *                              margin-right: auto; }
 *
 * and a rule further down sets the shorthand for its own reasons:
 *
 *     .cmp-scope { text-align: center; margin: 0.55rem 0 0; }
 *
 * The shorthand writes all four sides, so `0` replaces both `auto`s and the
 * block silently goes back to full width. Nothing errors, the page still
 * renders, and it only shows up as one element sitting a few hundred pixels
 * left of everything it is supposed to line up with — which is exactly the
 * kind of thing that survives a screenshot glance.
 *
 * The fix is always the same: write margin-top/margin-bottom instead.
 *
 * ── 2. a pseudo-element on a table row ──
 *
 *     .standings-table tbody tr::before { content: ''; position: absolute; }
 *
 * A ::before or ::after on a <tr> is wrapped in an anonymous table cell,
 * and that happens even when the pseudo-element is absolutely positioned.
 * The row gains a column the markup does not have, so every real cell
 * moves one place right while the header row stays put: on the standings
 * table POS sat over the driver names, NAT over the teams, PTS over the
 * form guide, and the points themselves ended up past the last header with
 * nothing labelling them.
 *
 * Nothing about that errors, and the table still reads as a table, which
 * is why it survived. Hang the pseudo-element off a cell instead:
 *
 *     tbody tr > td:first-child { position: relative; }
 *     tbody tr > td:first-child::before { ... }
 */
import { readFileSync } from 'node:fs';

const file = process.argv[2] || new URL('../styles.css', import.meta.url);
const css = readFileSync(file, 'utf8');

// Strip comments so a selector inside one is not read as real.
const clean = css.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));

const lineOf = i => clean.slice(0, i).split('\n').length;

/** Every rule as { selectors, body, line }, flat — nesting is not used here. */
const rules = [];
const RE = /([^{}]+)\{([^{}]*)\}/g;
let m;
while ((m = RE.exec(clean))) {
  const sel = m[1].trim();
  if (!sel || sel.startsWith('@')) continue;
  rules.push({
    selectors: sel.split(',').map(s => s.trim()).filter(Boolean),
    body: m[2],
    line: lineOf(m.index),
  });
}

const centred = new Map();          // selector → line where it was centred
const findings = [];
const rowPseudo = [];

// A selector whose last element is a row, carrying ::before or ::after.
// `tr` written as the final compound is the risky shape; `tr > td::before`
// is the fix and must not be flagged.
const ROW_PSEUDO = /(^|[\s>+~])(tr|[^\s>+~]*\btr)(:[a-z-]+(\([^)]*\))?)*::(before|after)\s*$/i;

for (const rule of rules) {
  for (const sel of rule.selectors) {
    if (ROW_PSEUDO.test(sel.trim())) rowPseudo.push({ selector: sel.trim(), line: rule.line });
  }

  const hasAutoSide = /margin-(left|right)\s*:\s*auto/.test(rule.body);
  // `margin: 0 auto` and friends centre too, and are not a problem.
  const shorthand = rule.body.match(/(^|;)\s*margin\s*:\s*([^;]+)/);
  const shorthandCentres = shorthand && /\bauto\b/.test(shorthand[2]);

  if (shorthand && !shorthandCentres) {
    for (const s of rule.selectors) {
      if (centred.has(s)) {
        findings.push({
          selector: s,
          centredAt: centred.get(s),
          resetAt: rule.line,
          value: shorthand[2].trim(),
        });
      }
    }
  }
  if (hasAutoSide || shorthandCentres) {
    for (const s of rule.selectors) centred.set(s, rule.line);
  }
}

if (!findings.length && !rowPseudo.length) {
  console.log('no centred element reset by a later shorthand, no pseudo-element on a table row');
  process.exit(0);
}

for (const f of findings) {
  console.log(`${f.selector}`);
  console.log(`  centred at line ${f.centredAt}, then "margin: ${f.value}" at line ${f.resetAt}`);
  console.log(`  the shorthand sets all four sides, so the auto margins are gone.`);
  console.log(`  use margin-top / margin-bottom instead.`);
}
for (const r of rowPseudo) {
  console.log(`${r.selector}  (line ${r.line})`);
  console.log(`  a pseudo-element on a <tr> becomes an anonymous table cell, even`);
  console.log(`  when absolutely positioned, and shifts every real cell one column`);
  console.log(`  right of its header. Hang it off a cell instead:`);
  console.log(`    tbody tr > td:first-child { position: relative; }`);
  console.log(`    tbody tr > td:first-child::before { ... }`);
}
const n = findings.length + rowPseudo.length;
console.log(`\n${n} problem${n !== 1 ? 's' : ''} found`);
process.exit(1);
