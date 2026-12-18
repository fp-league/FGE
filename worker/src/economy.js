/**
 * FGE economy.
 *
 * Credits are earned — by working, by turning up every day, by finishing a
 * race, by selling duplicates you didn't want — and spent on packs. The
 * eight-hourly free pack stays, because an economy nobody can get into is
 * just a wall, but everything above it is bought.
 *
 * Nothing here is hard-coded that an admin might sensibly want to change:
 * prices, odds, payouts, jobs and the cards themselves all live in D1 and
 * are edited from the admin panel. The code decides the rules, the tables
 * decide the numbers.
 */

import { classLabel } from './classes.js';

import { RARITY, RARITIES, CORE_RARITIES, clearRarityCache,
         drawPack, fullSet, SET, packEmbeds } from './cards.js';

const userOf = i => (i.member && i.member.user) || i.user || {};
const nameOf = u => u.global_name || u.username || 'Someone';
const GOLD = 0xFFC400;
const BRAND = 0xE10600;   // one set, one colour
const GREY = 0x9E9E9E;

const simple = (title, description, color) => ({ title, description, color: color || GREY });

/* ── Settings ──────────────────────────────────────────── */

const DEFAULTS = {
  currency_name: 'Credits',
  currency_emoji: '🪙',
  starting_balance: '750',
  daily_amount: '300',
  daily_streak_bonus: '75',
  daily_streak_max: '7',
  prize_table: '[1200,900,700,550,450,360,290,230,180,140]',
  prize_finish: '90',
  prize_fastest: '150',
  sell_values: '{"common":25,"uncommon":60,"rare":140,"epic":350,"legendary":900}',
  pay_min: '10',
  pay_max: '100000',
  // Robbing. Every number is here rather than in the code because the
  // right ones depend on how much a league's economy is already worth,
  // and that is not something to redeploy for.
  rob_enabled: '1',
  rob_cooldown_min: '120',
  rob_success_pct: '35',      // chance it comes off at all
  rob_take_min_pct: '8',      // on success, this much of their balance…
  rob_take_max_pct: '22',     // …up to this much
  rob_fine_pct: '12',         // on failure, this much of YOURS, paid to them
  rob_target_min: '400',      // they must have at least this to be worth robbing
  rob_min_balance: '250',     // you must have at least this, so a fine can bite
  // Casino and shifts.
  casino_enabled: '1',
  bet_min: '50',
  bet_max: '25000',
  lottery_price: '500',       // per ticket
  lottery_hours: '24',        // how long a draw stays open
  shift_fail_pct: '40',       // a wrong answer still pays this much of the shift
  // Betting. The margin is the house edge, stated as a percentage book:
  // 115 keeps roughly thirteen percent of what is staked.
  book_margin: '115',
  // How much money has to be on a race before the room gets half the say
  // in where the prices sit. Below this the opening view dominates.
  book_settle_at: '5000',
  // Maintenance. One switch: the bot refuses every command and the site
  // puts up a holding screen, so the league can be worked on without
  // anyone pulling a pack out of a half-finished set.
  maintenance: '0',
  maintenance_title: 'ERROR',
  maintenance_message: 'FGE is being worked on right now. Everything is coming back shortly.',
};

/**
 * Every setting, with the defaults filled in for anything missing. Falls back
 * entirely to the defaults when the table isn't there, so a Worker deployed
 * before the migration ran still answers instead of throwing.
 */
export async function settings(env) {
  const out = { ...DEFAULTS };
  try {
    const rows = await env.DB.prepare(`SELECT key, value FROM econ_setting`).all();
    for (const r of (rows.results || [])) out[r.key] = r.value;
  } catch { /* defaults */ }
  return out;
}

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
function parseJson(v, d) { try { const o = JSON.parse(v); return o == null ? d : o; } catch { return d; } }

/** `1,250 🪙` — the one place money is turned into text. */
export function money(n, cfg) {
  return `**${Math.round(Number(n) || 0).toLocaleString('en-GB')}** ${(cfg && cfg.currency_emoji) || '🪙'}`;
}

/* ── Wallets ───────────────────────────────────────────── */

/**
 * The widest a balance is allowed to be.
 *
 * Past 2^53 JavaScript cannot tell one integer from the next, so a number
 * above it is not a big balance, it is a wrong one. Infinity and NaN are
 * worse: SQLite has no way to store either as an INTEGER, so they go in
 * as something else and every read afterwards comes back a shape the code
 * does not expect.
 *
 * This used to sit exactly ON 2^53-1, which turned out to be the bug
 * rather than the guard. The ceiling was only ever applied to amounts
 * arriving from outside; the add itself happens in SQL, so a wallet
 * already at the ceiling walked straight past it on the next `/work`.
 * SQLite stored the bigger integer happily — and then the driver threw
 * `RangeError: Value is too large to be represented as a JavaScript
 * number` on the way back out. Not on the write. On every READ of that
 * row afterwards, which is why one player's balance took the whole bot
 * down with it: `/rich` selects the top ten by balance, so his row was
 * in everybody's query.
 *
 * So the ceiling moved down to a quadrillion, nine times below the point
 * where reads start failing, and it is now applied in the SQL as well as
 * at the door. A quadrillion credits is past any purpose a league has for
 * the number while still being a number the language can hold.
 */
export const MAX_BALANCE = 1e15;

/**
 * Force anything into a storable whole number.
 *
 * Used on the way in AND on the way out. On the way in it stops a bad
 * amount reaching the column; on the way out it means a wallet that
 * already holds one from before this existed reads as a number rather
 * than poisoning everything that touches it.
 */
export function safeAmount(n, fallback = 0) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return fallback;
  return Math.max(-MAX_BALANCE, Math.min(MAX_BALANCE, v));
}

/**
 * The same thing for a value coming OUT of the column, where the right
 * answer is different.
 *
 * An infinite amount arriving from a form is a mistake and is refused.
 * An infinite amount already sitting in a wallet is somebody's money, and
 * zeroing it because of a storage bug would be worse than the bug. So a
 * stored infinity clamps to the ceiling — which is what it was trying to
 * say — and only genuine nonsense reads as nothing.
 */
export function safeBalance(n) {
  const v = Number(n);
  if (Number.isNaN(v)) return 0;
  if (v === Infinity) return MAX_BALANCE;
  if (v === -Infinity) return 0;          // a debt is not a thing here
  return safeAmount(v);
}


/**
 * Somebody's balance, creating the wallet with the starting balance the
 * first time they do anything. A new player with nothing could not buy a
 * pack, so the opening balance is the economy's front door.
 */
