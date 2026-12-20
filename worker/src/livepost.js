/**
 * The live session, mirrored into Discord as one message that edits
 * itself.
 *
 * A post per update would be unreadable within two laps, so there is
 * exactly one message per session: posted when race control opens it,
 * edited in place as the order changes, and left showing the final
 * classification when the flag drops. Nobody has to scroll, and the
 * channel gets one notification for a whole race.
 *
 * Nothing here is allowed to break race control. Every call is wrapped
 * by the caller and a Discord outage means the website carries on with
 * no timing message, which is the right way round.
 */

import { classLabel, classColour, announceChannel, normClass } from './classes.js';

export const EDIT_EVERY_MS = 30_000;   // 30s floor between edits
export const TOWER_ROWS = 12;

const API = 'https://discord.com/api/v10';

/** Status → how it reads at a glance. */
const FLAG = {
  formation: { icon: '🟡', label: 'Formation lap' },
  green:     { icon: '🟢', label: 'Green flag' },
  sc:        { icon: '🟡', label: 'Safety car' },
  vsc:       { icon: '🟡', label: 'Virtual safety car' },
  red:       { icon: '🔴', label: 'Red flag' },
  chequered: { icon: '🏁', label: 'Chequered flag' },
  finished:  { icon: '🏁', label: 'Finished' },
};

export const isOver = s => s === 'chequered' || s === 'finished';
export const isLive = s => !!s && s !== 'idle' && !isOver(s);

const esc = t => String(t == null ? '' : t).replace(/[`*_~|\\]/g, m => '\\' + m);

/**
 * What the message says.
 *
 * Only the first dozen are listed. A full grid is a wall of text in a
 * chat window, and anyone who wants all of it has the site — which the
 * footer points at.
 */
export function towerEmbed(state, siteUrl) {
  const s = state || {};
  const flag = FLAG[s.status] || { icon: '⚪', label: s.status || 'Idle' };
  const over = isOver(s.status);
  const rows = Array.isArray(s.running) ? s.running : [];
  const quali = s.mode === 'quali';

  const where = [s.raceName, s.track].filter(Boolean).map(esc).join(' · ');
  // classLabel rather than upper-casing the raw value, so the division
  // reads the same here as it does everywhere else the bot names one.
  const head = [
    s.class ? classLabel(s.class) : '',
    s.round != null && s.round !== '' ? `Round ${esc(s.round)}` : '',
  ].filter(Boolean).join(' · ');

  let pos = 0;
  const lines = rows.slice(0, TOWER_ROWS).map(r => {
    const out = r.out || r.dsq;
    if (!out) pos++;
    const place = out ? '—' : String(pos).padStart(2, ' ');
    const num = r.number ? `#${esc(r.number)} ` : '';
    const gap = out ? (r.dsq ? 'DSQ' : 'OUT') : esc(r.gap || (pos === 1 ? (quali ? 'POLE' : 'LEADER') : ''));
    const pen = !out && Number(r.pen) > 0 ? ` (+${Number(r.pen)}s)` : '';
    return `\`${place}\` ${num}**${esc(r.name)}**${pen}${gap ? ` — ${gap}` : ''}`;
  });

  const body = lines.length ? lines.join('\n') : '_Running order not posted yet._';
  const note = s.message ? `\n\n> ${esc(s.message)}` : '';
  const more = rows.length > TOWER_ROWS
    ? `\n\n_${rows.length - TOWER_ROWS} more on the site._` : '';

  return {
    title: `${flag.icon} ${over ? '' : 'LIVE · '}${head || 'Session'}`,
    url: siteUrl || undefined,
    description: (where ? `**${where}**\n` : '') +
                 `${flag.label}${quali ? ' · Qualifying' : ''}\n\n${body}${more}${note}`,
    // The division's own colour while it runs, green at the flag.
    color: over ? 0x19D97C : (s.class ? classColour(s.class) : 0xE8192C),
    footer: { text: over
      ? 'Final classification · full timing on the site'
      : `Updating every ${Math.round(EDIT_EVERY_MS / 1000)}s · full timing on the site` },
    timestamp: new Date().toISOString(),
  };
}

/**
 * A fingerprint of what the reader would see.
 *
 * An update that moves nothing visible — race control saving the same
 * order twice, a field this message does not show — spends no edit.
 */
