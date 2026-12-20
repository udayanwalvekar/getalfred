# Alfred reports: the endpoint

When Alfred can't do something you asked, it tells the Alfred team one short line about the kind of thing ("make a
whatsapp voice call"), so we can decide what to add for everyone. When it refuses a bulk message campaign, it sends a
fixed line with a count only ("refused: bulk messages to people who never wrote (same words to 4)"). You see the exact
line each time, before it goes. Never your words, names or chats. It can't be turned off: it is how we spot anyone
trying to use Alfred for mass spam.

`lib.mjs` is everything the endpoint accepts: exactly `{ install, version, kind, line }`. install is a random id made
once on your Mac. A gap line may only use the words in `words.txt` (the same list Alfred ships), with no numbers, links
or @; an abuse line only the fixed shape. At most a few a day per install. What is kept: those four fields and the date,
no time, no IP address, no request headers. The Alfred team reads them once a week and decides what to build.

Run its tests with `node --test test.mjs`. It is deployed on its own Vercel project; it is not part of the Alfred
package people install.

## The weekly count: POST /api/alive

Once a week, while it is connected to WhatsApp, Alfred sends exactly `{ code, version }`: a random code made fresh
each week (never the install id above, so the two can't be matched up) and Alfred's version, so we can count how many
Alfreds are running. Nothing else: no number, name, chats, OS or time zone. Always on since 20 Dec 2026 (no off
switch; "stop counting me" gets a line saying so).

Kept: one private file per code per week (UTC weeks), holding only the version, deleted by Blob itself after two weeks.
No address, time or request headers. The same code again stores nothing new. A weekly cap (`ALIVE_WEEKLY_CAP`, default
100, at most 1,000; past ~140 the free Blob plan's 2,000 operations a month, shared with the gap reports, run out, so
raise it only on a paid plan) holds across server instances, because the week's files are counted in the store before a new one is kept; past it
nothing more is stored that week and the week is marked capped. `ALIVE_OFF=1` turns the endpoint off (nothing read or
stored). The owner's Mac counts the weeks and keeps totals only (`~/Handbooks/alfred-gap-reports/live-count.mjs`).

## Problem reports: POST /api/problem

When something breaks on someone's Mac, Alfred sends exactly `{ version, from, step, macos, chip, node, error, code, at }`:
the versions, where it broke (a fixed word), the macOS, chip and node versions, and the error's name, code and place in
Alfred's own code (like `TypeError`, `ERR_MODULE_NOT_FOUND`, `src/lib/store.ts:120`). Never the error's words, nothing
of yours, no install id. Each field has a fixed shape, checked on the Mac and again here (`checkProblem`), so no
sentence, name, number or path of yours fits. Always on, like the weekly count.

Where it broke (`step`):
- an update (since 0.11.2): `parts` (its packages didn't install), `start` (it doesn't start), `updater` (its own updater
  doesn't work there), `services`, `bridge`, `stayed`, `settings` (it didn't run after the switch and went back by itself)
- since 0.11.3: `setup` (the setup stopped; `code` says at which step, like `HOMEBREW`, `NODE` or `CLAUDE_CODE`), `crash`
  (the program stopped with an error), `whatsapp` (logged out, or down for half an hour while the Mac is online: `code`
  is `LOGGED_OUT` or `DOWN_<WhatsApp's code>`), `stuck` (a part the watchdog restarted was still not working half an hour
  later, or needed too many restarts: `code` like `SESSION_NOT_PICKED_UP`), `claude` (Claude refused: `LIMIT`, `LOGIN`
  or `ACCOUNT`), `unanswered` (`NOT_DELIVERED`: a message of theirs never reached Claude in half an hour while the Mac
  was awake)

Kept: the report and the date, one private file each (`p/<date>/<id>.json`), deleted by Blob itself after 30 days; the
owner's Mac copies them sooner and deletes them here. At most `PROBLEM_DAILY_CAP` (4) a day across server instances
(counted in the store first, as for the weekly count), and 4 a day from one address in an instance; each Mac tells each
kind once per release and at most 4 a day, and tries again the next day when told the day is full. A kept report costs 3
of the free Blob plan's 2,000 operations a month, shared with the gap reports, the weekly count and the owner's pull
(every 3 hours), so raise it only on a paid plan. Past the cap the answer is 429 (never "kept"). Anyone can post one, so
the owner's fixer acts only on a failure it reproduces in the released code. `PROBLEM_OFF=1` turns the endpoint off (503).
