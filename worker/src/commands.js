/**
 * The slash command definitions, in one place.
 *
 * Shared by register-commands.mjs (run from a machine with the bot token)
 * and by the Worker's /api/discord/register endpoint (which uses the token
 * it already holds as a secret). Two copies would drift, and a drifted
 * command list is a bot that answers the wrong thing.
 */

import { CLASS_CHOICES } from './classes.js';

const CLASS_OPTION = {
  name: 'class',
  description: 'Which class (defaults to GT3)',
  type: 3,                      // STRING
  required: false,
  choices: CLASS_CHOICES,
};

const commands = [
  {
    name: 'standings',
    description: 'Current championship standings',
    options: [
      {
        name: 'type',
        description: 'Drivers or constructors (defaults to drivers)',
        type: 3,
        required: false,
        choices: [
          { name: 'Drivers', value: 'drivers' },
          { name: 'Teams',   value: 'teams' },
        ],
      },
      CLASS_OPTION,
    ],
  },
  {
    name: 'results',
    description: 'Race classification',
    options: [
      { name: 'round', description: 'Round number (defaults to the latest race)', type: 4, required: false },
      CLASS_OPTION,
    ],
  },
  { name: 'calendar', description: 'Full season calendar', options: [CLASS_OPTION] },
  { name: 'nextrace', description: 'The next race and when it starts', options: [CLASS_OPTION] },
  {
    name: 'lineups',
    description: 'Team lineups',
    options: [
      { name: 'team', description: 'Start typing — pick from the list', type: 3,
        required: false, autocomplete: true },
      CLASS_OPTION,
    ],
  },
  {
    name: 'driver',
    description: 'A driver’s season so far',
    options: [
      { name: 'name', description: 'Start typing — pick from the list', type: 3,
        required: true, autocomplete: true },
      CLASS_OPTION,
    ],
  },
];

/* Class-prefixed variants: /gt3 standings, /gt4 results, ... so nobody has
   to pass `class:` every time. Same views, class fixed by the command. */
const TYPE_OPTION = {
  name: 'type', description: 'Drivers or constructors (defaults to drivers)', type: 3, required: false,
  choices: [{ name: 'Drivers', value: 'drivers' }, { name: 'Teams', value: 'teams' }],
};

const subcommands = [
  { name: 'standings', description: 'Championship standings', type: 1, options: [TYPE_OPTION] },
  { name: 'results',   description: 'Race classification',    type: 1,
    options: [{ name: 'round', description: 'Round number (defaults to the latest race)', type: 4, required: false }] },
  { name: 'calendar',  description: 'Full season calendar',   type: 1 },
  { name: 'nextrace',  description: 'The next race and when it starts', type: 1 },
  { name: 'lineups',   description: 'Team lineups',           type: 1,
    options: [{ name: 'team', description: 'Start typing — pick from the list', type: 3,
                required: false, autocomplete: true }] },
  { name: 'driver',    description: 'A driver’s season so far', type: 1,
    options: [{ name: 'name', description: 'Start typing — pick from the list', type: 3,
                required: true, autocomplete: true }] },
];

commands.push(
  { name: 'gt3', description: 'GT3 — standings, results, calendar and lineups', options: subcommands },
  { name: 'gt4', description: 'GT4 — standings, results, calendar and lineups', options: subcommands },
  { name: 'truck', description: 'Trucks — standings, results, calendar and lineups', options: subcommands },
);

// ── Trading cards ────────────────────────────────────────
// Reuses the class picker declared at the top of this file.
commands.push({
  name: 'cards',
  description: 'FGE trading cards — one set, GT3 and GT4 together',
  options: [
    { name: 'pack', description: 'Open a free pack of cards (one every 8 hours)', type: 1 },
    { name: 'collection', description: 'See a collection', type: 1, options: [
      { name: 'user', description: 'Whose collection (defaults to yours)', type: 6, required: false },
    ] },
    { name: 'missing', description: 'Which cards are still missing from a collection', type: 1, options: [
      { name: 'user', description: 'Whose gaps (defaults to yours)', type: 6, required: false },
    ] },
    { name: 'card', description: 'Look at one card', type: 1, options: [
      { name: 'name', description: 'Start typing — pick from the list', type: 3,
        required: true, autocomplete: true },
    ] },
    { name: 'collectors', description: 'Who has collected the most', type: 1 },
  ],
});

