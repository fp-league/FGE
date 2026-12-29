/**
 * FGE API — Cloudflare Worker
 *
 * Holds the shared state the static site can't: DOTD votes and fantasy
 * entries. Keys live in Worker secrets and are never sent to the browser.
 *
 * What makes the results trustworthy:
 *  - one vote per person per race is a D1 PRIMARY KEY, not a client check
 *  - the Worker reads the league data itself and validates every write
 *    against it, so you can't vote on a race that hasn't run, vote for
 *    someone who wasn't in it, or submit fantasy picks after the results
 *    are already published
 *  - voters are identified by a salted hash of their IP; raw IPs are
 *    never stored
 */

import { verifyRequest, handleCommand, buildResults } from './discord.js';
import { recordView, viewStats, sweepViews } from './visits.js';
import { CLASSES, normClass, classLabel, announceChannel } from './classes.js';
import { openPack, showCollection, showMissing, showCard, showCollectors, grantPacks, CARD_VIEWS,
         loadRarities, giveCard, grantPackType, fullSet } from './cards.js';
import { COMMANDS } from './commands.js';
import { handleAutocomplete } from './autocomplete.js';
import { runAgent, defer } from './agent.js';
import { syncLivePost, isLive } from './livepost.js';
import { startRanked, showLadder, showRankedStats, sweepRanked } from './battle.js';
import { startDuel, buyTickets, showLottery, sweepDuels, runLotteryDraw }
  from './wagers.js';
import { startBlackjack, playRoulette, playSlots, startHiLo, handleComponent, sweepGames,
         showOdds, placeRaceBet, showMyBets } from './games.js';
import { repriceAll, listBooks, openBook, setBookStatus, settleBook, voidBook, deleteBook }
  from './book.js';
import { takeBackup, listBackups, readBackup, deleteBackup } from './backup.js';
import { listArchive, readArchive, saveArchive, deleteArchive } from './archive.js';
import {
  doWork, doDaily, showBalance, showRich, payUser, showShop, buyPack, sellCard,
  robUser, payRace, adminConfig, setSettings, savePack, deletePack, saveCustomCard,
  deleteCustomCard, deleteCustomCards, saveJob, deleteJob, allWallets, adjust, wallet, settings,
  money,
  ECON_COMMANDS, TRADE_VIEWS, endCardSeason, listCardSeasons,
  offerTrade, listTrades, acceptTrade, closeTrade,
  listRarities, saveRarity, deleteRarity, safeAmount,
} from './economy.js';

const MAX_NAME = 24;
const MAX_IDENT = 64;
const MAX_ENTRIES_PER_VOTER = 3;   // stops one person farming fantasy sign-ups
const LEAGUE_TTL_MS = 30_000;

const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;   // 3MB per image
// Per IP, and a backstop rather than the lock: /api/upload already requires
// the admin token. 40 was low enough that importing a folder of card art in
// one go tripped it, which read as a broken upload rather than a limit.
const UPLOADS_PER_HOUR = 300;
const ALLOWED_IMAGE_TYPES = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png':  'png',
  'image/gif':  'gif',
  'image/avif': 'avif',
};

/* ── helpers ─────────────────────────────────────────────── */

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const allow = allowed.includes('*')
    ? '*'
    : (allowed.includes(origin) ? origin : (allowed[0] || ''));
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    // X-Admin-Token must be listed, or the browser's preflight blocks any
    // admin request from the site with an opaque "Failed to fetch".
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, init, request, env) {
  return new Response(JSON.stringify(body), {
    status: (init && init.status) || 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders(request, env),
    },
  });
}

const bad = (msg, request, env, status = 400) =>
  json({ ok: false, error: msg }, { status }, request, env);

/** Salted hash of the caller's IP. Identifies a voter without storing an IP. */
async function voterHash(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
  const salt = env.VOTE_SALT || 'fge-unsalted';
  const buf = new TextEncoder().encode(`${ip}|${salt}`);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].slice(0, 16)
    .map(b => b.toString(16).padStart(2, '0')).join('');
}

/** League data, read with the read-only key and cached briefly. */
let leagueCache = { at: 0, data: null };
async function league(env) {
  const now = Date.now();
  if (leagueCache.data && now - leagueCache.at < LEAGUE_TTL_MS) return leagueCache.data;
  const res = await fetch(`https://api.jsonbin.io/v3/b/${env.BIN_ID}/latest`, {
    headers: { 'X-Access-Key': env.BIN_READ_KEY },
  });
  if (!res.ok) throw new Error('league fetch failed: ' + res.status);
  const body = await res.json();
  leagueCache = { at: now, data: body.record || {} };
  return leagueCache.data;
}



function findRace(data, cls, raceKey) {
  const races = (data && data[cls] && data[cls].races) || [];
  const key = String(raceKey);
  return races.find(r => String(r.round) === key) ||
         races.find(r => r.name === raceKey) || null;
}

const finishersOf = race =>
  ((race && race.results) || [])
    .map(r => (typeof r === 'string' ? r : r && r.driver))
    .filter(Boolean);

const driverNames = (data, cls) =>
  (((data && data[cls] && data[cls].drivers) || []).map(d => d.name).filter(Boolean));

const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

/* ── routes ──────────────────────────────────────────────── */

/** GET /api/dotd?class=gt3 — tallies for every race, plus this caller's own votes */
async function getDotd(request, env) {
  const cls = normClass(new URL(request.url).searchParams.get('class'));
  const me = await voterHash(request, env);

  const tally = await env.DB.prepare(
    `SELECT race, driver, COUNT(*) AS votes
       FROM dotd_votes WHERE class = ?
      GROUP BY race, driver`
  ).bind(cls).all();

  const mine = await env.DB.prepare(
    `SELECT race, driver FROM dotd_votes WHERE class = ? AND voter = ?`
  ).bind(cls, me).all();

  const races = {};
  for (const row of (tally.results || [])) {
    (races[row.race] ||= {})[row.driver] = row.votes;
  }
  const myVotes = {};
  for (const row of (mine.results || [])) myVotes[row.race] = row.driver;

  return json({ ok: true, races, myVotes }, null, request, env);
}

/** POST /api/dotd { class, race, driver } */
async function postDotd(request, env) {
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }

  const cls    = normClass(body.class);
  const race   = clean(body.race, MAX_IDENT);
  const driver = clean(body.driver, MAX_NAME * 2);
  if (!race || !driver) return bad('race and driver are required', request, env);

  let data;
  try { data = await league(env); }
  catch { return bad('could not reach league data, try again', request, env, 503); }

  // A DOTD vote only makes sense for a race that has actually been run,
  // and only for someone who was in it.
  const r = findRace(data, cls, race);
  if (!r) return bad('unknown race', request, env, 404);
  const ran = finishersOf(r);
  if (!ran.length) return bad('that race has no results yet', request, env, 409);
  if (!ran.includes(driver)) return bad('that driver was not in this race', request, env, 422);

  const me = await voterHash(request, env);
  const res = await env.DB.prepare(
    `INSERT INTO dotd_votes (class, race, voter, driver, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (class, race, voter) DO NOTHING`
  ).bind(cls, String(r.round ?? race), me, driver, Date.now()).run();

  const counted = (res.meta && res.meta.changes) > 0;

  const tally = await env.DB.prepare(
    `SELECT driver, COUNT(*) AS votes FROM dotd_votes
      WHERE class = ? AND race = ? GROUP BY driver`
  ).bind(cls, String(r.round ?? race)).all();

  const existing = await env.DB.prepare(
    `SELECT driver FROM dotd_votes WHERE class = ? AND race = ? AND voter = ?`
  ).bind(cls, String(r.round ?? race), me).first();

  const votes = {};
  for (const row of (tally.results || [])) votes[row.driver] = row.votes;

  return json({
    ok: true,
    counted,                                    // false => already voted
    myVote: existing ? existing.driver : null,
    votes,
  }, null, request, env);
}

/** GET /api/fantasy?class=gt3 — every entry, for scoring the leaderboard */
async function getFantasy(request, env) {
  const cls = normClass(new URL(request.url).searchParams.get('class'));
  const rows = await env.DB.prepare(
    `SELECT race, user_id, user_name, winner, fastest, updated_at
       FROM fantasy_entries WHERE class = ?`
  ).bind(cls).all();
  return json({ ok: true, entries: rows.results || [] }, null, request, env);
}

