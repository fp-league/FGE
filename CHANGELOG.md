# FGE — changelog

What has changed on the site, in the bot and in the admin panel, newest
first. Dates are when the work was pushed.

Releases are named where they were named at the time. Most of what is here
shipped without a version number, so the rest is grouped by the day it went
out.

---

## V4 — 24 December 2026

Three things in one: a comparison worth using, a page set like the rest of
the site, and a load worth measuring.

### Head to head

Pick any two drivers on the **Drivers** page and get every race they have
shared, across the archive as well as the season running now.

It deliberately answers a different question from the standings. The
standings tell you who has scored more, which folds in rounds one driver
missed, a season the other never entered, and a points table that changed
in between. A head to head throws all of that out:

- a race one of them sat out is not a race the other won
- points are counted over the shared races only, each season scoring on its
  own table, so an old win is not valued at today's rate
- a classified finish beats a retirement, and both retiring settles nothing
  — it breaks no streak and decides no tie
- average finish leaves retirements out rather than scoring them as last,
  because an average that counts them tells you about the car, not the pace
- the fastest-lap and driver-of-the-day points count, but only in races the
  two actually shared

Underneath is the race-by-race record, newest first, with the season each
one belongs to, who is ahead, the current streak, and how many neither
finished.

The Drivers page already had a Compare button. This replaced what was
behind it rather than adding a second one somewhere else — two comparisons
would have reported different points for the same pair.

### Teams page

- **Ranked by points.** It was showing teams in the order they had been
  typed into the admin panel, so the top card could be the bottom team.
- **Set like the rest of the site.** Team names were the only proper nouns
  on the site in normal weight and sentence case, which made the page look
  borrowed from somewhere else. They are in the same heavy italic caps as
  everything else now.
- **Points in the team's own colour**, and the biggest thing on the card,
  rather than the division's red on all four.
- Championship position as a watermark, and the crest letter now picks
  black or white by measured contrast, so a pale team colour no longer
  swallows it.

### Standings

**Every column header was labelling the wrong column.** NAT sat over the
team names, FORM over the nationalities, PTS over the form guide, and the
points themselves had no header above them at all.

The hover edge was attached to the table row, and a pseudo-element on a
`<tr>` becomes an extra cell even when it is positioned out of the flow —
so a six-column row rendered seven and everything shifted one place right
of its label. It looked like a table with wide gaps, which is why it
survived being looked at. The edge now hangs off the first cell and still
wipes in on hover.

### Calendar

- Podium ordinals had a 14px box and `3rd` does not fit in 14px, so every
  ordinal overlapped the team dot next to it.
- The track line led with a pin emoji — the only emoji on a site built out
  of condensed caps and team colour. It is set as a location label now.

### Speed

The league record is what every page is made of: the standings, the next
race, the leader in the hero. It was requested from `init()`, which only
runs once `app.js` has been downloaded and parsed, so on a mid-range phone
the request did not leave until 1294ms — while the first paint had happened
at 512ms. The page spent a second looking finished and empty.

It now goes out of the document head, in flight with the first paint.

| | before | after |
|---|---|---|
| league record arrives | 1368ms | 523ms |

Content does not appear 845ms sooner: the page still waits for `app.js`, so
what actually lands earlier is about 190ms. What changed is which thing is
the long pole — a slow API no longer holds up the page at all.

Also:

- The hero car's `sizes` declared the honest mobile layout, 118vw, so a 3×
  phone fetched the full 1440-wide file at 69k. Below 820px that car is
  painted at 14% opacity behind the headline: a third of the page's bytes
  and the headline load metric, spent on the least visible thing on it.
  Phones now land on the 720-wide file the intro has already fetched.
- The GT3, GT4 and FGE logos were 320px wide and are painted at most 185px.
  Resized to what the layout asks for: 11k, with no visible difference.

**212k → 138k transferred, with V4's own additions included.**

### Under the hood

- Names went into the markup unescaped in four places, including into an
  `onclick` handler. Fixed on the teams page, both driver grids and the
  calendar cards.
- `tools/perf/` — a server that gzips the way GitHub Pages does, and a
  throttled-phone measurement. Without the gzip the numbers count 131k of
  stylesheet nobody downloads, and optimising against that figure optimises
  nothing.