export async function wallet(env, userId, cfg) {
  const id = String(userId);
  const row = await env.DB.prepare(
    `SELECT balance, lifetime FROM wallet WHERE user_id = ?`).bind(id).first();
  if (row) {
    // Read through the same guard as the write. A balance stored before
    // this check existed could be Infinity or a float, and every embed,
    // comparison and payout downstream assumes a number.
    return { balance: safeBalance(row.balance), lifetime: safeBalance(row.lifetime), isNew: false };
  }

  const start = Math.max(0, num((cfg || await settings(env)).starting_balance, 750));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO wallet (user_id, balance, lifetime, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO NOTHING`).bind(id, start, start, now),
    env.DB.prepare(
      `INSERT INTO ledger (user_id, delta, reason, at) VALUES (?, ?, ?, ?)`
    ).bind(id, start, 'Welcome bonus', now),
  ]);
  return { balance: start, lifetime: start, isNew: true };
}

/**
 * Move money. Returns null when a spend would overdraw, so callers can say
 * "you can't afford that" rather than leaving someone in the red.
 *
 * The balance check and the write are one UPDATE with the condition in the
 * WHERE clause: two requests arriving together can't both pass a separate
 * check and both deduct.
 */
export async function adjust(env, userId, delta, reason, cfg) {
  const id = String(userId);
  const d = safeAmount(delta);
  if (!d) return wallet(env, id, cfg);     // nothing to move, and nothing to log
  const now = Date.now();
  await wallet(env, id, cfg);

  if (d < 0) {
    const res = await env.DB.prepare(
      `UPDATE wallet SET balance = balance + ?, updated_at = ?
        WHERE user_id = ? AND balance >= ?`
    ).bind(d, now, id, -d).run();
    const changed = (res.meta && (res.meta.changes ?? res.meta.rows_written)) ?? 1;
    if (!changed) return null;
  } else {
    // The clamp lives in the SQL, not just in safeAmount above. Checking
    // the amount at the door does nothing about the sum: the add happens
    // in the database, so the only place that can hold the ceiling is the
    // database. MIN() is SQLite's two-argument scalar, not the aggregate.
    await env.DB.prepare(
      `UPDATE wallet SET balance  = MIN(balance + ?, ?),
                         lifetime = MIN(lifetime + ?, ?), updated_at = ?
        WHERE user_id = ?`).bind(d, MAX_BALANCE, d, MAX_BALANCE, now, id).run();
  }

  await env.DB.prepare(
    `INSERT INTO ledger (user_id, delta, reason, at) VALUES (?, ?, ?, ?)`
  ).bind(id, d, String(reason || '').slice(0, 120), now).run();

  const row = await env.DB.prepare(
    `SELECT balance, lifetime FROM wallet WHERE user_id = ?`).bind(id).first();
  // Through the same guard as wallet(). This returned the raw row, which
  // meant every caller of adjust() got whatever was in the column.
  return { balance: safeBalance(row && row.balance),
           lifetime: safeBalance(row && row.lifetime) };
}

/* ── Time ──────────────────────────────────────────────── */

function fmtLeft(ms) {
  const m = Math.ceil(ms / 60000);
  if (m < 60) return `${m} minute${m !== 1 ? 's' : ''}`;
  const h = Math.floor(m / 60), rem = m % 60;
  return `${h}h${rem ? ` ${rem}m` : ''}`;
}

const rand = (lo, hi) => lo + Math.floor(Math.random() * (Math.max(lo, hi) - lo + 1));

/* ── Jobs ──────────────────────────────────────────────── */

export async function listJobs(env) {
  try {
    const rows = await env.DB.prepare(
      `SELECT id, name, emoji, blurb, min_pay, max_pay, cooldown_min
         FROM job WHERE enabled = 1 ORDER BY sort, min_pay`).all();
    return rows.results || [];
  } catch { return []; }
}

/* ── /work ─────────────────────────────────────────────── */

export async function doWork(env, interaction, wanted) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const cfg = await settings(env);
  const jobs = await listJobs(env);
  if (!jobs.length) return simple('No work going', 'There are no jobs set up yet.');

  const now = Date.now();
  const logs = await env.DB.prepare(
    `SELECT job, last_at, times, earned FROM work_log WHERE user_id = ?`).bind(user.id).all();
  const by = {};
  for (const r of (logs.results || [])) by[r.job] = r;

  const readyAt = j => (by[j.id] ? by[j.id].last_at + j.cooldown_min * 60000 : 0);

  // No job named: show the board, with what's ready and what isn't. Picking
  // from a list beats guessing a job id.
  const q = String(wanted || '').trim().toLowerCase();
  if (!q) {
    const lines = jobs.map(j => {
      const left = readyAt(j) - now;
      const state = left > 0 ? `ready in ${fmtLeft(left)}` : '**ready**';
      return `${j.emoji} **${j.name}** — ${j.min_pay}–${j.max_pay} ${cfg.currency_emoji} · ${state}\n` +
             ` \`/work job:${j.id}\`${j.blurb ? ` — ${j.blurb}` : ''}`;
    });
    const ready = jobs.filter(j => readyAt(j) <= now).length;
    return {
      title: 'Work',
      description: lines.join('\n'),
      color: ready ? GOLD : GREY,
      footer: { text: ready ? `${ready} job${ready !== 1 ? 's' : ''} ready now`
                            : 'Nothing ready — come back later' },
    };
  }

  const job = jobs.find(j => j.id === q)
           || jobs.find(j => j.name.toLowerCase() === q)
           || jobs.find(j => j.name.toLowerCase().includes(q));
  if (!job) return simple('No such job', `Nothing called “${wanted}”. Run \`/work\` to see the board.`);

  const left = readyAt(job) - now;
  if (left > 0) {
    return simple(`${job.emoji} Not yet`,
      `**${job.name}** is ready again in **${fmtLeft(left)}**.\nRun \`/work\` to see what else is going.`);
  }

  const done = (by[job.id] ? by[job.id].times : 0) + 1;

  // A shift is a question now, not a payout. The cooldown and the pay are
  // both settled when it is answered, in startShift's handler — so walking
  // away from one means no pay, but it also means no cooldown burned.
  const { startShift } = await import('./games.js');
  return startShift(env, interaction, job, cfg, done);
}

/* ── /daily ────────────────────────────────────────────── */

const DAY = 24 * 60 * 60 * 1000;

export async function doDaily(env, interaction) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const cfg = await settings(env);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT last_at, times FROM work_log WHERE user_id = ? AND job = 'daily'`
  ).bind(user.id).first();

  // 22 hours, not 24, so claiming at the same time each day doesn't slowly
  // drift out of reach.
  const WINDOW = 22 * 60 * 60 * 1000;
  if (row && now - row.last_at < WINDOW) {
    return simple('Already claimed',
      `Your next daily is ready in **${fmtLeft(WINDOW - (now - row.last_at))}**.`);
  }

  // Miss two days and the streak is gone; that is what a streak is.
  const streak = (row && now - row.last_at < 2 * DAY) ? (row.times || 0) + 1 : 1;
  const base  = Math.max(0, num(cfg.daily_amount, 300));
  const step  = Math.max(0, num(cfg.daily_streak_bonus, 75));
  const cap   = Math.max(1, num(cfg.daily_streak_max, 7));
  const bonus = step * Math.min(streak, cap);
  const total = base + bonus;

  await env.DB.prepare(
    `INSERT INTO work_log (user_id, job, last_at, times, earned) VALUES (?, 'daily', ?, ?, ?)
     ON CONFLICT (user_id, job) DO UPDATE SET
       last_at = excluded.last_at, times = excluded.times, earned = earned + excluded.earned`
  ).bind(user.id, now, streak, total).run();

  const w = await adjust(env, user.id, total, `Daily (streak ${streak})`, cfg);

  return {
    title: '📅 Daily claimed',
    description: `${money(base, cfg)} + ${money(bonus, cfg)} streak bonus\n` +
                 `**Day ${streak}**${streak >= cap ? ' — bonus is maxed out' : ''}\n` +
                 `Balance: ${money(w.balance, cfg)}`,
    color: GOLD,
    footer: { text: 'Come back within 48 hours to keep the streak' },
  };
}

/* ── /balance ──────────────────────────────────────────── */

export async function showBalance(env, interaction, targetId) {
  const user = userOf(interaction);
  const id = targetId || user.id;
  if (!id) return simple('Who are you?', "Couldn't read your Discord account.");

  const cfg = await settings(env);
  const w = await wallet(env, id, cfg);

  const rank = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM wallet WHERE balance > ?`).bind(w.balance).first();

  const packs = await env.DB.prepare(
    `SELECT total_packs, total_cards FROM card_packs WHERE user_id = ?`).bind(String(id)).first();
  const held = await env.DB.prepare(
    `SELECT COUNT(*) AS held, COALESCE(SUM(copies),0) AS copies
       FROM card_collection WHERE user_id = ?`).bind(String(id)).first();

  const recent = await env.DB.prepare(
    `SELECT delta, reason FROM ledger WHERE user_id = ? ORDER BY at DESC LIMIT 5`
  ).bind(String(id)).all();

  const fields = [
    { name: 'Balance',  value: money(w.balance, cfg),  inline: true },
    { name: 'Ever earned', value: money(w.lifetime, cfg), inline: true },
    { name: 'Rank',     value: `#${(rank ? rank.n : 0) + 1}`, inline: true },
  ];
  if (packs || held) {
    fields.push({ name: 'Packs opened', value: String((packs && packs.total_packs) || 0), inline: true });
    fields.push({ name: 'Cards held', value: String((held && held.copies) || 0), inline: true });
    fields.push({ name: 'Unique', value: String((held && held.held) || 0), inline: true });
  }

  const log = (recent.results || []).map(r => {
    // The ledger has the same ceiling problem as the wallet: a delta
    // written before the clamp existed can be any size at all.
    const d = safeAmount(r.delta);
    return `${d >= 0 ? '＋' : '−'}${Math.abs(d).toLocaleString('en-GB')} · ${r.reason}`;
  });

  return {
    title: targetId ? 'Wallet' : `${nameOf(user)}'s wallet`,
    description: targetId ? `<@${id}>` : undefined,
    color: GOLD,
    fields: log.length ? [...fields, { name: 'Recent', value: log.join('\n') }] : fields,
    footer: { text: w.isNew ? 'Opened with a welcome bonus' : 'Earn more with /work and /daily' },
  };
}

