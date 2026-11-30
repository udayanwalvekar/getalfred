# Add-ons: the format

"Build your own feature" (0.3.0; on by default for new installs since 30 Nov 2026, "turn off build your own feature" switches it off). The person says "build me a feature that …"; the assistant's `addon-builder` helper (Opus, extra-high effort) makes an add-on; the bridge checks it, runs its tests itself, and shows the person what it does; it is switched on only on their yes.

## Where add-ons live
`~/.alfred/addons/<name>/`, one folder per add-on, next to the state folder and outside every version folder: an update never touches it, and nothing in it is the product's code. Removed add-ons go to `~/.alfred/addons/.removed/<name>-<time>` and are deleted after 30 days. `npx getalfred uninstall` removes them with everything else.

Which add-ons are on, and to which contents the person said yes, is kept in the state folder (`~/.alfred/state/addons.json`), where the assistant's session cannot write.

## The folder
```
<name>/                     lowercase letters, digits and dashes, 2 to 30 characters
  addon.json                required
  rules.md                  optional: rules for the assistant while the add-on is on (at most 6,000 characters)
  skills/<skill>/SKILL.md   optional: at most 5 skills; each SKILL.md starts with --- name: … description: … ---
  tests/*.test.ts|mjs|js    required: node --test files, at least one, all must pass
  data/                     optional: the add-on's own files at run time (never loaded, not part of the yes)
```
No links (symbolic links are refused), at most 200 files and 2 MB outside `data/`.

## addon.json
| field | |
|---|---|
| `name` | the folder name |
| `title` | at most 40 characters: what the person calls it ("turn off weekly summary") |
| `summary` | one line, at most 120 characters (shown in "my features") |
| `explain` | 1 to 6 plain lines, at most 160 each: what the person is shown before their yes |
| `tasks` | optional, at most 5: `{ id, label, repeat, at, day?, prompt }` |
| `connections` | optional: names of connections the person's Claude Code already has (shown to them; the builder checks they exist with `claude mcp list`) |

A task: `id` (lowercase, dashes), `label` (40), `repeat` = hourly / daily / weekdays / weekly (`day`: mon … sun) / monthly (`day`: 1 … 28), `at` = "HH:MM" on the Mac's clock, `prompt` = full instructions for the assistant (at most 2,500 characters). At that time the bridge hands the assistant the prompt as a scheduled turn of its own, exactly like the 9:00 brief.

An add-on must have at least one of rules, skills or tasks.

## What happens with each part while it is on
- **rules.md** is added to the session's CLAUDE.md under "Your add-ons", after the assistant's own rules; where they differ, the assistant's own win (send checks, the person's yes, builds through a helper).
- **skills** are copied into the session's skills folder as `addon-<name>-<skill>`.
- **tasks** become repeating scheduled tasks in the bridge's reminder list, labelled `addon:<name>:<id>`; turning the add-on off or removing it takes them out.
- **connections** are the person's own Claude Code connections: the session already has them; nothing is connected by the add-on.

The session restarts by itself once idle when the set of add-ons that are on changes (their names and contents are part of the session's stamp).

## The yes
1. The builder finishes and runs `node <kit>/scripts/addons.ts check <name>` (the same check the bridge runs).
2. The session calls `addon_ready`. The bridge reads the add-on, runs its tests in a child process (2 minutes at most), hashes its contents (everything but `data/`), and shows the person the title, the `explain` lines, when each task runs, the connections it uses, and how many checks passed. "Say yes to switch it on." While a message for someone else is waiting for the person's yes, the offer waits: `addon_ready` answers "not shown yet" and the session calls it again once that is answered, so one yes can never be read two ways.
3. Their yes (within 30 minutes, with the offer the last thing in the chat), or "turn on <title>" later, switches on exactly the contents they were shown. If the folder changed since, they are shown it again first.

A change to an add-on that is on (the helper edits it in place) pauses it until the next yes. A task that comes due is checked again first: an add-on edited or broken since the yes does not run it.

## When an add-on is broken
At every start of the bridge and every rewrite of the session's files, each add-on that is on is read again. One that can't be read, fails the format, or changed since the yes is **skipped**: its rules, skills and tasks are left out, and the person gets one line, once per reason: `🧩 Your feature "X" is skipped: <why>. Everything else works as usual.` Nothing an add-on contains runs at load time, so a broken one can only be left out, never break the rest.

## In the chat
- "my features": every add-on, ✅ on, ⬜ off, ⚠️ skipped (and why).
- "turn on <title>", "turn off <title>", "remove <title>": the bridge does these at once. The assistant's own parts (`settings`) always win over an add-on with the same name.
- "turn on / off build your own feature": the switch for all of it.

## Not a wall
The builder runs as the person's Mac user with permission prompts off, like the session. Deny rules keep the session's settings, the product's versions and the state folder out of its reach; the builder's own instructions keep it inside the add-on's folder. That is a guard, not a wall (DESIGN.md, Known limits).