/** POST /api/fantasy { class, race, userId, userName, winner, fastest } */
async function postFantasy(request, env) {
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }

  const cls      = normClass(body.class);
  const race     = clean(body.race, MAX_IDENT);
  const userId   = clean(body.userId, MAX_IDENT);
  const userName = clean(body.userName, MAX_NAME);
  const winner   = clean(body.winner, MAX_NAME * 2);
  const fastest  = clean(body.fastest, MAX_NAME * 2);

  if (!race || !userId || !userName) {
    return bad('race, userId and userName are required', request, env);
  }

  let data;
  try { data = await league(env); }
  catch { return bad('could not reach league data, try again', request, env, 503); }

  const r = findRace(data, cls, race);
  if (!r) return bad('unknown race', request, env, 404);

  // Picks close the moment results exist — otherwise you could "predict"
  // a race that has already been scored.
  if (finishersOf(r).length) {
    return bad('picks are closed, that race already has results', request, env, 409);
  }

  const roster = driverNames(data, cls);
  if (winner  && !roster.includes(winner))  return bad('unknown driver for winner', request, env, 422);
  if (fastest && !roster.includes(fastest)) return bad('unknown driver for fastest lap', request, env, 422);

  const me = await voterHash(request, env);
  const key = String(r.round ?? race);

  // One person shouldn't be able to mint unlimited fantasy identities.
  const own = await env.DB.prepare(
    `SELECT COUNT(DISTINCT user_id) AS n FROM fantasy_entries
      WHERE class = ? AND race = ? AND voter = ? AND user_id <> ?`
  ).bind(cls, key, me, userId).first();
  if ((own && own.n) >= MAX_ENTRIES_PER_VOTER) {
    return bad('too many fantasy entries from here for this race', request, env, 429);
  }

  await env.DB.prepare(
    `INSERT INTO fantasy_entries
       (class, race, user_id, user_name, voter, winner, fastest, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (class, race, user_id) DO UPDATE SET
       user_name  = excluded.user_name,
       winner     = excluded.winner,
       fastest    = excluded.fastest,
       updated_at = excluded.updated_at`
  ).bind(cls, key, userId, userName, me, winner || null, fastest || null, Date.now()).run();

  return json({ ok: true, race: key, winner: winner || null, fastest: fastest || null },
    null, request, env);
}

/* ── image uploads (R2) ──────────────────────────────────── */

/**
 * POST /api/upload
 *   headers: Content-Type: image/*, X-Admin-Token: <token>
 *   body:    raw image bytes
 *   → { ok, url }
 *
 * Images live in R2 rather than in the JSONBin record, because a bin holds
 * only 1MB in total and that has to cover all the league data. The bin
 * stores just the returned URL.
 */
/** R2 if it's bound, otherwise KV. KV needs no card, so it's the default. */
const imageStore = env =>
  env.IMAGES ? 'r2' : (env.IMAGES_KV ? 'kv' : null);

async function postUpload(request, env) {
  const store = imageStore(env);
  if (!store) {
    return bad('image storage is not configured on this Worker', request, env, 501);
  }
  if (env.ADMIN_TOKEN) {
    const given = request.headers.get('X-Admin-Token') || '';
    if (given !== env.ADMIN_TOKEN) return bad('not authorised', request, env, 401);
  }

  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED_IMAGE_TYPES[type];
  if (!ext) return bad('unsupported image type: ' + (type || 'none'), request, env, 415);

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_UPLOAD_BYTES) {
    return bad(`image too large, max ${Math.round(MAX_UPLOAD_BYTES/1048576)}MB`, request, env, 413);
  }

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return bad('empty body', request, env);
  if (bytes.length > MAX_UPLOAD_BYTES) {
    return bad(`image too large, max ${Math.round(MAX_UPLOAD_BYTES/1048576)}MB`, request, env, 413);
  }

  // Cheap per-IP rate limit so the bucket can't be flooded.
  const who = await voterHash(request, env);
  const since = Date.now() - 3_600_000;
  try {
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM uploads WHERE voter = ? AND created_at > ?`
    ).bind(who, since).first();
    if ((recent && recent.n) >= UPLOADS_PER_HOUR) {
      return bad('upload limit reached, try again later', request, env, 429);
    }
  } catch { /* uploads table missing — don't block the upload on it */ }

  const key = `${new Date().toISOString().slice(0,10)}/${crypto.randomUUID()}.${ext}`;

  if (store === 'r2') {
    await env.IMAGES.put(key, bytes, {
      httpMetadata: {
        contentType: type,
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });
  } else {
    // KV values can be an ArrayBuffer; the content type rides along as metadata.
    await env.IMAGES_KV.put(key, bytes, { metadata: { type } });
  }

  try {
    await env.DB.prepare(
      `INSERT INTO uploads (key, voter, bytes, created_at) VALUES (?, ?, ?, ?)`
    ).bind(key, who, bytes.length, Date.now()).run();
  } catch { /* logging only */ }

  const base = String(env.IMAGE_BASE_URL || '').replace(/\/+$/, '');
  const url = base ? `${base}/${key}` : new URL(`/img/${key}`, request.url).toString();
  return json({ ok: true, url, key, bytes: bytes.length }, null, request, env);
}

/**
 * GET /img/<key> — serves an uploaded image.
 *
 * Responses are cached in Cloudflare's edge cache as well as the browser,
 * so a popular page doesn't spend a KV read per image per visitor.
 */
async function getImage(request, env, pathname) {
  const store = imageStore(env);
  if (!store) return new Response('not configured', { status: 501 });

  const key = decodeURIComponent(pathname.replace(/^\/img\//, ''));
  if (!key) return new Response('not found', { status: 404 });

  const cache = caches.default;
  const hit = await cache.match(request);
  if (hit) return hit;

  let body, type;
  if (store === 'r2') {
    const obj = await env.IMAGES.get(key);
    if (!obj) return new Response('not found', { status: 404 });
    body = await obj.arrayBuffer();
    type = (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
  } else {
    const got = await env.IMAGES_KV.getWithMetadata(key, { type: 'arrayBuffer' });
    if (!got || !got.value) return new Response('not found', { status: 404 });
    body = got.value;
    type = (got.metadata && got.metadata.type) || 'application/octet-stream';
  }

  const res = new Response(body, {
    headers: {
      'Content-Type': type,
      // Keys are random and never reused, so these are safe to cache forever.
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*',
    },
  });
  await cache.put(request, res.clone());
  return res;
}

/* ── live race control ───────────────────────────────────── */

const LIVE_STATUSES = ['idle','formation','green','sc','vsc','red','chequered','finished'];

/**
 * GET /api/discord/images?channel=ID — admin only.
 *
 * Walks a channel's history and returns every image it finds, as attachments
 * or as embeds. Paginates until it runs out or hits the cap, because the
 * interesting channel is usually the one with hundreds of posts in it.
 */
async function getDiscordImages(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  if (!env.DISCORD_TOKEN) return bad('no DISCORD_TOKEN secret', request, env, 503);

  const url = new URL(request.url);
  const channel = (url.searchParams.get('channel') || '').trim();
  if (!/^\d{5,25}$/.test(channel)) return bad('a channel id is required', request, env, 422);
  const cap = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 500));

  const auth = { Authorization: `Bot ${env.DISCORD_TOKEN}` };
  const out = [];
  const diag = { withContent: 0, withAttachments: 0, withEmbeds: 0 };
  let before = null, scanned = 0, pages = 0;

  while (out.length < cap && pages < 20) {
    pages++;
    const q = new URLSearchParams({ limit: '100' });
    if (before) q.set('before', before);
    const res = await fetch(
      `https://discord.com/api/v10/channels/${channel}/messages?${q}`, { headers: auth });
    if (!res.ok) {
      return bad(`Discord said ${res.status} — the bot may not be able to read that channel`,
        request, env, res.status === 403 ? 403 : 502);
    }
    const msgs = await res.json();
    if (!msgs.length) break;
    scanned += msgs.length;
    before = msgs[msgs.length - 1].id;

    for (const m of msgs) {
      // Diagnostic: without the Message Content intent Discord returns
      // messages with content, attachments and embeds all stripped, which
      // looks identical to a channel that simply has no images in it.
      if (m.content) diag.withContent++;
      if ((m.attachments || []).length) diag.withAttachments++;
      if ((m.embeds || []).length) diag.withEmbeds++;

      const author = (m.author && (m.author.global_name || m.author.username)) || '';
      for (const a of (m.attachments || [])) {
        if (a.content_type && !a.content_type.startsWith('image/')) continue;
        if (!a.content_type && !/\.(png|jpe?g|webp|gif)$/i.test(a.filename || '')) continue;
        out.push({ url: a.url, name: a.filename, w: a.width, h: a.height,
                   bytes: a.size, author, text: (m.content || '').slice(0, 200), at: m.timestamp });
      }
      for (const e of (m.embeds || [])) {
        const src = (e.image && e.image.url) || (e.thumbnail && e.thumbnail.url);
        if (src) out.push({ url: src, name: e.title || '', w: (e.image||e.thumbnail).width,
                            h: (e.image||e.thumbnail).height, author,
                            text: (m.content || '').slice(0, 200), at: m.timestamp });
      }
    }
  }

  // All three at zero across a busy channel means the intent, not an empty
  // channel - say so rather than reporting "no images found".
  const blind = scanned > 0 && !diag.withContent && !diag.withAttachments && !diag.withEmbeds;

  return json({
    ok: true, channel, scanned, found: out.length, diag,
    hint: blind
      ? 'Every message came back empty, which means the Message Content intent is off. ' +
        'Discord Developer Portal -> Bot -> Privileged Gateway Intents -> Message Content Intent.'
      : undefined,
    images: out.slice(0, cap),
  }, null, request, env);
}

