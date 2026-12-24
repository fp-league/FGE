# FGE — changelog

Newest first. Covers the site, the bot and the admin panel.

---

## V4 — 24 December 2026

**Head to head.** Pick any two drivers on the Drivers page and see every
race they have shared, this season and in the archive. It only counts races
both of them started, so a round one of them missed is not a race the other
won. Shows who is ahead, the current streak, and the race-by-race record.

**Teams page.** Now ranked by points — it used to list teams in whatever
order they were typed in. Names set like the rest of the site, and points in
each team's own colour.

**Standings.** Every column header was sitting over the wrong column. NAT
was above the team names, PTS above the form guide. Fixed.

**Calendar.** Podium positions no longer overlap the team dot.

**Faster.** The page now asks for the league data straight away instead of
waiting for the rest of the site to load. Page size down from 212k to 138k.

---

## 20 December 2026

- Live timing posts into Discord, updating in place every 30 seconds. GT3,
  GT4 and Trucks each post to their own channel.
- Championship permutations under the standings: who can still win it and
  what they need.
- The Porsche intro plays properly on a first visit.
- Race control: LOAD SESSION now shows the grid it just loaded.

## 18 December 2026

- `/buy` takes an amount — up to five packs at once.

## 8 December 2026

- Christmas theme: lights, snow and a candy-cane hero.

## 4 December 2026

- The site animates — page transitions, standings that settle and count up,
  and a consistent hover. Off if you have reduced motion on.
- The lottery announces in its own channel.

## 30 November 2026

- The home page shows the round that was actually run last.

## 22 November 2026

- **Ranked 1v1.** A race as a fight: slipstream, dive, defend and pit, over
  tyres and ERS, with an Elo ladder.
- `/ranked`, `/slots`, `/higherlower`, `/duel` and `/lottery` were answering
  "unknown command". Fixed.
- Buttons were being dropped off messages that should have had them.

## 20 November 2026

- Site and admin panel repainted — GT3 red, GT4 navy, Trucks white.
- One player's balance took the whole bot down and broke `/rich` for
  everyone. Fixed, and the broken balance repaired.

## 15 November 2026

- Duels and a league lottery.

## 10–13 November 2026

- **Trucks** added as a third division, with its own look and hero car.
- A season-end sequence when a season is ended.
- Slots and higher-or-lower in the casino; `/cards missing`.
- End Season fixed — it had never worked.
- Giving credits no longer has a ceiling.

## 3–7 November 2026

- Site redesign across every page.
- `/rob`, blackjack, roulette, shifts, and a book on the races.
- The agent: ask in Discord, approve, get a pull request.
- Custom cards can be deleted in a batch.
- Tests moved into the repo and run on every change.
