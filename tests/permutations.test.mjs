/**
 * Championship permutations.
 *
 * Arithmetic that will be read as fact by people whose season depends on
 * it, so the tests push on the edges rather than the happy path. The two
 * worth being hardest on: never telling somebody they have clinched when
 * a countback could still take it, and never retiring somebody from a
 * fight they could still mathematically win.
 */
import { maxPerRound, roundsLeft, titleState, clinchNeeds, positionFor }
  from '../lib/permutations.js';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };

const CFG = { table: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1], fastestLap: 1, dotd: 0 };
const done = n => Array.from({ length: n }, () => ({ results: [{ driver: 'x' }] }));
const todo = n => Array.from({ length: n }, () => ({ results: [] }));
const d = (name, points, wins = 0) => ({ key: name, name, points, wins });

console.log('\nWHAT A ROUND IS WORTH');
ok('the win plus every bonus, because one driver can take the lot',
   maxPerRound(CFG) === 26, String(maxPerRound(CFG)));
ok('no bonuses means just the win',
   maxPerRound({ table: [25, 18] }) === 25);
ok('an empty table is zero, not a crash', maxPerRound({}) === 0 && maxPerRound() === 0);

console.log('\nROUNDS LEFT');
ok('a round with results is run', roundsLeft(done(3)) === 0);
ok('a round without them is not', roundsLeft(todo(4)) === 4);
ok('and a mixed calendar counts only the empty ones',
   roundsLeft([...done(6), ...todo(2)]) === 2);
ok('a round whose date has passed but has no results still counts as to come',
   roundsLeft([{ date: '2020-01-01', results: [] }]) === 1);

console.log('\nWHO IS STILL IN IT');
{
  // 52 available. Arda on 2 reaches 54, past the leader's 50 — still in it,
  // however unlikely. Retiring him would be wrong.
  const st = titleState([d('Ben', 50, 2), d('Harry', 30), d('Arda', 2)], todo(2), CFG);
  ok('a long shot who can still mathematically pass the leader is in',
     st.inTheHunt.map(c => c.name).join(',') === 'Ben,Harry,Arda',
     st.inTheHunt.map(c => c.name).join(','));
  ok('nobody has clinched with two rounds and a 20 point gap', !st.clinched);
}
{
  // 26 available, leader 60 clear of everyone bar one.
  const st = titleState([d('Ben', 100, 4), d('Harry', 40), d('Arda', 10)], todo(1), CFG);
  ok('a driver who cannot reach the leader is out',
     !st.contenders.find(c => c.name === 'Arda').alive);
  ok('and so is one who falls short by a single point',
     !st.contenders.find(c => c.name === 'Harry').alive,
     String(st.contenders.find(c => c.name === 'Harry').ceiling));
  ok('with everyone out, the leader has clinched', st.clinched);
}

console.log('\nTHE TIE, WHICH IS NOT A WIN');
{
  // Harry's ceiling is exactly the leader's total. Level is not ahead.
  const st = titleState([d('Ben', 66, 2), d('Harry', 40)], todo(1), CFG);
  const h = st.contenders.find(c => c.name === 'Harry');
  ok('a chaser who can only draw level is not counted as able to win', !h.alive,
     `ceiling ${h.ceiling} vs leader ${st.leader.points}`);
  ok('but it is flagged rather than buried', h.onlyLevel === true);
  ok('and the leader has NOT clinched, because countback could decide it',
     !st.clinched);
}

console.log('\nCLINCHING THIS ROUND');
{
  // One round left, leader 66, rival 40. Rival can reach 66. Leader needs
  // to be strictly above 66, so needs 1.
  const st = titleState([d('Ben', 66, 2), d('Harry', 40)], todo(1), CFG);
  ok('the leader needs a single point to be safe', st.canClinchThisRound === 1,
     String(st.canClinchThisRound));
  ok('which is a tenth place finish or better', positionFor(1, CFG) === 10,
     String(positionFor(1, CFG)));
}
{
  // Two rounds left: the rival has 52 to come, so this round cannot settle it.
  const st = titleState([d('Ben', 66, 2), d('Harry', 40)], todo(2), CFG);
  ok('it cannot be settled early when a rival still has enough rounds',
     st.canClinchThisRound === null, String(st.canClinchThisRound));
}
{
  // Ben 10, Harry 9, one round worth 26. Ben taking the maximum reaches 36
  // and Harry's absolute best is 35, so it CAN be settled — but only by the
  // perfect score. Worth stating, because the obvious guess is that a one
  // point lead cannot be defended in a single round.
  const st = titleState([d('Ben', 10, 0), d('Harry', 9)], todo(1), CFG);
  ok('a one point lead is defensible, but only with a maximum score',
     st.canClinchThisRound === 26, String(st.canClinchThisRound));
  ok('and no finishing position alone pays that, so it needs the bonus too',
     positionFor(26, CFG) === null);
}
ok('with no rivals at all there is nothing to clinch against',
   clinchNeeds([d('Ben', 10)], 26, 0) === null);

console.log('\nWHEN IT IS OVER');
{
  const st = titleState([d('Ben', 100, 4), d('Harry', 40)], done(8), CFG);
  ok('no rounds left means decided', st.decided === true);
  ok('and nothing is offered about clinching', st.canClinchThisRound === null);
}
ok('fewer than two drivers is not a title race', titleState([d('Ben', 10)], todo(2), CFG) === null);
ok('and neither is an empty field', titleState([], todo(2), CFG) === null);

console.log('\nPOINTS TO A POSITION');
ok('exactly what second pays means second or better', positionFor(18, CFG) === 2);
ok('one more than second pays means a win', positionFor(19, CFG) === 1);
ok('a single point is last of the scorers', positionFor(1, CFG) === 10);
ok('needing nothing asks for no position at all', positionFor(0, CFG) === 0,
   String(positionFor(0, CFG)));
ok('and neither does a negative requirement', positionFor(-5, CFG) === 0);
ok('more than a win pays is not reachable by position alone',
   positionFor(26, CFG) === null);

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