/**
 * POST /api/cards/grant — admin only. Hands someone packs.
 * { userId, count } — the packs wait until they run /cards pack.
 */
async function postGrantPacks(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }

  const userId = String(body.userId || '').trim();
  if (!/^\d{5,25}$/.test(userId)) return bad('a Discord user id is required', request, env, 422);

  try {
    const out = await grantPacks(env, userId, body.count);
    return json({ ok: true, ...out }, null, request, env);
  } catch {
    return bad('card tables are not set up on this Worker yet', request, env, 503);
  }
}

/**
 * GET /api/discord/channels — admin only. Lists the text channels the bot
 * can see, so a channel can be chosen by name rather than by hunting for an
 * id in the Discord UI.
 */
async function getDiscordChannels(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  if (!env.DISCORD_TOKEN || !env.DISCORD_GUILD_ID) {
    return bad('DISCORD_TOKEN and DISCORD_GUILD_ID are needed', request, env, 503);
  }
  const res = await fetch(
    `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/channels`,
    { headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` } });
  if (!res.ok) return bad(`Discord said ${res.status}`, request, env, 502);

  const all = await res.json();
  const cats = {};
  all.filter(c => c.type === 4).forEach(c => { cats[c.id] = c.name; });

  // ?all=1 includes forums, voice and stage as well, plus active threads.
  // A channel people post images into is often a forum or a thread, and
  // filtering to plain text channels makes those invisible.
  const wide = new URL(request.url).searchParams.get('all') === '1';
  const TYPES = { 0:'text', 2:'voice', 4:'category', 5:'announcement',
                  10:'thread', 11:'thread', 12:'thread', 13:'stage', 15:'forum', 16:'media' };

  let threads = [];
  if (wide) {
    try {
      const t = await fetch(
        `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/threads/active`,
        { headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` } });
      if (t.ok) threads = (await t.json()).threads || [];
    } catch { /* threads are a bonus; carry on without them */ }
  }

  const keep = c => wide ? c.type !== 4 : (c.type === 0 || c.type === 5);

  return json({
    ok: true,
    channels: [...all.filter(keep), ...threads]
      .sort((a, b) => (a.position || 0) - (b.position || 0))
      .map(c => ({ id: c.id, name: '#' + c.name, kind: TYPES[c.type] || String(c.type),
                   category: cats[c.parent_id] || null })),
  }, null, request, env);
}

/**
 * POST /api/discord/register — admin only.
 *
 * Registers the slash commands using the bot token the Worker already holds.
 * The token is deliberately a Worker secret and nothing else, so without
 * this the only way to update commands is from whichever machine happens to
 * have a copy of it — which stops being true the moment you change PC.
 */
async function postRegisterCommands(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  if (!env.DISCORD_TOKEN) {
    return bad('no DISCORD_TOKEN secret on this Worker', request, env, 503);
  }

  const auth = { Authorization: `Bot ${env.DISCORD_TOKEN}` };

  // The application id is not stored anywhere; the token identifies it.
  const meRes = await fetch('https://discord.com/api/v10/applications/@me', { headers: auth });
  if (!meRes.ok) {
    return bad(`Discord rejected the bot token (${meRes.status})`, request, env, 502);
  }
  const me = await meRes.json();

  // A guild registration appears instantly; global can take an hour.
  const guild = new URL(request.url).searchParams.get('guild') || env.DISCORD_GUILD_ID;
  const url = guild
    ? `https://discord.com/api/v10/applications/${me.id}/guilds/${guild}/commands`
    : `https://discord.com/api/v10/applications/${me.id}/commands`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(COMMANDS),
  });

  const body = await res.json();
  if (!res.ok) {
    return json({ ok: false, error: 'Discord refused the command list', detail: body },
      { status: 502 }, request, env);
  }

  return json({
    ok: true,
    app: me.name,
    scope: guild ? `guild ${guild}` : 'global (up to an hour to appear)',
    registered: body.map(c => '/' + c.name),
  }, null, request, env);
}

/**
 * Maintenance. Checked before anything else, so no command half-runs
 * against a league that is mid-edit — a pack opened out of a set somebody
 * is rebuilding is a card people keep.
 *
 * Reads the setting every time rather than caching it: the point of a
 * switch is that flipping it takes effect, and one D1 read on a slash
 * command is nothing.
 */
async function maintenanceReply(env) {
  let cfg;
  try { cfg = await settings(env); } catch { return null; }
  if (String(cfg.maintenance) !== '1') return null;

  return {
    type: 4,
    data: {
      embeds: [{
        title: cfg.maintenance_title || 'ERROR',
        description: cfg.maintenance_message ||
          'FGE is being worked on right now. Everything is coming back shortly.',
        color: 0xE10600,
        footer: { text: 'FGE · fp-league.github.io/FGE' },
      }],
      allowed_mentions: { parse: [] },
    },
  };
}

/**
 * Turn whatever a command handler returned into a Discord reply.
 *
 * Most return one embed. A pack returns { embeds: [...] } so each card's art
 * gets its own embed and is actually visible; the footer belongs on the
 * summary, which is the first of them.
 */
/**
 * Turn whatever a handler returned into an interaction response.
 *
 * Three shapes arrive here. A bare embed, which is the common case and
 * gets wrapped. A full { type, data } response, from handlers that
 * replace the message a button was on — those go through untouched. And
 * an object carrying embeds alongside buttons, a ping or a flag.
 *
 * That third shape used to lose everything except the embeds, because
 * this only ever copied `embeds` across. The result was a challenge
 * posted with no buttons on it and no way to accept — which is what
 * happened to /ranked, and would have happened to /duel the moment
 * anybody used it. Each key is now carried over if the handler set one.
 */
function embedReply(out) {
  if (out && typeof out.type === 'number' && out.data) return out;
  const embeds = Array.isArray(out.embeds) ? out.embeds.slice(0, 10) : [out];
  const head = embeds[0];
  head.footer = head.footer || { text: 'FGE' };
  head.footer.text += ' · fp-league.github.io/FGE';
  const data = {
    embeds,
    // Mentioning a collector should not ping them, unless the handler
    // deliberately wants to — a challenge nobody is told about is no
    // challenge.
    allowed_mentions: out.allowed_mentions || { parse: [] },
  };
  if (out.content) data.content = out.content;
  if (out.components) data.components = out.components;
  if (out.flags) data.flags = out.flags;
  return { type: 4, data };
}

export { embedReply as __embedReply };

/**
 * Commands that have a branch of their own, ahead of the economy gate.
 * Exported purely so the routing test can account for every registered
 * command: between this, ECON_COMMANDS and DATA_VIEWS, every name in
 * COMMANDS must be claimed by exactly one handler.
 */
export const OWN_BRANCH_COMMANDS = ['cards', 'trade', 'agent'];

/**
 * Trading cards. Returns null when the interaction is not a card command, so
 * the caller falls through to the ordinary synchronous commands.
 */
async function handleCards(interaction, record, env) {
  const data = interaction.data || {};
  if (data.name !== 'cards') return null;

  const sub = (data.options || []).find(o => o.type === 1) || (data.options || [])[0];
  const view = (sub && sub.name) || '';
  if (!CARD_VIEWS.includes(view)) return null;

  const opts = (sub && sub.options) || [];
  const pick = n => (opts.find(o => o.name === n) || {}).value;

  let embed;
  try {
    switch (view) {
      case 'pack':       embed = await openPack(env, interaction, record); break;
      case 'collection': embed = await showCollection(env, interaction, record, pick('user')); break;
      case 'missing':    embed = await showMissing(env, interaction, record, pick('user')); break;
      case 'card':       embed = await showCard(env, interaction, record, pick('name')); break;
      case 'collectors': embed = await showCollectors(env, record); break;
    }
  } catch (err) {
    // Almost always the tables not existing yet; say so rather than failing silently.
    return { type: 4, data: { content:
      'Cards are not set up on the server yet — the card tables are missing.' } };
  }

  return embedReply(embed);
}

/**
 * Economy commands. Same shape as handleCards: returns null when the
 * interaction isn't one of ours so the caller falls through.
 */