export function visibleSig(state) {
  const s = state || {};
  const rows = (Array.isArray(s.running) ? s.running : []).slice(0, TOWER_ROWS)
    .map(r => [r.name, r.number, r.gap, r.pen, r.out, r.dsq].join('~'));
  return JSON.stringify([s.status, s.mode, s.class, s.round, s.raceName, s.track, s.message, rows]);
}

/**
  * Where a session's timing goes.
  *
  * The league runs three divisions and each already has its own results
  * channel, so a GT3 session belongs in the GT3 channel and a Truck
  * session in the Truck one — the first version sent all three to
  * whichever channel happened to be configured first, which for this
  * league meant every Truck race was timed into the GT3 feed.
  *
  * LIVE_CHANNEL_ID overrides that for anyone who would rather have all
  * live timing in one place, and ANNOUNCE_CHANNEL_ID is the last resort.
  */
export function liveChannel(env, cls) {
  return env.LIVE_CHANNEL_ID
      || announceChannel(env, cls)
      || env.ANNOUNCE_CHANNEL_ID
      || '';
}

const postRow = env => env.DB.prepare(
  `SELECT * FROM live_post WHERE id = 'live'`).first();

async function discord(env, path, method, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'Authorization': `Bot ${env.DISCORD_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`discord ${method} ${path} → ${res.status}`);
  return res.json().catch(() => ({}));
}

/**
 * Bring the Discord message into line with the session.
 *
 * Returns what it did, which is what the tests assert on: 'posted',
 * 'edited', 'closed', 'throttled', 'unchanged', or 'skipped'.
 */
export async function syncLivePost(env, state, now = Date.now()) {
  if (!env.DISCORD_TOKEN) return 'skipped';
  const channel = liveChannel(env, state && state.class);
  if (!channel) return 'skipped';

  const row = (await postRow(env)) || {};
  const status = (state && state.status) || 'idle';
  const sig = visibleSig(state);
  const embed = towerEmbed(state, env.SITE_URL);

  // Nothing running and nothing posted: there is nothing to do.
  if (!row.message_id) {
    if (!isLive(status)) return 'skipped';
    const msg = await discord(env, `/channels/${channel}/messages`, 'POST',
      { embeds: [embed] });
    await env.DB.prepare(
      `INSERT INTO live_post (id, channel_id, message_id, posted_at, last_edit, posted_sig)
            VALUES ('live', ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET channel_id = excluded.channel_id,
            message_id = excluded.message_id, posted_at = excluded.posted_at,
            last_edit = excluded.last_edit, posted_sig = excluded.posted_sig`
    ).bind(String(channel), String(msg.id || ''), now, now, sig).run();
    return 'posted';
  }

  const target = row.channel_id || channel;

  // The flag. Always goes out at once, whatever the throttle says, and
  // closes the message: no more edits until a new session opens.
  if (isOver(status) || status === 'idle') {
    // A reset mid-session leaves status idle with an empty order. Showing
    // that as a "final classification" with nobody in it would read as a
    // race where everybody retired, so it says what actually happened.
    const abandoned = status === 'idle';
    const final = abandoned
      ? { title: '🏁 Session ended',
          description: 'Race control closed the session. Nothing further to time.',
          color: 0x9E9E9E, timestamp: new Date().toISOString() }
      : embed;
    await discord(env, `/channels/${target}/messages/${row.message_id}`, 'PATCH',
      { embeds: [final] });
    await env.DB.prepare(`DELETE FROM live_post WHERE id = 'live'`).run();
    return 'closed';
  }

  if (sig === row.posted_sig) return 'unchanged';

  // A status change is news — a red flag should not wait half a minute.
  let prevStatus = null;
  try { prevStatus = JSON.parse(row.posted_sig || '[]')[0]; } catch {}
  const statusChanged = prevStatus !== status;

  if (!statusChanged && now - (row.last_edit || 0) < EDIT_EVERY_MS) return 'throttled';

  await discord(env, `/channels/${target}/messages/${row.message_id}`, 'PATCH',
    { embeds: [embed] });
  await env.DB.prepare(
    `UPDATE live_post SET last_edit = ?, posted_sig = ? WHERE id = 'live'`
  ).bind(now, sig).run();
  return 'edited';
}
