/**
 * Two drivers, every time they raced each other.
 *
 * This is the argument people actually have. Championship standings answer
 * "who scored more", which is not the same question — it folds in races one
 * of them missed, a season the other did not enter, and a points table that
 * changed between seasons. A head-to-head has to throw all of that out and
 * compare only the races where both were on the grid.
 *
 * Everything here is pure: races in, record out. The page fetches the
 * archived seasons, this works out what they mean.
 */

import { dKey, pointsCfg, resultKey } from './season.js';

/**
 * Flatten one class record into rows this module can compare.
 *
 * Each row carries the finishing position of every driver in that race,
 * keyed the way `careerTotals` keys them, so a driver is the same person
 * here as on the records page. Unscored rounds are dropped: a race that has
 * not happened is not a race somebody lost.
 *
 * `fl` is the fastest-lap holder and `dotd` the driver of the day, kept per
 * race rather than per season because those points only count towards a
 * head-to-head when the race itself counts.
 */
export function flatten(cd, seasonName) {
  const drivers = (cd && cd.drivers) || [];
  const cfg = pointsCfg(cd);
  const season = seasonName || (cd && cd.seasonName) || 'Season';

  return ((cd && cd.races) || [])
    .filter(r => ((r && r.results) || []).length)
    .map(r => {
      const pos = {};
      (r.results || []).forEach((res, i) => {
        const key = resultKey(res, drivers);
        if (!key) return;
        const raw = (typeof res === 'object' && res.pos != null) ? res.pos : i + 1;
        // A DNF is kept rather than dropped. "He finished, I didn't" is a
        // result in the comparison, and the only way to know that is to
        // keep the retirement rather than leave a gap.
        pos[key] = String(raw).toUpperCase() === 'DNF' ? 'DNF' : (Number(raw) || null);
      });
      const nameOf = k => {
        const d = drivers.find(x => dKey(x) === k);
        return d ? d.name : k;
      };
      return {
        season,
        round: Number(r.round) || 0,
        name: r.name || r.track || `Round ${r.round || '?'}`,
        date: r.date || '',
        cfg,
        pos,
        fl: r.fastestLap ? resultKey(r.fastestLap, drivers) : '',
        dotd: r.dotdWinner ? resultKey(r.dotdWinner, drivers) : '',
        nameOf,
      };
    })
    .sort((a, b) => a.round - b.round);
}

/**
 * Every driver who appears in a set of flattened seasons, for the pickers.
 * Most recent name wins, matching the records page.
 */
export function rosterOf(rows) {
  const out = {};
  (rows || []).forEach(r => {
    Object.keys(r.pos || {}).forEach(k => {
      out[k] = out[k] || { key: k, name: k, races: 0 };
      out[k].name = r.nameOf ? r.nameOf(k) : k;
      out[k].races++;
    });
  });
  return Object.values(out).sort((a, b) => b.races - a.races || a.name.localeCompare(b.name));
}

/** Did `p` beat `q`? Null when the question does not apply. */
function beats(p, q) {
  const pOut = p === 'DNF' || p == null;
  const qOut = q === 'DNF' || q == null;
  // Neither was classified, so neither beat the other. Calling this a draw
  // and counting it would make two drivers who both crash out look like
  // they had a close race.
  if (pOut && qOut) return null;
  if (pOut) return false;
  if (qOut) return true;
  return p < q;
}

const pointsFor = (pos, cfg) => {
  if (pos === 'DNF' || pos == null) return 0;
  return (cfg.table || [])[pos - 1] || 0;
};

/**
 * The record between two drivers.
 *
 * `rows` is the output of `flatten`, concatenated across however many
 * seasons the caller wants counted, oldest first — the streak at the end
 * depends on that order.
 *
 * Points are totalled over the shared races alone, which is the whole point
 * of the exercise: a season total would hand one of them the points from
 * rounds the other never entered and call it a comparison.
 */
export function headToHead(rows, keyA, keyB) {
  const blank = key => ({
    key, name: key, ahead: 0, wins: 0, podiums: 0, points: 0,
    dnfs: 0, best: null, avg: null, _sum: 0, _n: 0,
  });
  const a = blank(keyA);
  const b = blank(keyB);
  const races = [];
  let bothOut = 0;

  if (!keyA || !keyB || keyA === keyB) {
    return { a, b, shared: 0, bothOut: 0, races: [], streak: null, same: keyA === keyB };
  }

  (rows || []).forEach(r => {
    const pa = r.pos ? r.pos[keyA] : undefined;
    const pb = r.pos ? r.pos[keyB] : undefined;
    // One of them was not in this race. Not a comparison, so not counted —
    // not even as a race the other "won", which is the mistake that makes
    // a part-time driver look beaten by someone who did a full season.
    if (pa === undefined || pb === undefined) return;

    if (r.nameOf) { a.name = r.nameOf(keyA); b.name = r.nameOf(keyB); }

    const verdict = beats(pa, pb);
    if (verdict === null) bothOut++;
    else if (verdict) a.ahead++;
    else b.ahead++;

    [[a, pa], [b, pb]].forEach(([s, p]) => {
      if (p === 'DNF' || p == null) { s.dnfs++; return; }
      if (p === 1) s.wins++;
      if (p <= 3) s.podiums++;
      if (s.best == null || p < s.best) s.best = p;
      s._sum += p; s._n++;
      s.points += pointsFor(p, r.cfg || {});
    });
    if (r.fl === keyA) a.points += (r.cfg || {}).fastestLap || 0;
    if (r.fl === keyB) b.points += (r.cfg || {}).fastestLap || 0;
    if (r.dotd === keyA) a.points += (r.cfg || {}).dotd || 0;
    if (r.dotd === keyB) b.points += (r.cfg || {}).dotd || 0;

    races.push({
      season: r.season, round: r.round, name: r.name, date: r.date,
      a: pa, b: pb, winner: verdict === null ? null : (verdict ? 'a' : 'b'),
    });
  });

  // Average finish counts the races they were classified in. Scoring a
  // retirement as last place would make the average say more about who
  // broke down than about who was quicker.
  [a, b].forEach(s => { s.avg = s._n ? s._sum / s._n : null; delete s._sum; delete s._n; });

  return {
    a, b,
    shared: races.length,
    bothOut,
    races,
    streak: streakOf(races),
    same: false,
  };
}

/**
 * The run of races one of them is currently on, counted back from the most
 * recent. Races where neither was classified break nothing and count for
 * nothing — the streak carries through them, because a double retirement
 * did not end anybody's run.
 */
export function streakOf(races) {
  let who = null, n = 0;
  for (let i = (races || []).length - 1; i >= 0; i--) {
    const w = races[i].winner;
    if (w === null) continue;
    if (who === null) { who = w; n = 1; continue; }
    if (w !== who) break;
    n++;
  }
  return who ? { who, n } : null;
}

/**
 * Who is ahead, in one line, or null when there is nothing to say yet.
 * The page should not have to work out its own wording from the counts.
 */
export function verdict(h) {
  if (!h || h.shared === 0) return null;
  const { a, b } = h;
  if (a.ahead === b.ahead) {
    return { lead: null, text: `Level at ${a.ahead}-${b.ahead}` };
  }
  const [up, down] = a.ahead > b.ahead ? [a, b] : [b, a];
  return {
    lead: up === a ? 'a' : 'b',
    text: `${up.name} leads ${up.ahead}-${down.ahead}`,
  };
}
