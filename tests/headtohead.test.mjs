import { flatten, rosterOf, headToHead, streakOf, verdict } from '../lib/headtohead.js';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log('  FAIL ' + msg); } };
const eq = (got, want, msg) =>
  ok(JSON.stringify(got) === JSON.stringify(want), `${msg} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const TABLE = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
const season = (races, opts = {}) => ({
  seasonName: opts.name || 'S1',
  points: { table: TABLE, fastestLap: opts.fl == null ? 1 : opts.fl, dotd: opts.dotd || 0 },
  drivers: (opts.drivers || ['Ben', 'Harry', 'Arda']).map((n, i) => ({ id: 'd' + i, name: n })),
  races,
});
// `order` lists driver NAMES in finishing order; 'DNF' marks a retirement.
const race = (round, order, extra = {}) => ({
  round, name: 'Round ' + round, date: '2026-0' + round + '-01',
  results: order.map((n, i) => typeof n === 'object'
    ? { driver: n.driver, pos: n.pos }
    : { driver: n, pos: i + 1 }),
  ...extra,
});
const keyOf = (cd, name) => (cd.drivers.find(d => d.name === name) || {}).id;

// ── flatten ──
{
  const cd = season([race(1, ['Ben', 'Harry', 'Arda']), { round: 2, name: 'Empty', results: [] }]);
  const rows = flatten(cd);
  eq(rows.length, 1, 'flatten drops rounds with no results');
  eq(rows[0].season, 'S1', 'flatten carries the season name');
  eq(rows[0].pos[keyOf(cd, 'Ben')], 1, 'flatten records the winner as P1');
  eq(rows[0].pos[keyOf(cd, 'Arda')], 3, 'flatten records third as P3');
}
{
  const cd = season([race(3, ['Ben']), race(1, ['Harry']), race(2, ['Arda'])]);
  eq(flatten(cd).map(r => r.round), [1, 2, 3], 'flatten sorts by round');
}
{
  // A DNF must survive flattening: it is the difference between "he beat
  // me" and "he finished and I didn't", and the pair record needs both.
  const cd = season([race(1, ['Ben', { driver: 'Harry', pos: 'DNF' }])]);
  const rows = flatten(cd);
  eq(rows[0].pos[keyOf(cd, 'Harry')], 'DNF', 'flatten keeps a DNF as DNF');
}

// ── the basic record ──
{
  const cd = season([
    race(1, ['Ben', 'Harry']),
    race(2, ['Harry', 'Ben']),
    race(3, ['Ben', 'Harry']),
  ]);
  const rows = flatten(cd);
  const B = keyOf(cd, 'Ben'), H = keyOf(cd, 'Harry');
  const h = headToHead(rows, B, H);
  eq(h.shared, 3, 'three shared races');
  eq(h.a.ahead, 2, 'Ben ahead twice');
  eq(h.b.ahead, 1, 'Harry ahead once');
  eq(h.a.wins, 2, 'Ben two wins');
  eq(h.b.wins, 1, 'Harry one win');
  eq(h.a.points, 25 + 18 + 25, 'Ben points over the shared races');
  eq(h.b.points, 18 + 25 + 18, 'Harry points over the shared races');
  eq(h.a.best, 1, 'Ben best finish');
  eq(verdict(h).text, 'Ben leads 2-1', 'verdict reads the right way round');
  eq(verdict(h).lead, 'a', 'verdict names the leader');
}

// ── a race one of them missed is not a race the other won ──
{
  // This is the whole reason the module exists. Harry sits out round 2;
  // counting it would hand Ben a 2-0 over a man who was not there.
  const cd = season([
    race(1, ['Harry', 'Ben']),
    race(2, ['Ben', 'Arda']),
  ]);
  const rows = flatten(cd);
  const h = headToHead(rows, keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.shared, 1, 'only the race both entered counts');
  eq(h.a.ahead, 0, 'the missed race is not a win for the one who turned up');
  eq(h.b.ahead, 1, 'the race they both ran still counts');
  eq(h.a.points, 18, 'points come from shared races only, not the season');
}

// ── retirements ──
{
  const cd = season([
    race(1, ['Ben', { driver: 'Harry', pos: 'DNF' }]),
    race(2, [{ driver: 'Ben', pos: 'DNF' }, 'Harry']),
    race(3, [{ driver: 'Ben', pos: 'DNF' }, { driver: 'Harry', pos: 'DNF' }]),
  ]);
  const rows = flatten(cd);
  const h = headToHead(rows, keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.shared, 3, 'all three were shared races');
  eq(h.a.ahead, 1, 'finishing beats retiring');
  eq(h.b.ahead, 1, 'and the other way round');
  eq(h.bothOut, 1, 'a double retirement goes in its own column');
  eq(h.a.dnfs, 2, 'Ben retired twice');
  eq(h.b.dnfs, 2, 'Harry retired twice');
  eq(h.races[2].winner, null, 'a double retirement has no winner');
  eq(verdict(h).text, 'Level at 1-1', 'a double retirement does not break a tie');
}
{
  // Harry's P2 in round 2 is worth points; Ben's DNF is worth none.
  const cd = season([race(1, [{ driver: 'Arda', pos: 1 }, 'Harry', { driver: 'Ben', pos: 'DNF' }])]);
  const rows = flatten(cd);
  const h = headToHead(rows, keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.a.points, 0, 'a retirement scores nothing');
  eq(h.b.points, 18, 'second place scores second-place points');
  eq(h.a.best, null, 'a driver who only ever retired has no best finish');
}

// ── fastest lap and driver of the day ──
{
  const cd = season([race(1, ['Harry', 'Ben'], { fastestLap: 'Ben' })]);
  const rows = flatten(cd);
  const h = headToHead(rows, keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.a.points, 18 + 1, 'the fastest lap point counts in a shared race');
  eq(h.b.points, 25, 'and goes to nobody else');
  eq(h.a.ahead, 0, 'a fastest lap does not mean you finished ahead');
}
{
  // The bonus must not follow a driver into a race the pair did not share.
  const cd = season([race(1, ['Ben', 'Arda'], { fastestLap: 'Ben' }), race(2, ['Harry', 'Ben'])]);
  const rows = flatten(cd);
  const h = headToHead(rows, keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.shared, 1, 'round 1 was not shared');
  eq(h.a.points, 18, 'the fastest lap from an unshared race is not counted');
}
{
  const cd = season([race(1, ['Harry', 'Ben'], { dotdWinner: 'Ben' })], {});
  const withDotd = { ...cd, points: { ...cd.points, dotd: 5 } };
  const h = headToHead(flatten(withDotd), keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.a.points, 18 + 5, 'driver of the day points count too');
}

// ── across seasons ──
{
  const s1 = season([race(1, ['Ben', 'Harry']), race(2, ['Ben', 'Harry'])], { name: 'S1' });
  const s2 = season([race(1, ['Harry', 'Ben'])], { name: 'S2' });
  // Same people, same ids in both seasons.
  const rows = flatten(s1).concat(flatten(s2));
  const h = headToHead(rows, keyOf(s1, 'Ben'), keyOf(s1, 'Harry'));
  eq(h.shared, 3, 'both seasons counted');
  eq(h.a.ahead, 2, 'the older season still counts');
  eq(h.races.map(r => r.season), ['S1', 'S1', 'S2'], 'races carry the season they were in');
}
{
  // A points table that changed between seasons must be applied per season,
  // not globally — otherwise an old win is scored at today's rate.
  const s1 = { ...season([race(1, ['Ben', 'Harry'])], { name: 'S1' }),
               points: { table: [10, 5], fastestLap: 0, dotd: 0 } };
  const s2 = { ...season([race(1, ['Ben', 'Harry'])], { name: 'S2' }),
               points: { table: [100, 50], fastestLap: 0, dotd: 0 } };
  const h = headToHead(flatten(s1).concat(flatten(s2)), keyOf(s1, 'Ben'), keyOf(s1, 'Harry'));
  eq(h.a.points, 110, 'each season scores on its own table');
  eq(h.b.points, 55, 'and so does the other driver');
}

// ── streaks ──
{
  const r = (w) => ({ winner: w });
  eq(streakOf([r('a'), r('a'), r('a')]), { who: 'a', n: 3 }, 'a clean run');
  eq(streakOf([r('a'), r('b'), r('b')]), { who: 'b', n: 2 }, 'counted back from the most recent');
  eq(streakOf([]), null, 'no races, no streak');
  eq(streakOf([r(null)]), null, 'a double retirement alone is not a streak');
  // A race neither finished did not end anybody's run.
  eq(streakOf([r('a'), r(null), r('a')]), { who: 'a', n: 2 }, 'a double retirement does not break a streak');
  eq(streakOf([r('b'), r(null), r('a')]), { who: 'a', n: 1 }, 'and does not join two different runs');
}

// ── roster ──
{
  const cd = season([race(1, ['Ben', 'Harry']), race(2, ['Ben', 'Arda']), race(3, ['Ben', 'Harry'])]);
  const list = rosterOf(flatten(cd));
  eq(list.map(d => d.name), ['Ben', 'Harry', 'Arda'], 'roster is ordered by races run');
  eq(list[0].races, 3, 'and carries the count');
}

// ── nothing to compare ──
{
  const cd = season([race(1, ['Ben', 'Harry'])]);
  const B = keyOf(cd, 'Ben');
  const h = headToHead(flatten(cd), B, B);
  eq(h.same, true, 'a driver against themselves is flagged, not counted');
  eq(h.shared, 0, 'and produces no races');
  eq(verdict(h), null, 'with nothing to say');
  eq(headToHead(flatten(cd), B, '').shared, 0, 'a missing driver produces nothing');
  eq(headToHead([], B, keyOf(cd, 'Harry')).shared, 0, 'no races, no record');
  eq(verdict(headToHead([], B, keyOf(cd, 'Harry'))), null, 'and no verdict');
}
{
  // Two drivers who were both in the league but never in the same race.
  const cd = season([race(1, ['Ben', 'Arda']), race(2, ['Harry', 'Arda'])]);
  const h = headToHead(flatten(cd), keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.shared, 0, 'never raced each other');
  eq(verdict(h), null, 'so there is no verdict to give');
}


// ── average finish ──
{
  const cd = season([
    race(1, ['Ben', 'Harry']),
    race(2, ['Harry', 'Ben']),
    race(3, ['Ben', { driver: 'Harry', pos: 'DNF' }]),
  ]);
  const h = headToHead(flatten(cd), keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.a.avg, (1 + 2 + 1) / 3, 'average finish over the shared races');
  // Harry retired once. Scoring that as last would drag his average to 2.33
  // and say more about his car than his pace.
  eq(h.b.avg, (2 + 1) / 2, 'a retirement is left out of the average, not counted as last');
}
{
  const cd = season([race(1, ['Arda', { driver: 'Ben', pos: 'DNF' }, { driver: 'Harry', pos: 'DNF' }])]);
  const h = headToHead(flatten(cd), keyOf(cd, 'Ben'), keyOf(cd, 'Harry'));
  eq(h.a.avg, null, 'a driver who never finished has no average');
  eq(h.b.avg, null, 'nor does the other');
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
