/**
 * The live timing message in Discord.
 *
 * One message per session, edited in place. The things worth proving are
 * all about restraint: that a busy race control produces one edit every
 * half minute rather than one per save, that a red flag jumps the
 * throttle, that an update changing nothing visible spends nothing, and
 * that the message is closed exactly once when the flag drops.
 *
 * Discord is faked at fetch, so the assertions are about the calls that
 * would be made. Real SQLite underneath, because the throttle state and
 * the one-row-per-session rule live in the database.
 */
import { syncLivePost, towerEmbed, visibleSig, isLive, isOver, liveChannel,
         EDIT_EVERY_MS, TOWER_ROWS } from '../worker/src/livepost.js';
import { classColour } from '../worker/src/classes.js';
import { makeEnv } from './d1-sqlite.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('  FAIL  ' + n + (x ? '  →  ' + x : '')); } };

/** An env with Discord captured rather than called. */
function rig() {
  const env = makeEnv();
  env.DISCORD_TOKEN = 'tok';
  env.LIVE_CHANNEL_ID = '999';
  env.SITE_URL = 'https://fp-league.github.io/FGE/';
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ id: 'msg1' }) };
  };
  env._calls = calls;
  env._posts = () => calls.filter(c => c.method === 'POST');
  env._edits = () => calls.filter(c => c.method === 'PATCH');
  return env;
}
const driver = (name, gap, extra = {}) => ({ name, number: '7', gap, ...extra });
const session = (status, running = [driver('Ben', 'LEADER'), driver('Harry', '+1.2')]) =>
  ({ status, mode: 'race', class: 'gt3', round: 7, raceName: 'Round 7',
     track: 'Circuit One', message: '', running });

console.log('\nONE MESSAGE PER SESSION');
{
  const env = rig();
  const t0 = 1_000_000;
  ok('an idle session posts nothing', await syncLivePost(env, session('idle'), t0) === 'skipped');
  ok('opening it posts once', await syncLivePost(env, session('green'), t0) === 'posted');
  ok('exactly one message was sent', env._posts().length === 1, String(env._posts().length));
  ok('and it went to the live channel', /channels\/999\/messages$/.test(env._posts()[0].url));

  // Further updates edit that message rather than posting another.
  const later = t0 + EDIT_EVERY_MS + 1;
  const moved = session('green', [driver('Harry', 'LEADER'), driver('Ben', '+0.4')]);
  ok('a later change edits', await syncLivePost(env, moved, later) === 'edited');
  ok('still only one message posted', env._posts().length === 1, String(env._posts().length));
  ok('and the edit targets it', /messages\/msg1$/.test(env._edits()[0].url), env._edits()[0].url);
}

console.log('\nTHE THROTTLE');
{
  const env = rig();
  const t0 = 2_000_000;
  await syncLivePost(env, session('green'), t0);
  const before = env._edits().length;

  // Race control saving every few seconds, as it does during a race.
  let res = [];
  for (let i = 1; i <= 5; i++) {
    const order = session('green', [driver('Ben', '+' + i), driver('Harry', '+9')]);
    res.push(await syncLivePost(env, order, t0 + i * 5000));   // 5s apart
  }
  ok('five saves inside the window make no edits',
     env._edits().length === before, res.join(','));
  ok('and each is reported as throttled rather than silently dropped',
     res.every(r => r === 'throttled'), res.join(','));

  const after = await syncLivePost(env,
    session('green', [driver('Ben', '+9'), driver('Harry', '+9')]), t0 + EDIT_EVERY_MS + 1);
  ok('once the window passes the next change edits', after === 'edited', after);
}

console.log('\nNEWS JUMPS THE QUEUE');
{
  const env = rig();
  const t0 = 3_000_000;
  await syncLivePost(env, session('green'), t0);
  const n = env._edits().length;
  // One second later. A red flag must not wait for the throttle.
  const out = await syncLivePost(env, session('red'), t0 + 1000);
  ok('a status change edits immediately', out === 'edited', out);
  ok('and it really sent one', env._edits().length === n + 1);
}

console.log('\nNOTHING TO SAY, NOTHING SENT');
{
  const env = rig();
  const t0 = 4_000_000;
  await syncLivePost(env, session('green'), t0);
  const n = env._edits().length;
  const same = await syncLivePost(env, session('green'), t0 + EDIT_EVERY_MS + 1);
  ok('re-saving identical state spends no edit', same === 'unchanged', same);
  ok('and nothing was sent', env._edits().length === n);

  // A field the message does not show changing is not worth an edit.
  const hidden = session('green');
  hidden.durationMin = 45;
  hidden.lightsOut = 123;
  const out = await syncLivePost(env, hidden, t0 + EDIT_EVERY_MS * 2);
  ok('nor does a change the reader cannot see', out === 'unchanged', out);
}