async function handleEconomy(interaction, record, env) {
  const data = interaction.data || {};
  const name = data.name || '';

  // /trade is a group of subcommands, so the options live a level down.
  if (name === 'trade') {
    const sub = (data.options || []).find(o => o.type === 1) || (data.options || [])[0];
    const view = (sub && sub.name) || '';
    if (!TRADE_VIEWS.includes(view)) return null;
    const o = (sub && sub.options) || [];
    const take = n => (o.find(x => x.name === n) || {}).value;
    let embed;
    try {
      switch (view) {
        case 'offer':   embed = await offerTrade(env, interaction, take('user'),
                                  take('give'), take('want'), record); break;
        case 'list':    embed = await listTrades(env, interaction, record); break;
        case 'accept':  embed = await acceptTrade(env, interaction, take('id'), record); break;
        case 'decline': embed = await closeTrade(env, interaction, take('id'), 'declined'); break;
        case 'cancel':  embed = await closeTrade(env, interaction, take('id'), 'cancelled'); break;
      }
    } catch (err) {
      return { type: 4, data: { content:
        'Trading is not set up on the server yet — the trade table is missing.' } };
    }
    return embed ? embedReply(embed) : null;
  }

  if (!ECON_COMMANDS.includes(name)) return null;

  const opts = data.options || [];
  const pick = n => (opts.find(o => o.name === n) || {}).value;

  let embed;
  try {
    switch (name) {
      case 'work':    embed = await doWork(env, interaction, pick('job')); break;
      case 'daily':   embed = await doDaily(env, interaction); break;
      case 'balance': embed = await showBalance(env, interaction, pick('user')); break;
      case 'pay':     embed = await payUser(env, interaction, pick('user'), pick('amount')); break;
      case 'rob':     embed = await robUser(env, interaction, pick('user')); break;
      case 'blackjack': embed = await startBlackjack(env, interaction, pick('bet')); break;
      case 'roulette':  embed = await playRoulette(env, interaction, pick('on'), pick('bet')); break;
      case 'slots':     embed = await playSlots(env, interaction, pick('bet')); break;
      case 'higherlower': embed = await startHiLo(env, interaction, pick('bet')); break;
      case 'duel':      embed = await startDuel(env, interaction, pick('who'), pick('bet')); break;
      case 'ranked': {
        // Subcommands arrive as a nested option, so the arguments of the
        // one that was used live a level down from the usual place.
        const sub = ((interaction.data.options || [])[0] || {});
        const subOpt = n => ((sub.options || []).find(o => o.name === n) || {}).value;
        if (sub.name === 'ladder')      embed = await showLadder(env);
        else if (sub.name === 'stats')  embed = await showRankedStats(env, interaction, subOpt('who'));
        else                            embed = await startRanked(env, interaction, subOpt('who'));
        break;
      }
      case 'lottery': {
        const what = ((interaction.data.options || [])[0] || {}).name;
        const opts = ((interaction.data.options || [])[0] || {}).options || [];
        const howMany = (opts.find(o => o.name === 'tickets') || {}).value;
        embed = what === 'buy' ? await buyTickets(env, interaction, howMany)
                               : await showLottery(env, interaction);
        break;
      }
      case 'odds':      embed = await showOdds(env, interaction, normClass(pick('class'))); break;
      case 'bet':       embed = await placeRaceBet(env, interaction, normClass(pick('class')),
                                                   pick('driver'), pick('amount')); break;
      case 'mybets':    embed = await showMyBets(env, interaction); break;
      case 'rich':    embed = await showRich(env); break;
      case 'shop':    embed = await showShop(env, interaction); break;
      case 'buy':     embed = await buyPack(env, interaction, pick('pack'), record,
                                             pick('amount')); break;
      case 'sell':    embed = await sellCard(env, interaction, pick('name'),
                                             pick('amount'), record); break;
      default: return null;
    }
  } catch (err) {
    // Almost always the economy migration not having run yet. Say which,
    // rather than leaving a slash command that silently does nothing.
    return { type: 4, data: { content:
      'The economy is not set up on the server yet — the wallet tables are missing. ' +
      'An admin needs to deploy the latest migrations.' } };
  }
  if (!embed) return null;

  return embedReply(embed);
}

/**
 * Admin economy endpoints. One route with an `action`, because the panel
 * does a dozen small writes and a dozen near-identical routes would be
 * worse than one switch.
 */
async function postEcon(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }
  const action = String(body.action || '');
  await loadRarities(env);

  try {
    switch (action) {
      case 'credit': {
        const userId = String(body.userId || '').trim();
        if (!/^\d{5,25}$/.test(userId)) return bad('a Discord user id is required', request, env, 422);
        if (!Number.isFinite(Number(body.amount))) {
          return bad('that amount is not a number', request, env, 422);
        }
        const delta = safeAmount(body.amount);
        if (!delta) return bad('amount must not be zero', request, env, 422);
        const out = await adjust(env, userId, delta,
          String(body.reason || (delta > 0 ? 'Admin gift' : 'Admin adjustment')));
        if (!out) {
          const w = await wallet(env, userId);
          return bad(`they only have ${w.balance}`, request, env, 409);
        }
        return json({ ok: true, ...out }, null, request, env);
      }
      /**
       * One admin hand-out for all three things.
       *
       * Credits ADD rather than set — setBalance already sets, and working
       * out "they have 1,240, I want to give them 500, so type 1,740" is
       * exactly the arithmetic a computer should be doing. Both still
       * exist because correcting a balance and rewarding someone are
       * different jobs.
       */
      case 'give': {
        const userId = String(body.userId || '').trim();
        if (!/^\d{5,25}$/.test(userId)) {
          return bad('a Discord user id is required', request, env, 422);
        }
        const what = String(body.what || '');

        // No ceiling on a gift beyond the point where the number stops
        // being one. Past 2^53 JavaScript cannot tell 9007199254740993
        // from ...92, so a balance above it is quietly wrong rather than
        // large, and Infinity or NaN would go into the column as nonsense.
        // Packs and cards clamp themselves lower, because each one is a row.
        const asked = Number(body.amount);
        if (!Number.isFinite(asked)) {
          return bad('that amount is not a number', request, env, 422);
        }
        const count = Math.max(1, safeAmount(asked, 1));

        if (what === 'credits') {
          const out = await adjust(env, userId, count,
            String(body.reason || 'A gift from the stewards').slice(0, 80));
          if (!out) return bad('could not change that balance', request, env, 500);
          return json({ ok: true, what, amount: count, balance: out.balance },
                      null, request, env);
        }

        if (what === 'pack') {
          const out = await grantPackType(env, userId, body.id, count);
          return json({ ok: true, what, amount: out.granted,
                        name: out.pack.name, waiting: out.waiting }, null, request, env);
        }

        if (what === 'card') {
          await loadRarities(env);
          const record = await league(env).catch(() => ({}));
          const out = await giveCard(env, userId, body.id, count, record);
          return json({ ok: true, what, amount: out.given,
                        name: out.card.name, nowHolds: out.nowHolds }, null, request, env);
        }

        return bad('give what? credits, pack or card', request, env, 422);
      }

      /** The cards and packs the GIVE panel can choose from. */
      case 'givable': {
        await loadRarities(env);
        const record = await league(env).catch(() => ({}));
        const [set, packs] = await Promise.all([
          fullSet(env, record).catch(() => []),
          env.DB.prepare(`SELECT id, name, emoji, price FROM pack_type ORDER BY sort, name`)
            .all().then(r => r.results || []).catch(() => []),
        ]);
        return json({ ok: true, packs,
                      cards: set.map(c => ({ id: c.id, name: c.name, rarity: c.rarity,
                                             team: c.team || '' })) },
                    null, request, env);
      }

      case 'setBalance': {
        const userId = String(body.userId || '').trim();
        if (!/^\d{5,25}$/.test(userId)) return bad('a Discord user id is required', request, env, 422);
        if (!Number.isFinite(Number(body.amount))) {
          return bad('that amount is not a number', request, env, 422);
        }
        const want = Math.max(0, safeAmount(body.amount));
        const w = await wallet(env, userId);
        const out = await adjust(env, userId, want - w.balance, 'Admin set balance');
        return json({ ok: true, ...(out || w) }, null, request, env);
      }
      case 'savePack':   return json({ ok: true, id: await savePack(env, body.pack || {}) }, null, request, env);
      case 'deletePack': await deletePack(env, body.id); return json({ ok: true }, null, request, env);
      case 'saveCard':   return json({ ok: true, id: await saveCustomCard(env, body.card || {}) }, null, request, env);
      case 'deleteCard': await deleteCustomCard(env, body.id); return json({ ok: true }, null, request, env);
      case 'deleteCards':
        return json({ ok: true, ...(await deleteCustomCards(env, body.ids)) }, null, request, env);
      case 'saveJob':    return json({ ok: true, id: await saveJob(env, body.job || {}) }, null, request, env);
      case 'deleteJob':  await deleteJob(env, body.id); return json({ ok: true }, null, request, env);
      // ── Betting ──
      case 'books':
        return json({ ok: true, books: await listBooks(env) }, null, request, env);
      case 'openBook': {
        const b = body.book || {};
        const out = await openBook(env, {
          cls: b.cls, round: b.round, race: b.race,
          margin: b.margin, runners: b.runners || [],
        });
        return json({ ok: true, book: out, books: await listBooks(env) }, null, request, env);
      }
      case 'bookStatus':
        await setBookStatus(env, body.id, body.status);
        return json({ ok: true, books: await listBooks(env) }, null, request, env);
      case 'settleBook': {
        // Paying out is the one thing in here that moves money, so it goes
        // through the same adjust() every other payment does.
        const out = await settleBook(env, body.id, body.winner,
          (uid, amount, why) => adjust(env, uid, amount, why));
        return json({ ok: true, ...out, books: await listBooks(env) }, null, request, env);
      }
      case 'voidBook': {
        const out = await voidBook(env, body.id,
          (uid, amount, why) => adjust(env, uid, amount, why));
        return json({ ok: true, ...out, books: await listBooks(env) }, null, request, env);
      }
      case 'deleteBook':
        await deleteBook(env, body.id);
        return json({ ok: true, books: await listBooks(env) }, null, request, env);

      case 'saveRarity': return json({ ok: true, id: await saveRarity(env, body.rarity || {}),
                                       rarities: await listRarities(env) }, null, request, env);
      case 'deleteRarity': {
        // Says what it moved: deleting a rarity re-grades every card that
        // was wearing it, and silently re-grading someone's collection
        // would be a nasty surprise.
        const out = await deleteRarity(env, body.id);
        return json({ ok: true, ...out, rarities: await listRarities(env) }, null, request, env);
      }
      case 'settings':   return json({ ok: true, settings: await setSettings(env, body.settings || {}) }, null, request, env);
      case 'endCardSeason': {
        const out = await endCardSeason(env, { name: body.name, clear: body.clear === true });
        return json({ ok: true, ...out }, null, request, env);
      }
      default: return bad('unknown action', request, env, 422);
    }
  } catch (err) {
    return json({ ok: false, error: 'economy tables are not set up on this Worker yet',
      detail: String(err && err.message || err) }, { status: 503 }, request, env);
  }
}