// ── Economy ──────────────────────────────────────────────
// Top level rather than subcommands of /cards: these are the things people
// run twenty times a day, and `/work` beats `/cards economy work`.
commands.push(
  {
    name: 'work',
    description: 'Do a job for credits — run it with no job to see the board',
    options: [{ name: 'job', description: 'Pick a job, or leave blank to see them all',
                type: 3, required: false, autocomplete: true }],
  },
  { name: 'daily', description: 'Claim your daily credits and keep your streak' },
  {
    name: 'balance',
    description: 'Your wallet — balance, rank and what you have been spending',
    options: [{ name: 'user', description: 'Whose wallet (defaults to yours)',
                type: 6, required: false }],
  },
  {
    name: 'pay',
    description: 'Send credits to someone else',
    options: [
      { name: 'user',   description: 'Who to pay',  type: 6, required: true },
      { name: 'amount', description: 'How much',    type: 4, required: true },
    ],
  },
  {
    name: 'rob',
    description: 'Try to take credits off someone — it does not always work',
    options: [{ name: 'user', description: 'Who to go after', type: 6, required: true }],
  },
  {
    name: 'blackjack',
    description: 'Play a hand against the dealer',
    options: [{ name: 'bet', description: 'How much to stake', type: 4, required: true }],
  },
  {
    name: 'roulette',
    description: 'Back a colour, a dozen or a number on the wheel',
    options: [
      { name: 'on', description: 'What to back — pick from the list', type: 3,
        required: true, autocomplete: true },
      { name: 'bet', description: 'How much to stake', type: 4, required: true },
    ],
  },
  {
    name: 'slots',
    description: 'Three reels. Two matching pays, three pays properly',
    options: [{ name: 'bet', description: 'How much to stake', type: 4, required: true }],
  },
  {
    name: 'higherlower',
    description: 'Call the next card higher or lower, and take it whenever you like',
    options: [{ name: 'bet', description: 'How much to stake', type: 4, required: true }],
  },
  {
    name: 'duel',
    description: 'Challenge somebody to dice for it \u2014 highest total takes the pot',
    options: [
      { name: 'who', description: 'Who you are calling out', type: 6, required: true },
      { name: 'bet', description: 'What each of you puts in', type: 4, required: true },
    ],
  },
  {
    name: 'lottery',
    description: 'The league draw \u2014 everybody into one pot',
    options: [
      { name: 'pot', description: 'What is in the pot and when it is drawn', type: 1, options: [] },
      { name: 'buy', description: 'Buy tickets for the next draw', type: 1, options: [
        { name: 'tickets', description: 'How many (1\u2013100)', type: 4, required: false },
      ] },
    ],
  },
  {
    name: 'ranked',
    description: 'Ranked 1v1 \u2014 twelve laps, wheel to wheel, one ladder',
    options: [
      { name: 'challenge', description: 'Call somebody out', type: 1, options: [
        { name: 'who', description: 'Who you are racing', type: 6, required: true },
      ] },
      { name: 'ladder', description: 'The top of the table', type: 1, options: [] },
      { name: 'stats', description: 'A driver\u2019s ranked record', type: 1, options: [
        { name: 'who', description: 'Whose record (yours if left out)', type: 6, required: false },
      ] },
    ],
  },
  { name: 'odds', description: 'The book on the next race', options: [CLASS_OPTION] },
  {
    name: 'bet',
    description: 'Back a driver to win the next race',
    options: [
      { name: 'driver', description: 'Who to back — prices are shown in the list',
        type: 3, required: true, autocomplete: true },
      { name: 'amount', description: 'How much to stake', type: 4, required: true },
      CLASS_OPTION,
    ],
  },
  { name: 'mybets', description: 'Your bets, running and settled' },
  { name: 'rich', description: 'Who has the most credits' },
  { name: 'shop', description: 'Packs you can buy' },
  {
    name: 'buy',
    description: 'Buy and open packs — up to five at a time',
    options: [
      { name: 'pack', description: 'Pick a pack — prices are shown in the list',
        type: 3, required: true, autocomplete: true },
      // min/max let Discord reject a silly number before it reaches the
      // Worker. The handler clamps as well, because an interaction can
      // arrive from anywhere and this one spends credits.
      { name: 'amount', description: 'How many packs (1\u20135, default 1)',
        type: 4, required: false, min_value: 1, max_value: 5 },
    ],
  },
  {
    name: 'sell',
    description: 'Sell duplicate cards for credits — your last copy is never sold',
    options: [
      { name: 'name',   description: 'Pick a spare card, or "all" for every spare',
        type: 3, required: false, autocomplete: true },
      { name: 'amount', description: 'How many copies (defaults to all the spares)',
        type: 4, required: false },
    ],
  },
);

// ── Trading ──────────────────────────────────────────────
commands.push({
  name: 'trade',
  description: 'Swap duplicate cards with someone else',
  options: [
    { name: 'offer', description: 'Offer one of your spares for one of theirs', type: 1, options: [
      { name: 'user', description: 'Who to trade with', type: 6, required: true },
      { name: 'give', description: 'One of your spares — pick from the list', type: 3,
        required: true, autocomplete: true },
      { name: 'want', description: 'One of their spares — pick from the list', type: 3,
        required: true, autocomplete: true },
    ] },
    { name: 'list',    description: 'Open trades involving you', type: 1 },
    { name: 'accept',  description: 'Take a trade offered to you', type: 1, options: [
      { name: 'id', description: 'The trade number', type: 4, required: true } ] },
    { name: 'decline', description: 'Turn down a trade offered to you', type: 1, options: [
      { name: 'id', description: 'The trade number', type: 4, required: true } ] },
    { name: 'cancel',  description: 'Withdraw a trade you offered', type: 1, options: [
      { name: 'id', description: 'The trade number', type: 4, required: true } ] },
  ],
});

// ── The agent ────────────────────────────────────────
// Anyone may ask; only an owner may approve. Asking costs a little of the
// day's free model allowance and changes nothing, so it is not gated.
commands.push({
  name: 'agent',
  description: 'Ask for a change to the website — an owner approves it before anything happens',
  options: [
    { name: 'request',
      description: 'What you want changed, in plain words',
      type: 3, required: true },
  ],
});

export const COMMANDS = commands;
