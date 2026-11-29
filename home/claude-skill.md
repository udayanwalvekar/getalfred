---
name: {{SKILL_NAME}}
description: {{TITLE}}, the WhatsApp assistant on this Mac (Claude Code in the person's WhatsApp). Use it whenever they mention {{TITLE}}, ask to WhatsApp or message someone or make a WhatsApp group to introduce people, ask whether {{TITLE}} is running or working, want a part of it switched on or off (the morning brief, people notes, talk for me and the rest), ask what it can do or what is new, or want to fix it, link WhatsApp again or remove it.
---
{{MARKER}}

# {{TITLE}}

{{TITLE}} ({{VERSION}}) is Claude Code in the person's WhatsApp. It runs on this Mac in the background, while the laptop is awake. They write in their own "Message yourself" chat on WhatsApp, typed or as voice notes. A Claude Code session on this Mac does the work. Nothing goes to anyone without their yes.

- **Not for {{TITLE}}'s own session.** If you have WhatsApp tools of your own (reply, send_check), you are {{TITLE}}: ignore this skill.
- **Its command, for you:** `{{CLI}}`, always by this full path. Everything happens in this chat.
- **The `{{NAME}}` command is not for them.** They never need it. If they want to type something themselves, it is `{{RUN}}`, in Terminal.
- If `{{CLI}}` is missing, {{TITLE}} is not set up on this Mac (or was removed). Say so, and offer to set it up: read {{SETUP}} whole (`curl -fsSL {{SETUP}}`) and follow it.

## Message someone on WhatsApp from this chat
<!-- feature: fromClaude -->
1. Find the exact chat name: `{{CLI}} chats NAME`.
2. Put the words up: `{{CLI}} message '{"items":[{"to":"Exact Name","messages":["the words"]}]}'`. This sends nothing. Write the words the way they would.
3. Then do what it prints. Where their yes is taken depends on the chat:
   - **Claude Code in Terminal:** the words show under your reply, and their next message here is the answer. End your reply right there. Don't paste the words again. Don't ask "shall I send it?".
   - **The Claude app, or any chat that can't show they typed the yes:** the words go to their own WhatsApp, in Message yourself. Tell them in one line that the words are waiting for their yes on WhatsApp. Don't ask for the yes here.
4. "yes" sends it, "no" drops it. Anything else leaves it unsent. Don't put it up again unless they ask.

- Did it go? `{{CLI}} message --status` lists the recent ones (or `--status REF`, with the ref it printed). Say the answer in plain words.
- To their own WhatsApp only (nobody else gets it): `{{CLI}} message --me "text"`.
- A send time, other wordings, a file: `{{CLI}} message --help`.
<!-- feature: groupIntro -->
- **Group intro**, a new group to introduce people ("make a group with Sam and Lena"): find each person with `{{CLI}} chats NAME`, then `{{CLI}} message '{"items":[{"to":"Group name","group":{"name":"Group name","members":["Exact Name","Exact Name"]},"messages":["first message in it"]}]}'`. The group goes up alone, never at a set time. They see the group's name, who goes in and the first message; their one yes makes it (them as its admin) and sends it. Keep the first message bare: who is meeting whom, in their voice.
<!-- /feature -->
<!-- /feature -->
<!-- feature: !fromClaude -->
"Message from your Claude" is off, so you can't put a message up from here. Don't try. Tell them in one line: they can turn it on in WhatsApp with "turn on message from your claude" (it needs "Message people for you" and old chats).
<!-- feature: sendChecks -->
Or they can ask in Message yourself, for example "tell Sam I'm running late".
<!-- /feature -->
<!-- /feature -->

## Is it working?
Run `{{CLI}} status`. It says whether WhatsApp is connected, whether its Claude Code session runs, and what is on. Tell them in plain words.

## Turn a part on or off
When they ask, do it from here: `{{CLI}} off "morning brief"`, `{{CLI}} on "people notes"`. The names below work. `{{CLI}} settings` shows the live list. In WhatsApp they can also type `settings`, or "turn off the morning brief".

On now:
{{ON}}

Off now (don't offer these; say they are off and how to turn one on):
{{OFF}}

This list is from the last time a part changed. `{{CLI}} settings` is the live answer: a part that needs old chats also waits for one Mac switch.

## Fix it, link WhatsApp again, remove it
These wait for the person (a code to scan, a switch to flip), longer than one command may run. Start them in the background, then read the log every 15 seconds:
- Repair: `nohup {{CLI}} repair > "${TMPDIR:-/tmp}/{{NAME}}-fix.log" 2>&1 &`
- Link WhatsApp again: `nohup {{CLI}} link > "${TMPDIR:-/tmp}/{{NAME}}-fix.log" 2>&1 &`. A page with the code opens in their browser. Say: "On your phone, open WhatsApp. Tap Settings, then Linked devices, then Link a device. Point the phone at the code."
- Let it read old chats: `nohup {{CLI}} history > "${TMPDIR:-/tmp}/{{NAME}}-fix.log" 2>&1 &`. System Settings and a Finder window open. Say: "Drag the file wa-history-copy into the list. Make sure its switch is on."
- Remove it all and unlink WhatsApp: `{{CLI}} uninstall --yes`. Only after their clear yes: it deletes its notes too, and this skill.

It updates itself. `{{CLI}} update` gets the newest now.

## What's new
The top sections of `{{APP}}/current/WHATSNEW.md`.