console.log('\nTHE FLAG');
{
  const env = rig();
  const t0 = 5_000_000;
  await syncLivePost(env, session('green'), t0);
  // Immediately after an edit: the flag still goes out at once.
  const out = await syncLivePost(env, session('chequered'), t0 + 500);
  ok('the flag closes the message whatever the throttle says', out === 'closed', out);
  const last = env._edits()[env._edits().length - 1].body.embeds[0];
  ok('the final message is not labelled LIVE', !/LIVE/.test(last.title), last.title);
  ok('and says it is the classification', /[Ff]inal/.test(last.footer.text), last.footer.text);

  // Nothing further should be sent for a session that is over.
  const n = env._calls.length;
  await syncLivePost(env, session('finished'), t0 + 60_000);
  ok('a closed session sends nothing more', env._calls.length === n, String(env._calls.length - n));

  // A new session starts a new message.
  ok('and the next session posts a fresh one',
     await syncLivePost(env, session('green'), t0 + 120_000) === 'posted');
  ok('which is a second message, not an edit of the first', env._posts().length === 2);
}

console.log('\nABANDONED');
{
  const env = rig();
  const t0 = 6_000_000;
  await syncLivePost(env, session('green'), t0);
  // Race control resets: idle, and the running order gone with it.
  const out = await syncLivePost(env, { status: 'idle', running: [] }, t0 + 1000);
  ok('a reset closes the message', out === 'closed', out);
  const last = env._edits()[env._edits().length - 1].body.embeds[0];
  ok('and says the session ended rather than showing an empty classification',
     /ended/i.test(last.title + last.description), last.title);
}

console.log('\nWHAT IT SAYS');
{
  const rows = Array.from({ length: 20 }, (_, i) => driver('Driver ' + i, '+' + i));
  const e = towerEmbed(session('green', rows), 'https://example.test/');
  ok('only a dozen are listed', (e.description.match(/Driver /g) || []).length === TOWER_ROWS,
     String((e.description.match(/Driver /g) || []).length));
  ok('and it says how many more there are', /8 more on the site/.test(e.description));
  ok('the round and track are in it', /Round 7/.test(e.title + e.description) &&
     /Circuit One/.test(e.description));

  const out = towerEmbed(session('green', [driver('Ben', '', { out: true }), driver('Harry', 'LEADER')]));
  ok('a retirement is marked and takes no position',
     /OUT/.test(out.description) && /` 1` #7 \*\*Harry\*\*/.test(out.description),
     out.description);

  const pen = towerEmbed(session('green', [driver('Ben', 'LEADER', { pen: 5 })]));
  ok('a penalty rides next to the name', /\+5s/.test(pen.description), pen.description);

  const empty = towerEmbed(session('formation', []));
  ok('a session with no order yet says so rather than looking broken',
     /not posted yet/i.test(empty.description), empty.description);
}

console.log('\nTHREE DIVISIONS');
{
  // Each division has its own results channel. Timing a Truck race into
  // the GT3 feed is what the first version did, and it is wrong in a way
  // nobody would report — it just looks like noise in the wrong channel.
  const env = rig();
  delete env.LIVE_CHANNEL_ID;
  env.ANNOUNCE_CHANNEL_GT3 = 'c-gt3';
  env.ANNOUNCE_CHANNEL_GT4 = 'c-gt4';
  env.ANNOUNCE_CHANNEL_TRUCK = 'c-truck';

  for (const [cls, chan, label] of [['gt3','c-gt3','GT3'], ['gt4','c-gt4','GT4'], ['truck','c-truck','TRUCK']]) {
    const env2 = rig();
    delete env2.LIVE_CHANNEL_ID;
    env2.ANNOUNCE_CHANNEL_GT3 = 'c-gt3';
    env2.ANNOUNCE_CHANNEL_GT4 = 'c-gt4';
    env2.ANNOUNCE_CHANNEL_TRUCK = 'c-truck';
    const sess = { ...session('green'), class: cls };
    await syncLivePost(env2, sess, 7_000_000);
    const url = env2._posts()[0].url;
    ok(`${label} is timed into its own channel`,
       url.includes(`/channels/${chan}/`), url);
    const e = env2._posts()[0].body.embeds[0];
    ok(`and the message names it ${label}`, e.title.includes(label), e.title);
    ok(`${label} carries its own colour`, e.color === classColour(cls),
       `${e.color} vs ${classColour(cls)}`);
  }

  // The override, for anyone who wants one timing channel for everything.
  const one = rig();
  one.LIVE_CHANNEL_ID = 'c-all';
  one.ANNOUNCE_CHANNEL_TRUCK = 'c-truck';
  await syncLivePost(one, { ...session('green'), class: 'truck' }, 7_100_000);
  ok('LIVE_CHANNEL_ID overrides the per-division channel',
     one._posts()[0].url.includes('/channels/c-all/'), one._posts()[0].url);

  ok('an unknown division still lands somewhere rather than nowhere',
     liveChannel({ ANNOUNCE_CHANNEL_GT3: 'c-gt3' }, 'formula-e') === 'c-gt3');
  ok('and with nothing configured there is no channel at all',
     liveChannel({}, 'gt3') === '');
}

console.log('\nGUARDS');
{
  const noTok = makeEnv(); noTok.LIVE_CHANNEL_ID = '1';
  ok('no bot token means nothing is attempted',
     await syncLivePost(noTok, session('green')) === 'skipped');
  const noChan = makeEnv(); noChan.DISCORD_TOKEN = 't';
  ok('no channel means nothing is attempted',
     await syncLivePost(noChan, session('green')) === 'skipped');
}

ok('isLive and isOver agree on the statuses',
   isLive('green') && isLive('sc') && !isLive('idle') &&
   isOver('chequered') && isOver('finished') && !isOver('green'));

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
