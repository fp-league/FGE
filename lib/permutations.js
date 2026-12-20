/**
 * What is still mathematically possible in the championship.
 *
 * Every number here is arithmetic on the points table, not a guess. The
 * rule throughout: a claim is only made when it holds for EVERY remaining
 * outcome. "Can still win" means there exists a set of results that puts
 * them top; "has clinched" means no set of results does not.
 *
 * Two things this is careful about.
 *
 * A tie is not a win. Two drivers level on points are separated by
 * countback — most wins, then most seconds — which depends on results
 * that have not happened. So a scenario that could end level is reported
 * as "could be decided on countback" rather than being handed to either
 * of them. Telling somebody they have clinched when a countback could
 * take it away is the one error worth going out of the way to avoid.
 *
 * The maximum a round can yield is the win plus every bonus on offer,
 * because one driver can take all of them in the same race. Leaving the
 * bonuses out understates what a chaser can still reach and would retire
 * people from a title fight they are still in.
 */

/** The most one driver can score in a single round. */
export function maxPerRound(cfg) {
  const table = (cfg && cfg.table) || [];
  const win = table.length ? Number(table[0]) || 0 : 0;
  return win + (Number(cfg && cfg.fastestLap) || 0) + (Number(cfg && cfg.dotd) || 0);
}

/**
 * Rounds still to be run: on the calendar, with no classification yet.
 * A round with results is done however its date reads, and a round whose
 * date has passed with nothing entered has not been run.
 */
export function roundsLeft(races) {
  return (races || []).filter(r => !((r && r.results) || []).length).length;
}

/**
 * The state of the title race.
 *
 * `standings` is [{ key, name, points, wins }], highest first. Returns
 * null when there is nothing worth saying — no rounds left, nobody has
 * scored, or fewer than two drivers.
 */
export function titleState(standings, races, cfg) {
  const left = roundsLeft(races);
  const rows = (standings || []).filter(r => r && r.key)
    .slice().sort((a, b) => (b.points - a.points) || (b.wins - a.wins));
  if (rows.length < 2) return null;

  const perRound = maxPerRound(cfg);
  const available = left * perRound;
  const leader = rows[0];

  const contenders = rows.map(r => {
    const ceiling = r.points + available;
    const gap = leader.points - r.points;
    return {
      ...r,
      ceiling,
      gap,
      // Strictly above the leader's current total: a chaser who can only
      // draw level has not caught them outright, and countback decides.
      alive: r === leader ? true : ceiling > leader.points,
      // Level at best. Worth saying out loud rather than rounding either way.
      onlyLevel: r !== leader && ceiling === leader.points,
    };
  });

  const rivals = contenders.slice(1).filter(c => c.alive || c.onlyLevel);

  // Clinched when no rival can reach the leader's total even at maximum,
  // and nobody can draw level either.
  const clinched = left > 0 && rivals.length === 0;
  const decided = left === 0;

  return {
    left, perRound, available, leader,
    contenders,
    inTheHunt: contenders.filter(c => c.alive),
    clinched,
    decided,
    // Only meaningful with rounds still to run.
    canClinchThisRound: left > 0 ? clinchNeeds(contenders, perRound, available - perRound) : null,
  };
}

/**
 * What the leader needs this round to be champion with rounds to spare.
 *
 * Worst case throughout: every rival takes the maximum this round and
 * every round after it. Returns the fewest points the leader must score
 * this round, and null when it cannot be settled this round at all.
 */
export function clinchNeeds(contenders, perRound, afterThisRound) {
  const leader = contenders[0];
  const rivals = contenders.slice(1);
  if (!rivals.length) return null;

  // The best any rival can be on once this round and the rest are run.
  const rivalCeiling = Math.max(...rivals.map(r => r.points + perRound + afterThisRound));

  // Strictly ahead, so a countback never comes into it.
  const need = rivalCeiling + 1 - leader.points;
  if (need > perRound) return null;          // not possible this round
  return Math.max(0, need);
}

/**
 * The fewest points a finishing position is worth, for turning "needs 18"
 * into "needs to finish second or better". Returns null when no position
 * scores enough.
 */
export function positionFor(points, cfg) {
  const table = (cfg && cfg.table) || [];
  // Needing nothing is not "tenth or better" — it is nothing. Returning a
  // position here would tell somebody who is already safe that they still
  // have to finish in the points.
  if (points <= 0) return 0;
  for (let i = 0; i < table.length; i++) {
    if ((Number(table[i]) || 0) >= points) continue;
    return i === 0 ? null : i;               // i is a 0-based index, so i = the place above
  }
  return table.length;
}