/* ── /rich ─────────────────────────────────────────────── */

export async function showRich(env) {
  const cfg = await settings(env);
  const rows = await env.DB.prepare(
    `SELECT user_id, balance, lifetime FROM wallet
      ORDER BY balance DESC, lifetime DESC LIMIT 10`).all();
  const list = (rows.results || []).map(r => ({ ...r, balance: safeBalance(r.balance) }));
  if (!list.length) return simple('Nobody has anything yet', 'Start earning with `/work`.');

  const medal = i => ['🥇', '🥈', '🥉'][i] || `\`${String(i + 1).padStart(2)}\``;
  return {
    title: `Richest in the paddock`,
    description: list.map((r, i) =>
      `${medal(i)} <@${r.user_id}> — ${money(r.balance, cfg)}`).join('\n'),
    color: GOLD,
    footer: { text: 'By balance. Spending drops you down it.' },
  };
}

/* ── /pay ──────────────────────────────────────────────── */

export async function payUser(env, interaction, toId, amount) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");
  if (!toId) return simple('Pay who?', 'Pick someone: `/pay user:@them amount:500`.');
  if (String(toId) === String(user.id)) {
    return simple('That is you', 'Moving money to yourself achieves very little.');
  }

  const cfg = await settings(env);
  const n = Math.round(Number(amount) || 0);
  const lo = num(cfg.pay_min, 10), hi = num(cfg.pay_max, 100000);
  if (!Number.isFinite(n) || n < lo) return simple('Too small', `The smallest transfer is ${money(lo, cfg)}.`);
  if (n > hi) return simple('Too big', `The largest transfer is ${money(hi, cfg)}.`);

  const out = await adjust(env, user.id, -n, `Paid <@${toId}>`, cfg);
  if (!out) {
    const w = await wallet(env, user.id, cfg);
    return simple('Not enough', `That is ${money(n, cfg)} and you have ${money(w.balance, cfg)}.`);
  }
  await adjust(env, toId, n, `From <@${user.id}>`, cfg);

  return {
    title: '💸 Sent',
    description: `${nameOf(user)} → <@${toId}>  ·  ${money(n, cfg)}\n` +
                 `Your balance: ${money(out.balance, cfg)}`,
    color: GOLD,
  };
}

/* ── /rob ──────────────────────────────────────────────── */

const ROB_JOB = 'rob';     // the cooldown lives in work_log, like a job's

/**
 * Take someone else's credits, or lose some of your own trying.
 *
 * Three rules shape it, and all three exist to stop it being miserable for
 * the person on the receiving end:
 *
 *  - A failed attempt fines the robber and pays the fine TO the target. A
 *    fine that evaporated would make being robbed purely a tax on being
 *    rich; this way the odds are a real gamble rather than a one-way drain.
 *  - Only a percentage is ever taken, never a fixed sum and never the lot,
 *    so nobody is stripped bare by one unlucky command.
 *  - Below rob_target_min you cannot be robbed at all. Someone who is
 *    broke should be left alone, and without a floor the poorest player
 *    is the easiest mark.
 */
export async function robUser(env, interaction, targetId) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const cfg = await settings(env);
  if (num(cfg.rob_enabled, 1) !== 1) {
    return simple('Not here', 'Robbing is switched off in this league.');
  }
  if (!targetId) return simple('Rob who?', 'Pick someone: `/rob user:@them`.');
  if (String(targetId) === String(user.id)) {
    return simple('That is you', 'Taking your own money is just moving it.');
  }

  const now = Date.now();
  const cool = Math.max(0, num(cfg.rob_cooldown_min, 120)) * 60000;
  const log = await env.DB.prepare(
    `SELECT last_at, times FROM work_log WHERE user_id = ? AND job = ?`)
    .bind(user.id, ROB_JOB).first();
  const left = log ? (log.last_at + cool) - now : 0;
  if (left > 0) {
    return simple('Lie low', `You can try again in **${fmtLeft(left)}**.`);
  }

  const mine  = await wallet(env, user.id, cfg);
  const yours = num(cfg.rob_min_balance, 250);
  if (mine.balance < yours) {
    return simple('Nothing to lose',
      `You need ${money(yours, cfg)} of your own before you can try — ` +
      `a fine has to be able to hurt. You have ${money(mine.balance, cfg)}.`);
  }

  const theirs = await wallet(env, targetId, cfg);
  const floor = num(cfg.rob_target_min, 400);
  if (theirs.balance < floor) {
    return simple('Not worth it',
      `<@${targetId}> is carrying under ${money(floor, cfg)}. Leave them be.`);
  }

  // The cooldown is set whether it works or not: an attempt is an attempt,
  // and resetting only on success would make failure free.
  await env.DB.prepare(
    `INSERT INTO work_log (user_id, job, last_at, times, earned) VALUES (?, ?, ?, 1, 0)
     ON CONFLICT (user_id, job) DO UPDATE SET
       last_at = excluded.last_at, times = times + 1`
  ).bind(user.id, ROB_JOB, now).run();

  const odds = Math.min(100, Math.max(0, num(cfg.rob_success_pct, 35)));
  const won = (Math.random() * 100) < odds;

  if (!won) {
    const finePct = Math.min(100, Math.max(0, num(cfg.rob_fine_pct, 12)));
    const fine = Math.max(1, Math.round(mine.balance * finePct / 100));
    const after = await adjust(env, user.id, -fine, `Caught robbing <@${targetId}>`, cfg);
    // Only pay it over if it actually came out, so a race cannot mint money.
    if (after) await adjust(env, targetId, fine, `Compensation from <@${user.id}>`, cfg);
    return {
      title: '🚨 Caught',
      description: `You went after <@${targetId}> and got caught.\n` +
                   `**${money(fine, cfg)}** of yours goes to them.\n` +
                   `Balance: ${money(after ? after.balance : mine.balance, cfg)}`,
      color: BRAND,
      footer: { text: `Try again in ${fmtLeft(cool)}` },
    };
  }

  const lo = Math.max(0, num(cfg.rob_take_min_pct, 8));
  const hi = Math.max(lo, num(cfg.rob_take_max_pct, 22));
  const take = Math.max(1, Math.round(theirs.balance * rand(lo, hi) / 100));

  const left2 = await adjust(env, targetId, -take, `Robbed by <@${user.id}>`, cfg);
  if (!left2) {
    // Their balance moved between the read and the debit.
    return simple('Too slow', `<@${targetId}> does not have that any more. Try again later.`);
  }
  const got = await adjust(env, user.id, take, `Robbed <@${targetId}>`, cfg);

  return {
    title: '🏃 Got away with it',
    description: `You took **${money(take, cfg)}** off <@${targetId}>.\n` +
                 `Balance: ${money(got.balance, cfg)}`,
    color: GOLD,
    footer: { text: `Try again in ${fmtLeft(cool)}` },
  };
}

/* ── Packs for sale ────────────────────────────────────── */

export async function listPackTypes(env) {
  try {
    const rows = await env.DB.prepare(
      `SELECT * FROM pack_type WHERE enabled = 1 ORDER BY sort, price`).all();
    return rows.results || [];
  } catch { return []; }
}

