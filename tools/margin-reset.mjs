/**
 * Catch a centred element being un-centred by a later margin shorthand.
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
 * Run: node tools/margin-reset.mjs        (non-zero exit on a finding)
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

for (const rule of rules) {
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

if (!findings.length) {
  console.log('no centred element is un-centred by a later margin shorthand');
  process.exit(0);
}

for (const f of findings) {
  console.log(`${f.selector}`);
  console.log(`  centred at line ${f.centredAt}, then "margin: ${f.value}" at line ${f.resetAt}`);
  console.log(`  the shorthand sets all four sides, so the auto margins are gone.`);
  console.log(`  use margin-top / margin-bottom instead.`);
}
console.log(`\n${findings.length} centred element${findings.length !== 1 ? 's' : ''} reset by a later shorthand`);
process.exit(1);
