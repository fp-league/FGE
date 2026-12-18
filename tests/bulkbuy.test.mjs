/**
 * Buying several packs at once.
 *
 * Real SQLite rather than the hand-written fake the rest of the cards
 * suite uses, because what could go wrong here is all SQL: five packs
 * insert the same card several times in one batch and each statement
 * has to see the last one's `copies + 1`, and the pack totals move by
 * the number bought rather than by one. A fake that answers those from
 * a Map is checking its own arithmetic, not the database's.
 */
import { buyPack, packCount, MAX_BULK_PACKS } from '../worker/src/economy.js';
import { makeEnv } from './d1-sqlite.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };

const inter = id => ({ member: { user: { id, username: 'Buyer' } } });
const PRICE = 100;

// A record with enough drivers that a pack has something to draw from.
const RECORD = {
  gt3: { drivers: Array.from({ length: 12 }, (_, i) => ({
           id: 'd' + i, name: 'Driver ' + i, number: i + 1, team: 'Apex' })), teams: [], races: [] },
  gt4: { drivers: [], teams: [], races: [] },
  truck: { drivers: [], teams: [], races: [] },
};

function seed(env) {
  env.DB._raw.prepare(
    `INSERT INTO pack_type (id, name, emoji, blurb, price, size, class, odds, guarantee,
                            pool, enabled, sort, created_at)
     VALUES ('rookie','Rookie Pack','🎴','',?,5,'all','','','',1,1,?)`
  ).run(PRICE, Date.now());
}
const totalCards = env =>
  env.DB._raw.prepare('SELECT COALESCE(SUM(copies),0) n FROM card_collection').get().n;
const packRow = env =>
  env.DB._raw.prepare('SELECT * FROM card_packs WHERE user_id = ?').get('u1');

console.log('\nHOW MANY');
ok('nothing given means one', packCount(undefined) === 1 && packCount(null) === 1);
ok('a normal number passes through', packCount(3) === 3);
ok('over the cap is capped', packCount(99) === MAX_BULK_PACKS, String(packCount(99)));
ok('zero and negatives become one', packCount(0) === 1 && packCount(-4) === 1);
ok('a float rounds', packCount(2.6) === 3, String(packCount(2.6)));
ok('nonsense becomes one', packCount('abc') === 1 && packCount(Infinity) === 1 && packCount(NaN) === 1);
ok('the cap is five', MAX_BULK_PACKS === 5);

console.log('\nBUYING FIVE');
{
  const env = makeEnv(); seed(env);
  env._give('u1', 10000);
  const out = await buyPack(env, inter('u1'), 'rookie', RECORD, 5);
  const txt = JSON.stringify(out);

  ok('five packs are charged as five', env._balance('u1') === 10000 - PRICE * 5,
     String(env._balance('u1')));
  ok('and twenty-five cards land', totalCards(env) === 25, String(totalCards(env)));

  const row = packRow(env);
  ok('the pack total moves by five, not one', row.total_packs === 5, String(row.total_packs));
  ok('and the card total by twenty-five', row.total_cards === 25, String(row.total_cards));
  ok('the free-pack clock is untouched', row.last_opened === 0, String(row.last_opened));
  ok('the embed says how many were opened', /5 × Rookie Pack/.test(txt), txt.slice(0, 120));
  ok('and counts the new ones', /\bnew\b/.test(txt));
}

console.log('\nONE IS STILL ONE');
{
  const env = makeEnv(); seed(env);
  env._give('u1', 10000);
  const out = await buyPack(env, inter('u1'), 'rookie', RECORD);
  ok('buying with no amount charges once', env._balance('u1') === 10000 - PRICE);
  ok('and opens one pack', packRow(env).total_packs === 1);
  ok('with the single-pack wording', /opened a Rookie Pack/.test(JSON.stringify(out)),
     JSON.stringify(out).slice(0, 120));
}

console.log('\nTHE MONEY');
{
  // Enough for three, asked for five: it must refuse the lot rather than
  // quietly sell three, and must not take anything.
  const env = makeEnv(); seed(env);
  env._give('u1', PRICE * 3);
  const out = await buyPack(env, inter('u1'), 'rookie', RECORD, 5);
  ok('a part-affordable order is refused whole', /Not enough/.test(JSON.stringify(out)),
     JSON.stringify(out).slice(0, 140));
  ok('nothing is taken', env._balance('u1') === PRICE * 3, String(env._balance('u1')));
  ok('and no cards are handed out', totalCards(env) === 0, String(totalCards(env)));
  ok('the message says the total, not the unit price',
     /300/.test(JSON.stringify(out)), JSON.stringify(out).slice(0, 200));
}

console.log('\nDUPLICATES ACROSS PACKS');
{
  // Twelve drivers, twenty-five cards: the same card is certain to come
  // up more than once, which is what the NEW label has to get right.
  const env = makeEnv(); seed(env);
  env._give('u1', 10000);
  const out = await buyPack(env, inter('u1'), 'rookie', RECORD, 5);
  const txt = JSON.stringify(out);
  const news = (txt.match(/NEW/g) || []).length;
  const distinct = env.DB._raw.prepare(
    'SELECT COUNT(*) n FROM card_collection WHERE user_id = ?').get('u1').n;
  ok('a card is never marked new twice', news <= distinct, `${news} NEW vs ${distinct} distinct`);
  ok('copies accumulate across packs in one batch',
     totalCards(env) === 25 && distinct < 25, `${distinct} distinct of ${totalCards(env)}`);

  // Buying again. "Nothing is new the second time" is NOT the invariant —
  // twenty-five draws from twelve drivers can miss one, so a genuinely new
  // card on the second run is correct behaviour and asserting otherwise
  // just makes the test flaky. What must hold exactly is that the NEW
  // labels match the cards that actually appeared for the first time.
  const distinctBefore = distinct;
  const again = await buyPack(env, inter('u1'), 'rookie', RECORD, 5);
  const distinctAfter = env.DB._raw.prepare(
    'SELECT COUNT(*) n FROM card_collection WHERE user_id = ?').get('u1').n;
  const newsAgain = (JSON.stringify(again).match(/NEW/g) || []).length;
  ok('NEW is shown exactly for the cards that arrived for the first time',
     newsAgain === distinctAfter - distinctBefore,
     `${newsAgain} labelled NEW, collection grew by ${distinctAfter - distinctBefore}`);
  ok('and the totals keep climbing', packRow(env).total_packs === 10,
     String(packRow(env).total_packs));
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