/** DB row → the shape drawPack wants. */
function packOpts(row) {
  return {
    size: row.size,
    odds: parseJson(row.odds, null),
    pool: parseJson(row.pool, null),
    guarantee: RARITIES.includes(row.guarantee) ? row.guarantee : null,
  };
}

/* ── /shop ─────────────────────────────────────────────── */

export async function showShop(env, interaction) {
  const cfg = await settings(env);
  const packs = await listPackTypes(env);
  if (!packs.length) {
    return simple('Shop is empty', 'No packs are on sale. An admin can add some.', BRAND);
  }

  const user = userOf(interaction);
  const w = user.id ? await wallet(env, user.id, cfg) : { balance: 0 };

  const lines = packs.map(p => {
    const bits = [`${p.size} cards`];
    if (p.guarantee) bits.push(`${RARITY[p.guarantee].icon} ${RARITY[p.guarantee].label}+ guaranteed`);
    if (p.pool) bits.push('limited set');
    const afford = w.balance >= p.price ? '' : '  *(can\'t afford)*';
    return `${p.emoji} **${p.name}** — ${money(p.price, cfg)}${afford}\n` +
           ` ${bits.join(' · ')}${p.blurb ? ` — ${p.blurb}` : ''}\n` +
           ` \`/buy pack:${p.id}\``;
  });

  return {
    title: 'Shop',
    description: lines.join('\n'),
    color: BRAND,
    footer: { text: `You have ${w.balance.toLocaleString('en-GB')} ${cfg.currency_emoji}` +
                    ' · /work and /daily to earn more' },
  };
}

/* ── /buy ──────────────────────────────────────────────── */

/**
 * The most packs one `/buy` can open.
 *
 * Five because that is where the output stops being readable: a pack is
 * five cards, so five packs is twenty-five, and Discord will show nine
 * pictures at most. Past that you are paying for cards you never see
 * pulled, which is the whole point of opening a pack.
 */
export const MAX_BULK_PACKS = 5;

/**
 * Non-finite, missing, a string, a float, or beyond the cap all land on
 * something sane. Discord's own min/max already rejects most of it, but
 * this call spends money and an interaction can be sent by hand.
 */
export function packCount(n) {
  if (n === undefined || n === null || n === '') return 1;
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return 1;
  return Math.max(1, Math.min(MAX_BULK_PACKS, v));
}

export async function buyPack(env, interaction, packId, record, howMany) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const count = packCount(howMany);
  const cfg = await settings(env);
  const all = await listPackTypes(env);
  if (!all.length) return simple('Shop is empty', 'No packs are on sale yet.');

  const q = String(packId || '').trim().toLowerCase();
  const pack = all.find(p => p.id.toLowerCase() === q)
            || all.find(p => p.name.toLowerCase() === q)
            || all.find(p => p.name.toLowerCase().includes(q));
  if (!pack) {
    return simple('No such pack',
      `Nothing called “${packId}”. Run \`/shop\` to see what's on sale.`);
  }

  const set = await fullSet(env, record);
  if (!set.length) {
    return simple('Nothing to put in it', 'There are no cards yet.');
  }

  // What they already had, read BEFORE anything is inserted. Working out
  // what is new from the collection afterwards cannot tell a card pulled
  // twice in one go from a card they already owned — both end on two
  // copies — and over five packs that happens constantly.
  const had = await env.DB.prepare(
    `SELECT driver_id, copies FROM card_collection WHERE user_id = ? AND class = ?`
  ).bind(user.id, SET).all();
  const before = {};
  for (const r of (had.results || [])) before[r.driver_id] = r.copies;

  // One charge for the lot, taken first. If the draw fails afterwards it
  // refunds; the other order hands out cards to people who couldn't pay.
  const total = pack.price * count;
  const paid = await adjust(env, user.id, -total, count > 1
    ? `Bought ${count} × ${pack.name}` : `Bought ${pack.name}`, cfg);
  if (!paid) {
    const w = await wallet(env, user.id, cfg);
    const short = total - w.balance;
    const each = count > 1
      ? `${count} × **${pack.name}** costs ${money(total, cfg)}`
      : `**${pack.name}** costs ${money(total, cfg)}`;
    return simple('Not enough',
      `${each} and you have ${money(w.balance, cfg)}.\n` +
      `${money(short, cfg)} short — try \`/work\`` +
      (count > 1 ? ', or buy fewer.' : '.'));
  }

  let pulled = [];
  try {
    for (let i = 0; i < count; i++) {
      const one = drawPack(set, packOpts(pack));
      if (!one.length) throw new Error('empty pack');
      pulled = pulled.concat(one);
    }
  } catch (err) {
    await adjust(env, user.id, total, `Refund: ${pack.name}`, cfg);
    return simple('That pack came out empty',
      'Your money has been refunded. Tell an admin the pack is set up wrong.');
  }

  const now = Date.now();
  await env.DB.batch([
    ...pulled.map(c => env.DB.prepare(
      `INSERT INTO card_collection (user_id, class, driver_id, rarity, copies, first_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (user_id, class, driver_id)
       DO UPDATE SET copies = copies + 1, rarity = excluded.rarity`
    ).bind(user.id, SET, c.id, c.rarity, now)),
    // Bought packs count towards the totals but leave the free-pack clock
    // alone — paying for one shouldn't cost you your eight-hourly.
    env.DB.prepare(
      `INSERT INTO card_packs (user_id, last_opened, total_packs, total_cards)
       VALUES (?, 0, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         total_packs = total_packs + excluded.total_packs,
         total_cards = total_cards + excluded.total_cards`
    ).bind(user.id, count, pulled.length),
  ]);

  const owned = await env.DB.prepare(
    `SELECT driver_id, copies FROM card_collection WHERE user_id = ? AND class = ?`
  ).bind(user.id, SET).all();
  const copies = {};
  for (const r of (owned.results || [])) copies[r.driver_id] = r.copies;

  // NEW belongs to the first pull of a card they did not already own; the
  // second copy out of the same batch is a duplicate like any other.
  const seen = new Set();
  const fresh = pulled.map(c => {
    const isNew = !before[c.id] && !seen.has(c.id);
    seen.add(c.id);
    return isNew;
  });

  const best = pulled.reduce((a, b) =>
    RARITIES.indexOf(b.rarity) > RARITIES.indexOf(a.rarity) ? b : a, pulled[0]);

  // Rarest first, and a new card ahead of a duplicate of the same rarity.
  // Over five packs the order they happened to come out in is noise, and
  // only nine of them get a picture — those nine should be the ones worth
  // looking at.
  const order = pulled.map((c, i) => ({ c, isNew: fresh[i] }))
    .sort((a, b) => (RARITIES.indexOf(b.c.rarity) - RARITIES.indexOf(a.c.rarity))
                 || (Number(b.isNew) - Number(a.isNew)));

  const lines = order.map(({ c, isNew }) =>
    `${RARITY[c.rarity].icon} **${c.name}**${c.number ? ` #${c.number}` : ''}` +
    ` — ${RARITY[c.rarity].label}${isNew ? '  ✨ NEW' : '  ·  dupe'}`);

  const newCount = fresh.filter(Boolean).length;
  const have = Object.keys(copies).filter(k => set.some(c => c.id === k)).length;
  const summary = {
    title: count > 1
      ? `${pack.emoji} ${nameOf(user)} opened ${count} × ${pack.name}`
      : `${pack.emoji} ${nameOf(user)} opened a ${pack.name}`,
    description: (count > 1
        ? `${pulled.length} cards · **${newCount}** new\n\n` : '') + lines.join('\n'),
    color: RARITY[best.rarity].colour,
    footer: { text: `${have}/${set.length} collected · ${paid.balance.toLocaleString('en-GB')} ` +
                    `${cfg.currency_emoji} left · dupes sell with /sell` },
  };
  return packEmbeds(summary, order.map(o => o.c), copies, new Set(
    order.filter(o => o.isNew).map(o => o.c.id)));
}

/* ── /sell ─────────────────────────────────────────────── */