/**
 * Backups. Admin only, and read-only as far as the league is concerned —
 * the Worker has no write key for the bin, so the worst this can do is hand
 * the panel a copy of an old season.
 */
async function handleBackups(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  const url = new URL(request.url);

  try {
    if (request.method === 'GET') {
      const key = url.searchParams.get('key');
      if (key) {
        // The snapshot itself, as the record the panel will write back.
        return new Response(await readBackup(env, key), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders(request, env) },
        });
      }
      return json({ ok: true, backups: await listBackups(env) }, null, request, env);
    }

    if (request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { /* an empty body means "take one" */ }
      if (body.action === 'delete') {
        await deleteBackup(env, body.key);
        return json({ ok: true }, null, request, env);
      }
      const out = await takeBackup(env, body.kind || 'manual');
      return json({ ok: true, ...out }, null, request, env);
    }
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) },
      { status: 503 }, request, env);
  }
  return bad('not found', request, env, 404);
}

/**
 * Past seasons. Listing and reading are public — an archive nobody can see
 * is just a backup — while writing and deleting need the admin token.
 */
async function handleArchive(request, env) {
  const url = new URL(request.url);
  const admin = !env.ADMIN_TOKEN || request.headers.get('X-Admin-Token') === env.ADMIN_TOKEN;

  try {
    if (request.method === 'GET') {
      const id = url.searchParams.get('id');
      if (id) {
        return new Response(await readArchive(env, id), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders(request, env) },
        });
      }
      const cls = url.searchParams.get('class');
      return json({ ok: true, seasons: await listArchive(env, cls ? normClass(cls) : null) },
        null, request, env);
    }

    if (request.method === 'POST') {
      if (!admin) return bad('not authorised', request, env, 401);
      let body;
      try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }
      if (body.action === 'delete') {
        await deleteArchive(env, body.id);
        return json({ ok: true }, null, request, env);
      }
      const out = await saveArchive(env, {
        cls: body.class, name: body.name, record: body.record, summary: body.summary,
      });
      return json({ ok: true, ...out }, null, request, env);
    }
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) },
      { status: 503 }, request, env);
  }
  return bad('not found', request, env, 404);
}

/**
 * Driver signups. Anyone can post one; only an admin can read or judge them.
 *
 * A signup is not a driver. It waits in a queue until a person decides, so
 * the public form can never put a name on the grid by itself — and the
 * answers are only ever shown in the admin panel, because a signup carries
 * somebody's Discord handle.
 */
const SIGNUPS_PER_HOUR = 3;

async function handleSignups(request, env) {
  const admin = !env.ADMIN_TOKEN || request.headers.get('X-Admin-Token') === env.ADMIN_TOKEN;

  try {
    if (request.method === 'GET') {
      if (!admin) return bad('not authorised', request, env, 401);
      const rows = await env.DB.prepare(
        `SELECT id, name, discord, fortnite, class, experience, note, status, created_at
           FROM signup ORDER BY (status = 'new') DESC, created_at DESC LIMIT 200`).all();
      return json({ ok: true, signups: rows.results || [] }, null, request, env);
    }

    if (request.method !== 'POST') return bad('not found', request, env, 404);

    let body;
    try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }

    // Admin actions on an existing signup.
    if (body.action) {
      if (!admin) return bad('not authorised', request, env, 401);
      if (body.action === 'status') {
        const st = ['new', 'accepted', 'declined'].includes(body.status) ? body.status : 'new';
        await env.DB.prepare(`UPDATE signup SET status = ? WHERE id = ?`)
          .bind(st, Number(body.id) || 0).run();
        return json({ ok: true }, null, request, env);
      }
      if (body.action === 'delete') {
        await env.DB.prepare(`DELETE FROM signup WHERE id = ?`).bind(Number(body.id) || 0).run();
        return json({ ok: true }, null, request, env);
      }
      return bad('unknown action', request, env, 422);
    }

    // A new signup from the public form.
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 40) {
      return bad('a name between 2 and 40 characters is required', request, env, 422);
    }
    const discord = String(body.discord || '').trim().slice(0, 40);
    if (!discord) return bad('a Discord name is required', request, env, 422);

    const who = await voterHash(request, env);
    const since = Date.now() - 3_600_000;
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM signup WHERE voter = ? AND created_at > ?`
    ).bind(who, since).first();
    if ((recent && recent.n) >= SIGNUPS_PER_HOUR) {
      return bad('you have already signed up — give us a chance to read it', request, env, 429);
    }

    await env.DB.prepare(
      `INSERT INTO signup (name, discord, fortnite, class, experience, note, created_at, voter)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      name, discord,
      String(body.fortnite || '').trim().slice(0, 40),
      normClass(body.class),
      String(body.experience || '').trim().slice(0, 40),
      String(body.note || '').trim().slice(0, 500),
      Date.now(), who
    ).run();

    return json({ ok: true }, null, request, env);
  } catch (err) {
    return json({ ok: false, error: 'signups are not set up on this Worker yet' },
      { status: 503 }, request, env);
  }
}

/** GET /api/econ — admin only. Everything the panel needs in one call. */
async function getEcon(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  try {
    await loadRarities(env);
    const cfg = await adminConfig(env);
    return json({ ok: true, ...cfg, wallets: await allWallets(env),
                  cardSeasons: await listCardSeasons(env),
                  books: await listBooks(env) }, null, request, env);
  } catch (err) {
    return json({ ok: false, error: 'economy tables are not set up on this Worker yet' },
      { status: 503 }, request, env);
  }
}

/** GET /api/econ/public — no auth. The site reads custom cards from here. */
async function getEconPublic(request, env) {
  try {
    const rows = await env.DB.prepare(
      `SELECT id, name, subtitle, rarity, image, blurb
         FROM custom_card WHERE enabled = 1 ORDER BY sort, name`).all();
    let packs = [];
    try {
      const p = await env.DB.prepare(
        `SELECT id, name, emoji, blurb, price, size, guarantee, odds
           FROM pack_type WHERE enabled = 1 ORDER BY sort, price`).all();
      packs = p.results || [];
    } catch { /* optional */ }
    // The jobs go out too: the site's shop is no use without the half that
    // says how to afford any of it.
    let jobs = [];
    try {
      const j = await env.DB.prepare(
        `SELECT id, name, emoji, blurb, min_pay, max_pay, cooldown_min
           FROM job WHERE enabled = 1 ORDER BY sort, min_pay`).all();
      jobs = j.results || [];
    } catch { /* optional */ }
    let rarities = [];
    try { rarities = await listRarities(env); } catch { /* optional */ }
    return json({ ok: true, cards: rows.results || [], packs, jobs, rarities,
                  settings: await settings(env) }, null, request, env);
  } catch {
    // Not an error for the site — it just means there are no custom cards.
    // The settings still go out, because the maintenance switch lives in
    // them and a site that cannot read it would never put the screen up.
    let cfg = {};
    try { cfg = await settings(env); } catch { /* defaults are fine */ }
    return json({ ok: true, cards: [], packs: [], settings: cfg }, null, request, env);
  }
}