- `tools/css-traps.mjs`, now in CI, for two mistakes that render without
  erroring: a centred block un-centred by a later `margin` shorthand, and a
  pseudo-element on a table row. Both cost real time this release.
- Service worker cache bumped, because `app.js` now reads its config from
  the page head and the two have to arrive from the same deploy.

---

## 20 December 2026

- **Live timing posts into Discord.** One message per session, edited in
  place every 30 seconds rather than reposted, and closed off when the
  session ends. Each division posts to its own channel — GT3, GT4 and
  Trucks — instead of everything landing in the GT3 feed.
- **Championship permutations** under the standings: who can still win it,
  what they need, and whether it can be settled this round. A tie is not
  treated as a win, so nobody is told they have clinched when a rival can
  still draw level.
- **The Porsche intro actually plays.** Three things were stopping it on a
  first visit: the service worker reloaded the page out from under it, the
  "already seen" flag was set at the start of the animation rather than the
  end, and reduced-motion parked the car off-screen.
- **Race control: LOAD SESSION draws the grid it just loaded.** The load
  worked; nothing redrew the running order afterwards, so the panel sat
  there saying no session was loaded.

## 18 December 2026

- `/buy` takes an amount, up to five packs at once. Pulls come back
  rarest-first with new cards ahead of duplicates.

## 8 December 2026

- **Christmas on the site**: lights strung from the navbar, snow, and a
  candy-cane hero. On by default in December, and switchable.

## 4 December 2026

- **The site animates.** Page transitions, standings that settle into place
  and count up, reveals as content arrives, and one hover gesture used
  everywhere — an edge sliding in from the left, never a card lifting.
  Reduced-motion turns all of it off.
- The lottery announces in its own channel instead of the race feed.

## 30 November 2026

- **The home page shows the round that was actually run last.** "Last race"
  meant "last item in the calendar array", so a result saved against an
  earlier round stayed invisible while the standings had it right.

## 22 November 2026

- **Ranked 1v1.** A race boiled down to a fight: slipstream, dive, defend
  and pit, over tyres and ERS, with an Elo ladder and placement races.
- Five commands were registered with Discord but had no route, so `/ranked`,
  `/slots`, `/higherlower`, `/duel` and `/lottery` all answered "unknown
  command".
- Buttons were being dropped from every message that had them — the reply
  builder copied the embeds and nothing else.
- Cleared the ranked challenges left stranded by the broken deploy.

## 20 November 2026

- **Vice City**: the site and the admin panel repainted in neon.
- …and then brought back: GT3 to a race red, GT4 to navy, Trucks to white,
  and the sunset dropped. The fonts stayed.
- **One player's balance took the whole bot down.** A wallet went past
  2^53; SQLite stored it happily and the driver threw on every *read*, and
  since `/rich` selects the top ten it broke for everybody. The ceiling is
  lower now, clamped in the SQL rather than in JavaScript, and existing rows
  were repaired in pure SQL — a `SELECT` of the bad value throws before it
  can be fixed.

## 15 November 2026

- Duels and a league lottery.

## 10–13 November 2026

- **Trucks**, as a third division, with its own look, its own hero car and
  its own place in the admin panel.
- A season-end sequence when a season is ended.
- Slots and higher-or-lower in the casino; `/cards missing`.
- **End Season**, which had never worked, in four passes: the button did
  nothing when pressed, then said nothing when it failed, then claimed
  success when the archive had saved but the clear had not, then showed a
  confirm that was invisible because the class it reused was already hidden.
- Giving credits lost its ceiling; a bad amount can no longer reach a
  wallet, and one that already had was healed.

## 3–7 November 2026

- The site redesign carried across every page.
- `/rob`, blackjack, roulette, shifts, and a book on the races with prices
  that drift.
- Admins can give one person one specific thing.
- **The agent**: ask in Discord, approve, get a pull request — and then
  fixed so it could read its own answer, never hang on "thinking", and edit
  the repository rather than three named files.
- Custom cards can be selected and deleted in a batch.
- Tests moved into the repository and now run on every change, on Node 22.