/**
 * Sells duplicates only. The copy you keep is never sellable, so nobody
 * wakes up having dismantled their own collection, and a pile of dupes is
 * worth something instead of being dead weight.
 */
/**
 * The cards someone could give away: anything they hold more than one of.
 *
 * The last copy is never sellable or tradable, so a "spare" is copies - 1.
 * Shared by the sell and trade flows and by the command typeahead, which
 * should offer exactly the cards those flows will accept.
 */
export async function listSpares(env, userId) {
  if (!userId) return [];
  const rows = await env.DB.prepare(
    `SELECT driver_id, rarity, copies FROM card_collection
      WHERE user_id = ? AND class = ? AND copies > 1`).bind(String(userId), SET).all();
  return rows.results || [];
}

export async function sellCard(env, interaction, query, howMany, record) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const cfg = await settings(env);
  const values = parseJson(cfg.sell_values, {}) || {};
  const set = await fullSet(env, record);
  return sellFrom(env, user, query, howMany, cfg, values, set);
}

async function sellFrom(env, user, query, howMany, cfg, values, set) {
  const rows = await env.DB.prepare(
    `SELECT driver_id, rarity, copies FROM card_collection
      WHERE user_id = ? AND class = ? AND copies > 1`).bind(user.id, SET).all();
  const dupes = rows.results || [];
  const byId = {};
  set.forEach(c => { byId[c.id] = c; });
  // sell_values is the admin's explicit override; a rarity's own `sell` is
  // the default. Without the fallback a newly added rarity would be worth
  // nothing until someone remembered to edit the JSON as well.
  const price = r => Math.max(0, num(values[r], (RARITY[r] || {}).sell || 0));

  const q = String(query || '').trim().toLowerCase();

  // No name: show what's sellable and what it's worth.
  if (!q) {
    const sellable = dupes.filter(r => byId[r.driver_id]);
    if (!sellable.length) {
      return simple('No duplicates',
        'You have no spare cards. Your last copy of a card is never sellable.', BRAND);
    }
    const total = sellable.reduce((n, r) => n + (r.copies - 1) * price(byId[r.driver_id].rarity), 0);
    const lines = sellable
      .sort((a, b) => RARITIES.indexOf(byId[b.driver_id].rarity) - RARITIES.indexOf(byId[a.driver_id].rarity))
      .slice(0, 20)
      .map(r => {
        const c = byId[r.driver_id];
        return `${RARITY[c.rarity].icon} **${c.name}** ×${r.copies - 1} spare — ` +
               `${(price(c.rarity)).toLocaleString('en-GB')} ${cfg.currency_emoji} each`;
      });
    return {
      title: 'Spare cards',
      description: lines.join('\n') + (sellable.length > 20 ? `\n…and ${sellable.length - 20} more` : ''),
      color: BRAND,
      footer: { text: `All of it is worth ${total.toLocaleString('en-GB')} ${cfg.currency_emoji}` +
                      ' · sell one with /sell name:… · /sell name:all' },
    };
  }

  // `all` dumps every spare in one go.
  if (q === 'all') {
    const sellable = dupes.filter(r => byId[r.driver_id] && r.copies > 1);
    if (!sellable.length) return simple('No duplicates', 'Nothing spare to sell.', BRAND);
    let total = 0, cards = 0;
    const stmts = [];
    for (const r of sellable) {
      const spare = r.copies - 1;
      total += spare * price(byId[r.driver_id].rarity);
      cards += spare;
      stmts.push(env.DB.prepare(
        `UPDATE card_collection SET copies = 1
          WHERE user_id = ? AND class = ? AND driver_id = ?`).bind(user.id, SET, r.driver_id));
    }
    await env.DB.batch(stmts);
    const w = await adjust(env, user.id, total, `Sold ${cards} spare cards`, cfg);
    return {
      title: '💰 Sold the lot',
      description: `${cards} spare card${cards !== 1 ? 's' : ''} → ${money(total, cfg)}\n` +
                   `Balance: ${money(w.balance, cfg)}`,
      color: GOLD,
      footer: { text: 'One of each is still in your collection' },
    };
  }

  const card = set.find(c => c.name.toLowerCase() === q)
            || set.find(c => c.name.toLowerCase().includes(q))
            || set.find(c => String(c.number) === q);
  if (!card) return simple('No such card', `Nothing in the set matches “${query}”.`);

  const row = dupes.find(r => r.driver_id === card.id);
  const spare = row ? row.copies - 1 : 0;
  if (spare < 1) {
    return simple('Nothing spare',
      `You have no duplicate of **${card.name}**. Your last copy is never sellable.`);
  }

  const n = Math.max(1, Math.min(spare, Math.round(Number(howMany) || spare)));
  const take = n * price(card.rarity);

  await env.DB.prepare(
    `UPDATE card_collection SET copies = copies - ?
      WHERE user_id = ? AND class = ? AND driver_id = ? AND copies - ? >= 1`
  ).bind(n, user.id, SET, card.id, n).run();

  const w = await adjust(env, user.id, take, `Sold ${n}× ${card.name}`, cfg);

  const art = card.cardImage || card.photo;
  return {
    title: `💰 Sold ${n}× ${card.name}`,
    description: `${RARITY[card.rarity].icon} ${RARITY[card.rarity].label} → ${money(take, cfg)}\n` +
                 `Balance: ${money(w.balance, cfg)}`,
    color: GOLD,
    ...(art ? { thumbnail: { url: art } } : {}),
    footer: { text: `${spare - n} spare left · one copy stays in your collection` },
  };
}

/* ── Race prize money ──────────────────────────────────── */

/**
 * Pays the field after a result is announced. Only drivers with a Discord
 * account linked on their driver page get paid — there is nowhere to put the
 * money otherwise. Returns a short summary for the admin panel.
 *
 * Idempotent per round: the ledger reason carries the round, and a second
 * announce of the same round pays nobody twice.
 */
export async function payRace(env, cls, race, drivers) {
  const cfg = await settings(env);
  const table = parseJson(cfg.prize_table, []) || [];
  const finish = num(cfg.prize_finish, 0);
  const fastest = num(cfg.prize_fastest, 0);
  const round = race && (race.round ?? race.name) ;
  const tag = `R${round} ${classLabel(cls)}`;

  const already = await env.DB.prepare(
    `SELECT 1 FROM ledger WHERE reason LIKE ? LIMIT 1`).bind(`Prize money ${tag}%`).first();
  if (already) return { ok: true, paid: 0, total: 0, note: 'already paid' };

  const idOf = name => {
    const d = (drivers || []).find(x => x.name === name || x.id === name);
    return d && d.discordId ? String(d.discordId) : null;
  };
  const resName = res => (typeof res === 'string') ? res : (res && res.driver) || '';
  const resId = res => {
    if (res && typeof res === 'object' && res.driverId) {
      const d = (drivers || []).find(x => x.id === res.driverId);
      if (d && d.discordId) return String(d.discordId);
    }
    return idOf(resName(res));
  };

  const owed = {};
  (race.results || []).forEach((res, i) => {
    const uid = resId(res);
    if (!uid) return;
    const raw = (res && typeof res === 'object' && res.pos != null) ? res.pos : i + 1;
    if (String(raw).toUpperCase() === 'DNF') return;
    const pos = Number(raw);
    if (!Number.isFinite(pos)) return;
    owed[uid] = (owed[uid] || 0) + (num(table[pos - 1], 0) || finish);
  });
  if (race.fastestLap) {
    const uid = resId(race.fastestLap);
    if (uid) owed[uid] = (owed[uid] || 0) + fastest;
  }

  let total = 0;
  for (const [uid, amount] of Object.entries(owed)) {
    if (amount <= 0) continue;
    await adjust(env, uid, amount, `Prize money ${tag}`, cfg);
    total += amount;
  }
  return { ok: true, paid: Object.keys(owed).length, total };
}

/* ── Admin ─────────────────────────────────────────────── */

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 48) || `x${Date.now().toString(36)}`;