/**
 * POST /api/announce — admin only. Posts a race classification to Discord.
 *
 * The admin panel sends only {class, round}; the Worker reads the result out
 * of the league record itself, so nothing can post a classification that
 * isn't actually saved, and the embed is built by the same code the
 * /results command uses. The site and the server can't disagree.
 */
async function postAnnounce(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }
  const cls = normClass(body.class);
  const round = body.round;

  // Results are per class, and most servers keep a channel per class, so a
  // class-specific channel wins over the shared one when it is set.
  // Resolved after cls exists, obviously.
  const channel = announceChannel(env, cls)
                  || env.ANNOUNCE_CHANNEL_ID;

  // Either route works. The bot token is preferred because the Worker
  // already has it — a webhook means setting another secret, and posting as
  // the bot keeps one identity in the channel rather than two.
  const viaBot = Boolean(env.DISCORD_TOKEN && channel);
  if (!viaBot && !env.DISCORD_WEBHOOK_URL) {
    return bad('set ANNOUNCE_CHANNEL_GT3 / ANNOUNCE_CHANNEL_GT4 in wrangler.toml ' +
      '(or a DISCORD_WEBHOOK_URL secret)', request, env, 503);
  }

  // The admin just wrote to the bin; the cached copy is a few seconds stale.
  leagueCache = { at: 0, data: null };

  let data;
  try { data = await league(env); }
  catch { return bad('could not reach league data, try again', request, env, 503); }

  const cd = data[cls];
  if (!cd) return bad('unknown class', request, env, 404);

  const embed = buildResults(cd, cls, round);
  if (!embed || !embed.description) {
    return bad('no result to post for that round', request, env, 404);
  }

  const payload = { embeds: [{ ...embed, timestamp: new Date().toISOString() }] };

  const res = viaBot
    ? await fetch(`https://discord.com/api/v10/channels/${channel}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    : await fetch(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'FGE', ...payload }),
      });

  if (!res.ok) {
    const detail = await res.text();
    return json({ ok: false, error: `Discord rejected the post (${res.status})`,
      detail: detail.slice(0, 300), via: viaBot ? 'bot' : 'webhook' },
      { status: 502 }, request, env);
  }
  // Prize money, once the post has actually gone out. Only drivers with a
  // Discord account linked on their driver page can be paid; the rest is
  // nobody's money. Paying is idempotent per round, so re-announcing a
  // result doesn't pay the field twice.
  let prize = null;
  if (body.prize !== false) {
    try {
      // Mirror buildResults: no round given means the latest race that has
      // a classification, not "no race".
      const scored = (cd.races || []).filter(r => (r.results || []).length);
      const race = round != null ? findRace(data, cls, round) : scored[scored.length - 1];
      if (race) prize = await payRace(env, cls, race, cd.drivers || []);
    } catch (err) {
      prize = { ok: false, error: String(err && err.message || err) };
    }
  }

  return json({ ok: true, posted: embed.title, via: viaBot ? 'bot' : 'webhook', prize },
    null, request, env);
}

/**
 * The stream graphics row. Returns nulls rather than throwing when the
 * table has not been migrated yet, so an overlay on an older Worker keeps
 * showing the timing tower instead of going blank.
 */
async function graphicsRow(env) {
  try {
    const g = await env.DB.prepare(
      `SELECT lower, flash, battle FROM race_graphics WHERE id = 'live'`).first();
    const parse = v => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
    return { lower: parse(g && g.lower), flash: parse(g && g.flash), battle: parse(g && g.battle) };
  } catch { return { lower: null, flash: null, battle: null }; }
}

/**
 * The session as everything else wants it.
 *
 * Shared by the public endpoint, the admin write path and the minute
 * tick, so the Discord message is built from exactly the state the site
 * is showing rather than from a second reading of the same table.
 * Returns null when race control has never been set up.
 */
async function currentLive(env) {
  let row;
  try {
    row = await env.DB.prepare(
      `SELECT class, mode, round, race_name, track, status, message,
              lights_out, duration_min, running, updated_at
         FROM race_control WHERE id = 'live'`
    ).first();
  } catch {
    return null;
  }
  if (!row) return { status: 'idle', running: [] };

  let running = [];
  try { running = JSON.parse(row.running || '[]'); } catch {}

  return {
    status: row.status || 'idle',
    mode: row.mode || 'race',          // 'race' | 'quali'
    class: row.class || null,
    round: row.round ?? null,
    raceName: row.race_name || null,
    track: row.track || null,
    message: row.message || '',
    lightsOut: row.lights_out || null,
    durationMin: row.duration_min || null,
    running,
    updatedAt: row.updated_at || 0,
  };
}

/** GET /api/live — public. The overlay and the site both read this. */
async function getLive(request, env) {
  const live = await currentLive(env);
  if (!live) return bad('race control is not set up on this Worker yet', request, env, 503);

  return json({
    ok: true,
    ...live,
    graphics: await graphicsRow(env),
    now: Date.now(),                 // lets clients correct for clock drift
  }, null, request, env);
}

/**
 * POST /api/live/graphics — admin only. Sets the lower third, the fastest
 * lap flash or the battle box.
 *
 * A field left out is untouched; a field sent as null turns that graphic
 * off. Same shape as race control's other writes, so "leave it alone" and
 * "clear it" stay different things.
 */
async function postGraphics(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }

  const str = v => (v == null ? null : JSON.stringify(v).slice(0, 600));
  const has = k => Object.prototype.hasOwnProperty.call(body, k);

  try {
    await env.DB.prepare(
      `UPDATE race_graphics SET
         lower  = CASE WHEN ?1 THEN ?2 ELSE lower  END,
         flash  = CASE WHEN ?3 THEN ?4 ELSE flash  END,
         battle = CASE WHEN ?5 THEN ?6 ELSE battle END,
         updated_at = ?7
       WHERE id = 'live'`
    ).bind(
      has('lower')  ? 1 : 0, str(body.lower),
      has('flash')  ? 1 : 0, str(body.flash),
      has('battle') ? 1 : 0, str(body.battle),
      Date.now()
    ).run();
  } catch (err) {
    return bad('stream graphics are not set up on this Worker yet', request, env, 503);
  }
  return json({ ok: true, graphics: await graphicsRow(env) }, null, request, env);
}

/** POST /api/live — admin only. Partial updates: send only what changed. */
async function postLive(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  let body;
  try { body = await request.json(); } catch { return bad('invalid JSON body', request, env); }

  if (body.mode != null && !['race', 'quali'].includes(String(body.mode))) {
    return bad('mode must be race or quali', request, env, 422);
  }
  if (body.status != null && !LIVE_STATUSES.includes(String(body.status))) {
    return bad(`status must be one of: ${LIVE_STATUSES.join(', ')}`, request, env, 422);
  }

  // Cap the running order so a malformed post can't bloat the row
  let running = null;
  if (body.running != null) {
    if (!Array.isArray(body.running)) return bad('running must be an array', request, env, 422);
    running = JSON.stringify(body.running.slice(0, 60).map(r => ({
      driverId: String(r.driverId || '').slice(0, 64),
      name:     String(r.name || '').slice(0, 48),
      team:     String(r.team || '').slice(0, 48),
      colour:   String(r.colour || '').slice(0, 9),
      number:   String(r.number ?? '').slice(0, 4),
      gap:      String(r.gap || '').slice(0, 16),
      lap:      String(r.lap || '').slice(0, 16),
      out:      Boolean(r.out),
      // A time penalty in seconds, and why. Both ride along in the running
      // order rather than in their own table: a penalty only means anything
      // next to the position it applies to, and the overlay already reads
      // this row every second.
      pen:      Math.max(0, Math.min(600, Number(r.pen) || 0)),
      penNote:  String(r.penNote || '').slice(0, 40),
      dsq:      Boolean(r.dsq),
    })));
  }

  // COALESCE keeps any field the caller didn't send
  await env.DB.prepare(
    `UPDATE race_control SET
       class        = COALESCE(?, class),
       mode         = COALESCE(?, mode),
       round        = COALESCE(?, round),
       race_name    = COALESCE(?, race_name),
       track        = COALESCE(?, track),
       status       = COALESCE(?, status),
       message      = COALESCE(?, message),
       lights_out   = COALESCE(?, lights_out),
       duration_min = COALESCE(?, duration_min),
       running      = COALESCE(?, running),
       updated_at   = ?
     WHERE id = 'live'`
  ).bind(
    body.class ?? null,
    body.mode ?? null,
    body.round ?? null,
    body.raceName ?? null,
    body.track ?? null,
    body.status ?? null,
    body.message ?? null,
    body.lightsOut ?? null,
    body.durationMin ?? null,
    running,
    Date.now()
  ).run();

  // Push the change to Discord straight away. Throttled inside, so a
  // race control that saves every few seconds coalesces into an edit
  // every half minute, and a status change — a red flag, the flag
  // itself — goes out at once whatever the throttle says.
  //
  // Never allowed to fail the save. Race control saving the order is the
  // job; telling Discord about it is a courtesy, and a Discord outage
  // must not make the admin panel look broken.
  try {
    await syncLivePost(env, await currentLive(env));
  } catch (err) {
    console.error('live post failed:', err && err.message || err);
  }

  return await getLive(request, env);
}

/** POST /api/live/reset — clears the session back to idle. */
async function resetLive(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  // Clearing the session clears the graphics with it. A name card left on
  // screen after the chequered flag is how an overlay ends up showing a
  // driver from last week's race.
  try {
    await env.DB.prepare(
      `UPDATE race_graphics SET lower = NULL, flash = NULL, battle = NULL, updated_at = ?
        WHERE id = 'live'`).bind(Date.now()).run();
  } catch { /* not migrated yet; the reset itself still matters */ }
  await env.DB.prepare(
    `UPDATE race_control SET class=NULL, round=NULL, race_name=NULL, track=NULL,
       status='idle', message='', lights_out=NULL, duration_min=NULL,
       running='[]', updated_at=? WHERE id='live'`
  ).bind(Date.now()).run();

  // Close the Discord message too, or it sits there saying LIVE forever.
  try {
    await syncLivePost(env, await currentLive(env));
  } catch (err) {
    console.error('live post close failed:', err && err.message || err);
  }

  return await getLive(request, env);
}

/* ── discord members (for avatar sync) ───────────────────── */

/**
 * GET /api/discord/members
 *
 * Lists the server's members so the admin can match them to drivers and
 * pull their avatars. Admin-token gated: this exposes display names and
 * avatars, so it is not public.
 *
 * Needs DISCORD_TOKEN and DISCORD_GUILD_ID secrets, and the "Server
 * Members Intent" enabled on the application — without the intent Discord
 * returns an empty list rather than an error.
 */
async function getDiscordMembers(request, env) {
  if (env.ADMIN_TOKEN && request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
    return bad('not authorised', request, env, 401);
  }
  if (!env.DISCORD_TOKEN || !env.DISCORD_GUILD_ID) {
    return bad('discord token or guild id not configured on this Worker', request, env, 501);
  }

  const members = [];
  let after = '0';
  // Discord pages at 1000; ten pages is far more than this league needs.
  for (let page = 0; page < 10; page++) {
    const res = await fetch(
      `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members?limit=1000&after=${after}`,
      { headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` } }
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return bad(`discord returned ${res.status}. ${
        res.status === 403 ? 'Enable the Server Members Intent on the application.' :
        res.status === 401 ? 'The bot token looks wrong.' :
        detail.slice(0, 160)}`, request, env, 502);
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || !batch.length) break;
    members.push(...batch);
    after = batch[batch.length - 1].user.id;
    if (batch.length < 1000) break;
  }

  const out = members
    .filter(m => m.user && !m.user.bot)
    .map(m => {
      const u = m.user;
      let avatar;
      if (m.avatar) {
        // server-specific avatar wins, since that's what people see here
        avatar = `https://cdn.discordapp.com/guilds/${env.DISCORD_GUILD_ID}/users/${u.id}/avatars/${m.avatar}.png?size=256`;
      } else if (u.avatar) {
        avatar = `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=256`;
      } else {
        avatar = `https://cdn.discordapp.com/embed/avatars/${(BigInt(u.id) >> 22n) % 6n}.png`;
      }
      return {
        id: u.id,
        username: u.username,
        displayName: m.nick || u.global_name || u.username,
        avatar,
        isDefault: !m.avatar && !u.avatar,
      };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return json({ ok: true, count: out.length, members: out }, null, request, env);
}

/* ── entry ───────────────────────────────────────────────── */

/**
 * Say in the channel who won the lottery.
 *
 * Best effort: a draw that paid out correctly but could not be announced
 * is a quiet win, not a lost one, so nothing here is allowed to throw
 * back into the scheduled handler.
 */
async function announceLottery(env, drew) {
  // A lottery result is not a race result. Without its own channel this
  // fell through to the first announce channel that was set, which is
  // GT3's — so the draw was being posted into the race-results feed,
  // where it reads as noise and is easy to miss entirely. CASINO_CHANNEL_ID
  // is checked first; the old chain stays as the fallback so an
  // unconfigured league still announces somewhere rather than silently.
  const channel = env.CASINO_CHANNEL_ID
               || env.ANNOUNCE_CHANNEL_ID || env.ANNOUNCE_CHANNEL_GT3
               || env.ANNOUNCE_CHANNEL_GT4 || env.ANNOUNCE_CHANNEL_TRUCK;
  if (!channel || !env.DISCORD_TOKEN) return;

  const cfg = await settings(env);
  const embed = drew.rolled
    ? { title: '\u{1F39F} Nobody was in',
        description: `Draw ${drew.n} needed more players, so ${money(drew.pot, cfg)} ` +
                     `rolls into draw ${drew.into}.`,
        color: 0x9E9E9E }
    : { title: '\u{1F39F} Lottery drawn',
        description: `<@${drew.winner}> wins **${money(drew.pot, cfg)}** on draw ${drew.n}, ` +
                     `from ${drew.tickets} ticket${drew.tickets === 1 ? '' : 's'} ` +
                     `across ${drew.players} players.`,
        color: 0xFFC400 };

  try {
    await fetch(`https://discord.com/api/v10/channels/${channel}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`,
                 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
    });
  } catch (err) {
    console.error('could not announce the lottery:', err && err.message || err);
  }
}