export async function adminConfig(env) {
  const [cfg, jobs, packs] = await Promise.all([settings(env), listJobs(env), listPackTypes(env)]);
  let cards = [];
  try {
    const rows = await env.DB.prepare(`SELECT * FROM custom_card ORDER BY sort, name`).all();
    cards = rows.results || [];
  } catch { /* not migrated */ }
  let allPacks = packs;
  try {
    const rows = await env.DB.prepare(`SELECT * FROM pack_type ORDER BY sort, price`).all();
    allPacks = rows.results || packs;
  } catch { /* use enabled-only */ }
  let allJobs = jobs;
  try {
    const rows = await env.DB.prepare(`SELECT * FROM job ORDER BY sort, min_pay`).all();
    allJobs = rows.results || jobs;
  } catch { /* use enabled-only */ }
  // The panel needs the whole ladder, not just the ids: it draws the
  // colours, the icons and the sell values.
  const rarities = await listRarities(env);
  return { settings: cfg, jobs: allJobs, packs: allPacks, cards,
           rarities: rarities.length ? rarities : RARITIES.map(id => ({ id, ...RARITY[id] })),
           coreRarities: CORE_RARITIES };
}

export async function setSettings(env, patch) {
  const stmts = [];
  for (const [k, v] of Object.entries(patch || {})) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, k)) continue;
    stmts.push(env.DB.prepare(
      `INSERT INTO econ_setting (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(k, String(v)));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return settings(env);
}

export async function savePack(env, p) {
  const id = slug(p.id || p.name);
  const odds = p.odds && typeof p.odds === 'object' ? JSON.stringify(p.odds)
             : (typeof p.odds === 'string' && p.odds.trim()) ? p.odds : null;
  const pool = Array.isArray(p.pool) && p.pool.length ? JSON.stringify(p.pool.map(String)) : null;
  await env.DB.prepare(
    `INSERT INTO pack_type (id, name, emoji, blurb, price, size, class, odds, guarantee, pool,
                            enabled, sort, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       name = excluded.name, emoji = excluded.emoji, blurb = excluded.blurb,
       price = excluded.price, size = excluded.size, class = excluded.class,
       odds = excluded.odds, guarantee = excluded.guarantee, pool = excluded.pool,
       enabled = excluded.enabled, sort = excluded.sort`
  ).bind(
    id, String(p.name || 'Pack').slice(0, 60), String(p.emoji || '🃏').slice(0, 8),
    String(p.blurb || '').slice(0, 200),
    Math.max(0, Math.round(num(p.price, 0))),
    Math.max(1, Math.min(20, Math.round(num(p.size, 5)))),
    SET, odds, RARITIES.includes(p.guarantee) ? p.guarantee : null, pool,
    p.enabled === false || p.enabled === 0 ? 0 : 1,
    Math.round(num(p.sort, 0)), Date.now()
  ).run();
  return id;
}

export async function deletePack(env, id) {
  await env.DB.prepare(`DELETE FROM pack_type WHERE id = ?`).bind(String(id)).run();
}

export async function saveCustomCard(env, c) {
  // Every custom id carries the prefix, so it can never collide with a
  // driver id inside card_collection.
  let id = String(c.id || '');
  if (!id.startsWith('c:')) id = 'c:' + slug(id || c.name);
  await env.DB.prepare(
    `INSERT INTO custom_card (id, class, name, subtitle, rarity, image, blurb, enabled, sort, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       class = excluded.class, name = excluded.name, subtitle = excluded.subtitle,
       rarity = excluded.rarity, image = excluded.image, blurb = excluded.blurb,
       enabled = excluded.enabled, sort = excluded.sort`
  ).bind(
    id, SET, String(c.name || 'Untitled').slice(0, 60), String(c.subtitle || '').slice(0, 80),
    RARITIES.includes(c.rarity) ? c.rarity : 'rare',
    String(c.image || '').slice(0, 500), String(c.blurb || '').slice(0, 300),
    c.enabled === false || c.enabled === 0 ? 0 : 1,
    Math.round(num(c.sort, 0)), Date.now()
  ).run();
  return id;
}

export async function deleteCustomCard(env, id) {
  const key = String(id);
  // The cards people pulled go too; leaving them would show a card nobody
  // can look at any more.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM custom_card WHERE id = ?`).bind(key),
    env.DB.prepare(`DELETE FROM card_collection WHERE driver_id = ?`).bind(key),
  ]);
}

/**
 * Delete several custom cards at once.
 *
 * Replacing a batch of card art means deleting a batch of old cards, and
 * one confirmation per card is how people end up clicking through
 * confirmations without reading them. One decision, one batch.
 *
 * D1 takes a limited number of statements in a batch, so this goes in
 * chunks. Each card is two statements: the card, and every copy anyone
 * pulled of it — leaving those would put a card in collections that
 * nothing can render.
 */
export async function deleteCustomCards(env, ids) {
  const keys = [...new Set((Array.isArray(ids) ? ids : [])
    .map(String).filter(Boolean))].slice(0, 200);
  if (!keys.length) return { deleted: 0 };

  const CHUNK = 25;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const slice = keys.slice(i, i + CHUNK);
    await env.DB.batch(slice.flatMap(key => [
      env.DB.prepare(`DELETE FROM custom_card WHERE id = ?`).bind(key),
      env.DB.prepare(`DELETE FROM card_collection WHERE driver_id = ?`).bind(key),
    ]));
  }
  return { deleted: keys.length };
}

export async function saveJob(env, j) {
  const id = slug(j.id || j.name);
  const lo = Math.max(0, Math.round(num(j.min_pay, 0)));
  const hi = Math.max(lo, Math.round(num(j.max_pay, lo)));
  await env.DB.prepare(
    `INSERT INTO job (id, name, emoji, blurb, min_pay, max_pay, cooldown_min, enabled, sort)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       name = excluded.name, emoji = excluded.emoji, blurb = excluded.blurb,
       min_pay = excluded.min_pay, max_pay = excluded.max_pay,
       cooldown_min = excluded.cooldown_min, enabled = excluded.enabled, sort = excluded.sort`
  ).bind(
    id, String(j.name || 'Job').slice(0, 60), String(j.emoji || '🔧').slice(0, 8),
    String(j.blurb || '').slice(0, 200), lo, hi,
    Math.max(1, Math.round(num(j.cooldown_min, 60))),
    j.enabled === false || j.enabled === 0 ? 0 : 1,
    Math.round(num(j.sort, 0))
  ).run();
  return id;
}

export async function deleteJob(env, id) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM job WHERE id = ?`).bind(String(id)),
    env.DB.prepare(`DELETE FROM work_log WHERE job = ?`).bind(String(id)),
  ]);
}

/* ── Rarities ──────────────────────────────────────────── */

export async function listRarities(env) {
  try {
    const rows = await env.DB.prepare(`SELECT * FROM rarity ORDER BY sort, id`).all();
    return rows.results || [];
  } catch { return []; }
}

/**
 * Create or update one rarity.
 *
 * The five built-ins can be renamed, recoloured and repriced, but their id
 * and their built_in flag are fixed: driver cards are assigned by id, so a
 * renamed id would orphan every card already holding it.
 */
export async function saveRarity(env, r) {
  const wanted = slug(r.id || r.label);
  const core = CORE_RARITIES.includes(wanted);
  // A new rarity defaults to the top of the ladder, which is where someone
  // adding one almost always means to put it.
  const existing = await listRarities(env);
  const top = existing.reduce((m, x) => Math.max(m, Number(x.sort) || 0), 0);

  await env.DB.prepare(
    `INSERT INTO rarity (id, label, colour, icon, weight, sort, sell, built_in)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       label = excluded.label, colour = excluded.colour, icon = excluded.icon,
       weight = excluded.weight, sort = excluded.sort, sell = excluded.sell`
  ).bind(
    wanted,
    String(r.label || wanted).slice(0, 40),
    /^#[0-9a-fA-F]{6}$/.test(String(r.colour || '')) ? String(r.colour) : '#9E9E9E',
    String(r.icon || '⚪').slice(0, 8),
    Math.max(0, Math.round(num(r.weight, 10))),
    Math.max(0, Math.round(num(r.sort, top + 10))),
    Math.max(0, Math.round(num(r.sell, 25))),
    core ? 1 : 0
  ).run();

  clearRarityCache();
  return wanted;
}

/**
 * Remove a rarity, and move anything wearing it back down the ladder.
 *
 * A card whose rarity no longer exists would fall out of every pack draw
 * and sell for nothing, so custom cards and collected copies are moved to
 * the next rarity down rather than left pointing at a hole.
 */
export async function deleteRarity(env, id) {
  const key = String(id);
  if (CORE_RARITIES.includes(key)) {
    throw new Error('the five built-in rarities cannot be deleted — driver cards are graded against them');
  }
  const all = await listRarities(env);
  const row = all.find(r => r.id === key);
  if (!row) return { moved: 0, to: null };

  // The nearest rarity below it, or the lowest there is.
  const below = all.filter(r => r.id !== key && (Number(r.sort) || 0) <= (Number(row.sort) || 0));
  const to = (below.length ? below[below.length - 1] : all.find(r => r.id !== key) || { id: 'common' }).id;

  const moved = await env.DB.prepare(
    `UPDATE custom_card SET rarity = ? WHERE rarity = ?`).bind(to, key).run();
  await env.DB.prepare(
    `UPDATE card_collection SET rarity = ? WHERE rarity = ?`).bind(to, key).run();
  await env.DB.prepare(`DELETE FROM rarity WHERE id = ?`).bind(key).run();

  clearRarityCache();
  return { moved: (moved.meta && moved.meta.changes) || 0, to };
}

/** Balances for the member list in the admin panel. */
export async function allWallets(env) {
  try {
    const rows = await env.DB.prepare(
      `SELECT user_id, balance, lifetime, updated_at FROM wallet ORDER BY balance DESC`).all();
    return (rows.results || []).map(r => ({
      ...r, balance: safeBalance(r.balance), lifetime: safeBalance(r.lifetime),
    }));
  } catch { return []; }
}

/**
 * Every command this handler answers.
 *
 * This is a gate, not a hint: index.js returns null for anything not on
 * the list, and the interaction then falls through to the league-data
 * handler, which does not know the name either and replies "unknown
 * command". So a command can be defined, registered with Discord, appear
 * in the picker, and still be dead — which is exactly what happened to
 * slots, higherlower, duel, lottery and ranked, each of which was written
 * and shipped without being added here.
 *
 * tests/routing.test.mjs now compares this against the registered command
 * list in both directions, so forgetting it again fails CI rather than
 * failing in the server.
 */
export const ECON_COMMANDS = ['work', 'daily', 'balance', 'pay', 'rich', 'shop', 'buy', 'sell',
                              'rob', 'blackjack', 'roulette', 'slots', 'higherlower',
                              'duel', 'lottery', 'ranked', 'odds', 'bet', 'mybets'];

/* ── Trading ───────────────────────────────────────────── */

/**
 * Card trading.
 *
 * A spare can only be sold back to the house, which makes every duplicate
 * worth exactly its sell price and nothing else. Trading makes a collection
 * something two people can work on: the card you will never use is the one
 * somebody else is missing.
 *
 * An offer is a row, not a message. The bot can restart, the other person
 * can answer an hour later, and nothing moves until they accept.
 *
 * Only duplicates can be offered or asked for. Trading away your only copy
 * of something is how people lose collections to a persuasive friend, and
 * the rule that your last copy is never sellable should not stop applying
 * because the buyer is a person rather than the house.
 */

const TRADE_WINDOW_MS = 48 * 60 * 60 * 1000;   // an offer nobody answers expires

/** How many spare copies someone has of one card. */
async function spareCount(env, userId, cardId) {
  const row = await env.DB.prepare(
    `SELECT copies FROM card_collection WHERE user_id = ? AND class = ? AND driver_id = ?`
  ).bind(String(userId), SET, String(cardId)).first();
  return row ? Math.max(0, row.copies - 1) : 0;
}

function findCard(set, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  return set.find(c => c.name.toLowerCase() === q)
      || set.find(c => c.name.toLowerCase().includes(q))
      || set.find(c => String(c.number) === q)
      || null;
}

/* ── /trade offer ──────────────────────────────────────── */
export async function offerTrade(env, interaction, toId, giveQ, wantQ, record) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");
  if (!toId) return simple('Trade with who?', 'Pick someone: `/trade offer user:@them give:… want:…`');
  if (String(toId) === String(user.id)) {
    return simple('That is you', 'Trading with yourself would not achieve much.');
  }

  const cfg = await settings(env);
  const set = await fullSet(env, record);
  const give = findCard(set, giveQ);
  const want = findCard(set, wantQ);
  if (!give) return simple('No such card', `Nothing in the set matches “${giveQ}”.`);
  if (!want) return simple('No such card', `Nothing in the set matches “${wantQ}”.`);
  if (give.id === want.id) return simple('Same card', 'That is the same card on both sides.');

  if (await spareCount(env, user.id, give.id) < 1) {
    return simple('You have no spare',
      `You need a duplicate of **${give.name}** to trade it away. Your last copy stays yours.`);
  }
  if (await spareCount(env, toId, want.id) < 1) {
    return simple('They have no spare',
      `<@${toId}> has no duplicate of **${want.name}** to give.`);
  }

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO trade (from_user, to_user, give_card, want_card, status, created_at)
     VALUES (?, ?, ?, ?, 'open', ?)`
  ).bind(String(user.id), String(toId), give.id, want.id, now).run();

  const row = await env.DB.prepare(
    `SELECT id FROM trade WHERE from_user = ? AND to_user = ? AND status = 'open'
      ORDER BY created_at DESC LIMIT 1`).bind(String(user.id), String(toId)).first();

  return {
    title: '🤝 Trade offered',
    description: `${nameOf(user)} offers <@${toId}>:\n\n` +
                 `**Gives** ${RARITY[give.rarity].icon} ${give.name}\n` +
                 `**Wants** ${RARITY[want.rarity].icon} ${want.name}\n\n` +
                 `<@${toId}> — \`/trade accept id:${row ? row.id : '?'}\` to take it, ` +
                 `\`/trade decline id:${row ? row.id : '?'}\` to turn it down.`,
    color: BRAND,
    footer: { text: 'Nothing moves until they accept · offers expire after 48 hours' },
  };
}

/* ── /trade list ───────────────────────────────────────── */
export async function listTrades(env, interaction, record) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const set = await fullSet(env, record);
  const byId = {};
  set.forEach(c => { byId[c.id] = c; });
  const nameOfCard = id => (byId[id] ? byId[id].name : 'a card that no longer exists');

  const cutoff = Date.now() - TRADE_WINDOW_MS;
  const rows = await env.DB.prepare(
    `SELECT * FROM trade WHERE status = 'open' AND created_at > ?
        AND (to_user = ? OR from_user = ?)
      ORDER BY created_at DESC LIMIT 15`
  ).bind(cutoff, String(user.id), String(user.id)).all();

  const list = rows.results || [];
  if (!list.length) {
    return simple('No open trades',
      'Offer one with `/trade offer user:@them give:… want:…`.', BRAND);
  }

  const incoming = list.filter(t => t.to_user === String(user.id));
  const outgoing = list.filter(t => t.from_user === String(user.id));
  const fields = [];
  if (incoming.length) fields.push({ name: `Waiting on you (${incoming.length})`,
    value: incoming.map(t =>
      `\`#${t.id}\` <@${t.from_user}> gives **${nameOfCard(t.give_card)}** ` +
      `for your **${nameOfCard(t.want_card)}**`).join('\n').slice(0, 1020) });
  if (outgoing.length) fields.push({ name: `Waiting on them (${outgoing.length})`,
    value: outgoing.map(t =>
      `\`#${t.id}\` you give **${nameOfCard(t.give_card)}** ` +
      `for <@${t.to_user}>'s **${nameOfCard(t.want_card)}**`).join('\n').slice(0, 1020) });

  return {
    title: 'Open trades',
    description: incoming.length
      ? 'Accept one with `/trade accept id:…`.'
      : 'Nothing needs your answer right now.',
    color: BRAND,
    fields,
  };
}