export default {
  /**
   * The nightly backup. Cloudflare calls this on the cron in wrangler.toml;
   * nothing else triggers it. Failures are logged rather than thrown,
   * because a thrown error in a scheduled handler is retried and a retry
   * loop against the bin would be worse than a missed night.
   */
  async scheduled(event, env, ctx) {
    // Three schedules land here. The nightly one takes the backup, the
    // hourly one does the small housekeeping, and the minute one exists
    // only to keep the live timing message from going stale. Branching on
    // the cron string keeps them from running each other's work.
    const cron = String(event.cron || '');
    const nightly = cron.startsWith('10 4');
    const minute  = cron === '* * * * *';

    // The minute tick. An edit is dropped by the throttle when it arrives
    // too soon after the last one, and without this that dropped update
    // would simply never be sent — the message would sit showing an order
    // from several laps ago while the site had the right one. This is the
    // catch-up, so the message is never more than about a minute behind.
    // When nothing is running it costs one indexed read and returns.
    if (minute) {
      ctx.waitUntil((async () => {
        try {
          const live = await currentLive(env);
          if (!live || !isLive(live.status)) return;
          await syncLivePost(env, live);
        } catch (err) {
          console.error('live post tick failed:', err && err.message || err);
        }
      })());
      return;
    }

    ctx.waitUntil((async () => {
      if (nightly) {
        try {
          const out = await takeBackup(env, 'auto');
          console.log(`backup ${out.key} — ${out.bytes} bytes — ${out.summary}` +
                      (out.pruned ? ` — pruned ${out.pruned}` : ''));
        } catch (err) {
          console.error('backup failed:', err && err.message || err);
        }
        // Page views are kept for a rolling window. Nothing here needs
        // last year's traffic, and an unbounded table on the free tier
        // is a problem that arrives without warning.
        try {
          const gone = await sweepViews(env);
          if (gone) console.log(`page_view: dropped ${gone} rows past the window`);
        } catch (err) {
          console.error('page_view sweep failed:', err && err.message || err);
        }
        return;
      }

      try {
        const swept = await sweepGames(env);
        if (swept) console.log(`swept ${swept} abandoned game(s)`);
      } catch (err) {
        console.error('sweep failed:', err && err.message || err);
      }

      // Hand back the stake on challenges nobody answered.
      try {
        const back = await sweepDuels(env);
        if (back) console.log(`refunded ${back} unanswered duel(s)`);
      } catch (err) {
        console.error('duel sweep failed:', err && err.message || err);
      }

      // Let go of ranked races nobody came back to, so neither driver's
      // one-at-a-time slot is held by a match that ended in a closed tab.
      try {
        const gone = await sweepRanked(env);
        if (gone) console.log(`abandoned ${gone} ranked match(es)`);
      } catch (err) {
        console.error('ranked sweep failed:', err && err.message || err);
      }

      // Draw the lottery if it is due. Cheap when it is not.
      try {
        const drew = await runLotteryDraw(env);
        if (drew) {
          console.log(drew.rolled
            ? `lottery ${drew.n} rolled into ${drew.into} with ${drew.pot}`
            : `lottery ${drew.n} won by ${drew.winner} for ${drew.pot}`);
          await announceLottery(env, drew);
        }
      } catch (err) {
        console.error('lottery draw failed:', err && err.message || err);
      }

      // Move the betting prices toward wherever the money went this hour.
      try {
        const cfg = await settings(env);
        const moved = await repriceAll(env, Number(cfg.book_settle_at) || 5000);
        if (moved) console.log(`repriced ${moved} book(s)`);
      } catch (err) {
        console.error('repricing failed:', err && err.message || err);
      }
    })());
  },

  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    try {
      if (pathname === '/api/dotd') {
        if (request.method === 'GET')  return await getDotd(request, env);
        if (request.method === 'POST') return await postDotd(request, env);
      }
      if (pathname === '/api/fantasy') {
        if (request.method === 'GET')  return await getFantasy(request, env);
        if (request.method === 'POST') return await postFantasy(request, env);
      }
      // Discord posts slash commands here. The body must be read as text
      // before parsing, because the signature covers the raw bytes.
      if (pathname === '/discord/interactions' && request.method === 'POST') {
        const raw = await request.text();
        const ok = await verifyRequest(request, raw, env.DISCORD_PUBLIC_KEY);
        if (!ok) return new Response('bad signature', { status: 401 });

        let interaction;
        try { interaction = JSON.parse(raw); }
        catch { return new Response('bad body', { status: 400 }); }

        // Rarities are editable, so the ladder is loaded per interaction
        // rather than baked in. Cached in the isolate for a minute, so this
        // is a D1 read only when it has actually gone stale.
        await loadRarities(env);

        // Discord pings the endpoint to validate it
        if (interaction.type === 1) {
          return new Response(JSON.stringify({ type: 1 }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }

        // Typeahead. Discord sends one of these on every keystroke and
        // wants an answer inside three seconds, so this sits in front of
        // the command handling and never does more than a cached league
        // read plus one small query. It is not held by maintenance —
        // suggesting a pack name changes nothing, and the command itself
        // still answers ERROR.
        if (interaction.type === 4) {
          let choices = null;
          try {
            const record = await league(env).catch(() => ({}));
            choices = await handleAutocomplete(interaction, record, env);
          } catch { /* fall through to an empty list */ }
          return new Response(JSON.stringify(
            choices || { type: 8, data: { choices: [] } }
          ), { headers: { 'Content-Type': 'application/json' } });
        }

        // A button press. Held by maintenance like any other command, so a
        // hand cannot be played while the league is being worked on.
        if (interaction.type === 3) {
          const held = await maintenanceReply(env);
          if (held) {
            return new Response(JSON.stringify(held), {
              headers: { 'Content-Type': 'application/json' },
            });
          }
          let out = null;
          try { out = await handleComponent(interaction, env); }
          catch (err) {
            out = { type: 4, data: { flags: 64, content:
              'That did not work. The game has been left as it was.' } };
          }
          return new Response(JSON.stringify(out || {
            type: 4, data: { flags: 64, content: 'That button is no longer live.' },
          }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (interaction.type === 2) {
          // Before the league data is even fetched: maintenance should hold
          // whether or not the rest of the stack is answering.
          const held = await maintenanceReply(env);
          if (held) {
            return new Response(JSON.stringify(held), {
              headers: { 'Content-Type': 'application/json' },
            });
          }

          // The agent is the one command that cannot answer inside
          // Discord's three seconds — a model call takes several. So
          // Discord is told to wait, and the real answer edits that
          // message when it arrives. It needs no league data, so it is
          // dispatched before the record is fetched.
          if ((interaction.data || {}).name === 'agent') {
            const asked = (((interaction.data.options || [])
              .find(o => o.name === 'request') || {}).value) || '';
            const work = runAgent(env, interaction, String(asked))
              .catch(err => console.error('agent failed:', err && err.stack));
            if (ctx && ctx.waitUntil) ctx.waitUntil(work);
            return new Response(JSON.stringify(defer()), {
              headers: { 'Content-Type': 'application/json' },
            });
          }

          let record;
          try { record = await league(env); }
          catch {
            return new Response(JSON.stringify({
              type: 4,
              data: { content: "Couldn't reach the league data just now — try again in a moment." },
            }), { headers: { 'Content-Type': 'application/json' } });
          }
          // Card commands touch the database, so they are handled here
          // rather than in the synchronous command builder.
          const cardReply = await handleCards(interaction, record, env);
          if (cardReply) {
            return new Response(JSON.stringify(cardReply), {
              headers: { 'Content-Type': 'application/json' },
            });
          }

          const econReply = await handleEconomy(interaction, record, env);
          if (econReply) {
            return new Response(JSON.stringify(econReply), {
              headers: { 'Content-Type': 'application/json' },
            });
          }

          return new Response(JSON.stringify(handleCommand(interaction, record)), {
            headers: { 'Content-Type': 'application/json' },
          });
        }

        return new Response(JSON.stringify({ type: 4, data: { content: 'Unsupported interaction.' } }),
          { headers: { 'Content-Type': 'application/json' } });
      }

      if (pathname === '/api/discord/images' && request.method === 'GET') {
        return await getDiscordImages(request, env);
      }

      if (pathname === '/api/cards/grant' && request.method === 'POST') {
        return await postGrantPacks(request, env);
      }

      if (pathname === '/api/econ') {
        if (request.method === 'GET')  return await getEcon(request, env);
        if (request.method === 'POST') return await postEcon(request, env);
      }
      if (pathname === '/api/econ/public' && request.method === 'GET') {
        return await getEconPublic(request, env);
      }

      if (pathname === '/api/backups') {
        return await handleBackups(request, env);
      }

      if (pathname === '/api/archive') {
        return await handleArchive(request, env);
      }

      // One page view. Posted with sendBeacon, so the page never waits
      // for it and never sees the answer -- which is why it always
      // answers 204 and never an error: a failure here must not show up
      // as a console error on a visitor's screen.
      if (pathname === '/api/hit' && request.method === 'POST') {
        try {
          const body = await request.json();
          await recordView(env, body);
        } catch (e) { /* a bad beacon is not worth a word */ }
        return new Response(null, { status: 204, headers: corsHeaders(request, env) });
      }

      // Reading them is admin-only: it is the league's data, and a public
      // endpoint that scans the table is a free way to load the database.
      if (pathname === '/api/stats' && request.method === 'GET') {
        // Same check the rest of the admin endpoints use: a token when
        // one is configured, open when none is.
        if (env.ADMIN_TOKEN &&
            (request.headers.get('X-Admin-Token') || '') !== env.ADMIN_TOKEN) {
          return bad('not authorised', request, env, 401);
        }
        const days = Number(new URL(request.url).searchParams.get('days')) || 14;
        return json(await viewStats(env, days), {}, request, env);
      }

      if (pathname === '/api/signup') {
        return await handleSignups(request, env);
      }

      if (pathname === '/api/discord/channels' && request.method === 'GET') {
        return await getDiscordChannels(request, env);
      }

      if (pathname === '/api/discord/register' && request.method === 'POST') {
        return await postRegisterCommands(request, env);
      }

      if (pathname === '/api/announce' && request.method === 'POST') {
        return await postAnnounce(request, env);
      }

      if (pathname === '/api/live') {
        if (request.method === 'GET')  return await getLive(request, env);
        if (request.method === 'POST') return await postLive(request, env);
      }
      if (pathname === '/api/live/graphics' && request.method === 'POST') {
        return await postGraphics(request, env);
      }
      if (pathname === '/api/live/reset' && request.method === 'POST') {
        return await resetLive(request, env);
      }

      if (pathname === '/api/discord/members' && request.method === 'GET') {
        return await getDiscordMembers(request, env);
      }

      if (pathname === '/api/upload' && request.method === 'POST') {
        return await postUpload(request, env);
      }
      if (pathname.startsWith('/img/') && request.method === 'GET') {
        return await getImage(request, env, pathname);
      }
      if (pathname === '/api/health') {
        return json({
          ok: true,
          now: Date.now(),
          images: imageStore(env) || 'none',
          discord: Boolean(env.DISCORD_PUBLIC_KEY),
          members: Boolean(env.DISCORD_TOKEN && env.DISCORD_GUILD_ID),
          announce: Boolean(env.DISCORD_WEBHOOK_URL || (env.DISCORD_TOKEN &&
                     (env.ANNOUNCE_CHANNEL_GT3 || env.ANNOUNCE_CHANNEL_GT4 ||
                      env.ANNOUNCE_CHANNEL_ID))),
          cards: await (async () => {
            try { await env.DB.prepare('SELECT 1 FROM card_collection LIMIT 1').first(); return true; }
            catch { return false; }
          })(),
          backups: await (async () => {
            try {
              const r = await env.DB.prepare(
                'SELECT COUNT(*) AS n, MAX(taken_at) AS last FROM backup').first();
              return { count: (r && r.n) || 0, last: (r && r.last) || null };
            } catch { return false; }
          })(),
          economy: await (async () => {
            try { await env.DB.prepare('SELECT 1 FROM wallet LIMIT 1').first(); return true; }
            catch { return false; }
          })(),
        }, null, request, env);
      }
      return bad('not found', request, env, 404);
    } catch (err) {
      return json({ ok: false, error: 'server error', detail: String(err && err.message || err) },
        { status: 500 }, request, env);
    }
  },
};