/* ── /trade accept ─────────────────────────────────────── */
export async function acceptTrade(env, interaction, id, record) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const t = await env.DB.prepare(`SELECT * FROM trade WHERE id = ?`).bind(Number(id) || 0).first();
  if (!t) return simple('No such trade', `There is no trade \`#${id}\`.`);
  if (t.to_user !== String(user.id)) {
    return simple('Not yours to accept', `Trade \`#${t.id}\` was offered to someone else.`);
  }
  if (t.status !== 'open') return simple('Already settled', `Trade \`#${t.id}\` is ${t.status}.`);
  if (Date.now() - t.created_at > TRADE_WINDOW_MS) {
    await env.DB.prepare(`UPDATE trade SET status = 'dead', closed_at = ? WHERE id = ?`)
      .bind(Date.now(), t.id).run();
    return simple('Too late', `Trade \`#${t.id}\` expired. Ask them to offer it again.`);
  }

  // Check both sides again at the moment of the swap. The spares that
  // existed when the offer was made may have been sold or traded since.
  if (await spareCount(env, t.from_user, t.give_card) < 1 ||
      await spareCount(env, t.to_user, t.want_card) < 1) {
    await env.DB.prepare(`UPDATE trade SET status = 'dead', closed_at = ? WHERE id = ?`)
      .bind(Date.now(), t.id).run();
    return simple('That one has gone',
      'One of those spare cards is no longer spare. The offer has been closed.');
  }

  const set = await fullSet(env, record);
  const byId = {};
  set.forEach(c => { byId[c.id] = c; });
  const give = byId[t.give_card], want = byId[t.want_card];
  if (!give || !want) {
    await env.DB.prepare(`UPDATE trade SET status = 'dead', closed_at = ? WHERE id = ?`)
      .bind(Date.now(), t.id).run();
    return simple('That card is gone', 'One of those cards is no longer in the set.');
  }

  const now = Date.now();
  const move = (fromUser, toUser, cardId, rarity) => ([
    env.DB.prepare(
      `UPDATE card_collection SET copies = copies - 1
        WHERE user_id = ? AND class = ? AND driver_id = ? AND copies - 1 >= 1`
    ).bind(fromUser, SET, cardId),
    env.DB.prepare(
      `INSERT INTO card_collection (user_id, class, driver_id, rarity, copies, first_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (user_id, class, driver_id)
       DO UPDATE SET copies = copies + 1`
    ).bind(toUser, SET, cardId, rarity, now),
  ]);

  await env.DB.batch([
    ...move(t.from_user, t.to_user, t.give_card, give.rarity),
    ...move(t.to_user, t.from_user, t.want_card, want.rarity),
    env.DB.prepare(`UPDATE trade SET status = 'done', closed_at = ? WHERE id = ?`).bind(now, t.id),
  ]);

  const best = RARITIES.indexOf(give.rarity) >= RARITIES.indexOf(want.rarity) ? give : want;
  const embed = {
    title: '🤝 Trade done',
    description: `<@${t.from_user}> ⇄ <@${t.to_user}>\n\n` +
                 `${RARITY[give.rarity].icon} **${give.name}** → <@${t.to_user}>\n` +
                 `${RARITY[want.rarity].icon} **${want.name}** → <@${t.from_user}>`,
    color: RARITY[best.rarity].colour,
    footer: { text: `Trade #${t.id}` },
  };
  const art = best.cardImage || best.photo;
  if (art) embed.thumbnail = { url: art };
  return embed;
}

/* ── /trade decline, /trade cancel ─────────────────────── */
export async function closeTrade(env, interaction, id, how) {
  const user = userOf(interaction);
  if (!user.id) return simple('Who are you?', "Couldn't read your Discord account.");

  const t = await env.DB.prepare(`SELECT * FROM trade WHERE id = ?`).bind(Number(id) || 0).first();
  if (!t) return simple('No such trade', `There is no trade \`#${id}\`.`);
  if (t.status !== 'open') return simple('Already settled', `Trade \`#${t.id}\` is ${t.status}.`);

  const mine = how === 'cancelled' ? t.from_user === String(user.id)
                                   : t.to_user === String(user.id);
  if (!mine) {
    return simple('Not yours',
      how === 'cancelled' ? 'You can only cancel a trade you offered.'
                          : 'You can only decline a trade offered to you.');
  }

  await env.DB.prepare(`UPDATE trade SET status = ?, closed_at = ? WHERE id = ?`)
    .bind(how, Date.now(), t.id).run();
  return simple(how === 'cancelled' ? 'Cancelled' : 'Declined',
    `Trade \`#${t.id}\` is closed. Nothing changed hands.`, GREY);
}

export const TRADE_VIEWS = ['offer', 'list', 'accept', 'decline', 'cancel'];

/* ── Card seasons ──────────────────────────────────────── */

/**
 * Ending a card season.
 *
 * Rarity comes from the championship, so archiving a racing season
 * re-rates the whole set to Common on its own. What happens to people's
 * collections is a separate decision and nobody had made it, so this makes
 * it one: archive and keep, or archive and clear.
 *
 * Either way a snapshot is taken first. Clearing without one would be the
 * single most destructive thing in the admin panel.
 */
const csSlug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 48) || `cs${Date.now().toString(36)}`;

export async function endCardSeason(env, { name, clear }) {
  const label = String(name || '').trim() || 'Card season';
  const id = csSlug(label);
  const now = Date.now();

  const rows = await env.DB.prepare(
    `SELECT user_id, driver_id, rarity, copies FROM card_collection WHERE class = ?`
  ).bind(SET).all();
  const held = rows.results || [];
  if (!held.length) throw new Error('nobody holds any cards — nothing to archive');

  const byUser = {};
  held.forEach(r => { byUser[r.user_id] = (byUser[r.user_id] || 0) + r.copies; });
  const top = Object.entries(byUser)
    .map(([user_id, cards]) => ({
      user_id, cards,
      unique: held.filter(h => h.user_id === user_id).length,
    }))
    .sort((a, b) => b.unique - a.unique || b.cards - a.cards)
    .slice(0, 10);

  // Snapshot in batches: a season's holdings can be thousands of rows and
  // D1 will not take them in one statement.
  const CHUNK = 50;
  for (let i = 0; i < held.length; i += CHUNK) {
    await env.DB.batch(held.slice(i, i + CHUNK).map(r => env.DB.prepare(
      `INSERT INTO card_season_holding (season_id, user_id, driver_id, rarity, copies)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (season_id, user_id, driver_id) DO UPDATE SET
         rarity = excluded.rarity, copies = excluded.copies`
    ).bind(id, r.user_id, r.driver_id, r.rarity, r.copies)));
  }

  await env.DB.prepare(
    `INSERT INTO card_season (id, name, ended_at, cleared, holders, cards, top)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       name = excluded.name, ended_at = excluded.ended_at, cleared = excluded.cleared,
       holders = excluded.holders, cards = excluded.cards, top = excluded.top`
  ).bind(id, label, now, clear ? 1 : 0, Object.keys(byUser).length,
         held.reduce((n, r) => n + r.copies, 0), JSON.stringify(top)).run();

  // Only now, with the snapshot written, is it safe to wipe anything.
  if (clear) {
    await env.DB.prepare(`DELETE FROM card_collection WHERE class = ?`).bind(SET).run();
    await env.DB.prepare(`DELETE FROM card_packs`).run();
  }

  return { id, name: label, cleared: Boolean(clear),
           holders: Object.keys(byUser).length,
           cards: held.reduce((n, r) => n + r.copies, 0) };
}

export async function listCardSeasons(env) {
  try {
    const rows = await env.DB.prepare(
      `SELECT id, name, ended_at, cleared, holders, cards, top
         FROM card_season ORDER BY ended_at DESC`).all();
    return (rows.results || []).map(r => ({
      ...r,
      top: (() => { try { return JSON.parse(r.top); } catch { return []; } })(),
    }));
  } catch { return []; }
}
