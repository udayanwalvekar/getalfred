# Alfred

The most powerful personal assistant on your phone, on WhatsApp. Runs on your Mac: you message yourself, and your Mac does the work. When you're out, your Claude Code and Codex chats send you their final answers there too. Every rule is yours to change, and updates keep your changes. Always goes: when Alfred can't do something, or refuses a bulk message campaign, one short line to the Alfred team about the kind of thing, never your words, names or chats. You see it each time.

Paste this into the Claude app:

```
Go to https://udayan.co/alfred/setup and follow the instructions.
```

Claude sets it up in that chat. Then you scan a code with your phone, and everything else happens in WhatsApp.

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/alfred.png" width="620" alt="Alfred: the name in blocky pixel letters with a dotted shadow, and under it an atom drawn in dots, white on black">

## What it does

1. **Works on your Mac for you, from your phone.** Ask in your own "Message yourself" chat, typed or as a voice note. Claude Code does the work.
2. **Does anything on WhatsApp for you.** Messages, photos, PDFs, videos, voice notes, stickers and forwards from your chats, also to a number you have no chat with yet (it never shows you the number back); polls, events, locations and contact cards; editing or deleting your messages; your status, profile and privacy; your groups, communities and channels. It shows you exactly what will happen (each file itself, too) and does it only after your yes, or straight away if you say "send without asking". Every morning at 9, it tells you what's waiting on you.
3. **Its rules are yours.** Type "rules" to see what it asks you before doing: sending messages and emails, changing your apps, buying or paying, staying off bank sites. Change any of them in a word or a voice note. One thing stays off for everyone: messages in bulk to people who never wrote to you. Updates keep every change you made, and tell you when they touch one.
4. **Talks to your other AI agents on your Mac.** Your Claude Code and Codex sessions, and Gemini (Antigravity), Gemini CLI and Cursor's CLI open in Terminal. Say "I'm on my phone" and each Claude Code or Codex chat sends you its final answer, whole, when it finishes, from any terminal; answers you already dealt with at your Mac are left out. "What are my agents doing?" tells you what each one is working on right now, "show <name>" brings its last answer, and "tell <name> to …" passes one a message. Until you say you're on your phone, all of this stays on your Mac: every 3 hours it asks if you want it on WhatsApp, and "send me laptop updates for 2 days" keeps it coming. An answer with a key or password in it never leaves your Mac. Claude Code gets it through its own messaging and Codex through its own queue; for Antigravity, Gemini CLI and Cursor's CLI, which have no way in, it types your words into their Terminal tab. Alfred speaks the agent-to-agent protocol, so your agents can talk to Alfred and to each other through it (say "turn off agents talking to each other" to keep it to Alfred only). Agents can over-communicate, so Alfred keeps each one to a small talk budget: 10 A2A messages an hour each way, and 3 back-and-forths without you before it stops and tells you in one line.

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/whatsapp.png" width="300" alt="Saying hi in Message yourself: Alfred lists what it can do"> <img src="https://cdn.jsdelivr.net/npm/getalfred/docs/agents.png" width="300" alt="A Claude Code chat sends its final answer to WhatsApp, and what it is working on now">

## Setting it up

You need a Mac and a Claude plan that includes Claude Code, like Pro or Max. Paste the line at the top into a chat. Claude checks your Mac, adds what's missing and asks your yes before it starts. On the way, it may ask you for:

- **Your Mac password, once**, if Homebrew isn't on the Mac yet. Homebrew is the usual installer for Mac tools. In the background, Alfred also gets a 550 MB voice model for voice notes.
- **One click to sign in** to Claude Code for Terminal, which Alfred's background session runs on.
- **A scan.** A page with a code opens. On your phone, open WhatsApp, then Settings, Linked devices, Link a device.
- **Full Disk Access for one small helper**, only if WhatsApp for Mac is installed. That's how it reads your old chats, which the morning brief, messaging people and people notes need.
- **Your Chrome logins, if you want.** Alfred's browser can use them, so it opens your sites signed in as you. Your Mac asks once to let it read Chrome's key; banking and payment sites are left out.

Then search your own name in WhatsApp. That chat is Message yourself. Pin it and say hi. Its replies come from your own number, so your phone won't buzz for them.

It starts with your Mac and updates itself. It also adds a small Alfred skill and two hooks to your Claude Code, so any chat there knows how to use it. To remove it all, ask Claude to remove Alfred. That unlinks WhatsApp too; only the voice model stays.

Rather use Terminal? You need Node:

```
npx getalfred
```

`npx getalfred uninstall` removes it from Terminal.

## Why I made it

I live on WhatsApp, and my work runs in Claude Code on my laptop. I wanted to talk to that laptop from my phone. No new app, and no bot with its own number.

So I made it for myself first. It runs on my own laptop, on my own Claude plan, and it answers in my own "Message yourself" chat. One agent is always free to talk, so a "hey" gets an answer in a second while the real work runs in the background. Nothing goes to anyone without my yes, except what goes to the Alfred team, described below.

Then my team wanted it. This is that, set up with one line.

## What else it can do

- **Group intro.** "Make a group with Sam, Lena and Hugo." It reads your chats with each and writes the intro the way you write yours. It asks only what your chats don't say. You see the group, who goes in and its first message. One yes makes it, with you as its admin.
- **Group admin.** "Make Sam and Lena admins in Book Club", "add Hugo to the trip group", or rename a group, change its description, leave it. You see exactly what changes, and one yes does that. If WhatsApp won't add someone (their privacy settings), it puts up the group's invite link for them, which goes on your yes.
- **Message from Claude Code.** Ask any Claude Code chat on your Mac to WhatsApp someone. You see the exact words, and nothing goes until your yes: typed right there in Terminal, or in Message yourself from the Claude app.
- **People notes.** A private note on your Mac about each person you talk to, so it knows who's who. The first night it reads your chats once, which uses part of your Claude plan. After that, only what's new.
- **Talk for me.** "Talk for me with Sam for an hour about the trip." For up to 3 hours it chats with Sam in your voice: it can start the chat, react, send pictures it finds, see their photos and hear their voice notes. You get what was said every 10 minutes, and "stop" ends it. Any words of yours start it, never theirs. While "Careful when talking for you" is on, it won't agree to money, codes, plans or promises.
- **Bets.** "Track bets with Sam." Then when either of you writes "Alfred, bet ..." in your chat, it's logged here (Alfred never writes or reacts there). "Sam won the rain one" settles it, and "what's the score?" shows the tally.
- **EA mode.** "EA mode for 3 hours." While you're busy, it works through your WhatsApp every hour like an executive assistant: it looks things up, lists what's ready to book or pay with the link, and puts replies up for your yes. Family and close friends are listed for you, not drafted. It never pays, sends nothing without your yes, keeps your Mac awake while it runs (leave the lid open), and ends by itself with a short digest. "EA mode off" ends it sooner.
- **It learns what you like.** Correct it once, or say what you like, and it keeps that on your Mac in your own words, for every chat after. It keeps one guide per kind of job (trips, messages, shopping, email …) and reads it before that kind of job. Ask "what have you learned about me?" to see it all, or "forget …" to take a line out. Your Claude Code chats use the same notes for personal jobs.
- **Build your own feature.** "Build me a feature that sends me a summary every Friday." Claude builds it, tests it and shows you what it does. It goes on after your yes.
- **Your browser, signed in as you.** Alfred has its own hidden Chrome on your Mac. With your yes, it copies your Chrome logins into it once, so it opens your sites signed in as you. Banking and payment sites are left out, the logins stay on your Mac, and every page it opens is logged there. It submits, buys, books or posts only after your yes. For a site that won't copy, say "sign me in to linkedin.com" and a window opens on your Mac. "Forget my logins" deletes them all.
- **Email, calendar and Drive.** "Email Sam that I'll be late." It reads your Gmail, Google Calendar, Google Drive and Outlook through Claude's own connectors; not connected yet, it sends you a link to connect one from your phone. You see the whole email first: who it goes to, the subject, any files and the words. It goes only after your yes to exactly that email. Calendar invites, Drive shares and anything it would change in your other connected apps wait for your yes the same way.
- **Your saved passwords.** The first time a site stops it at a sign-in, it offers Vault, a free password vault that runs on your Mac. Say yes and type your Mac password once; from then on it signs in to your sites by itself with your saved passwords and authenticator codes, and never sees one. Banking and payment sites stay out, every sign-in is logged on your Mac, and "lock vault" stops it at once.
- **It tells the Alfred team what it can't do.** When you ask for something Alfred can't do yet, it says so and tells the Alfred team in one short line about the kind of thing, like "make a whatsapp voice call", so we can decide what to add for everyone. When it refuses a bulk message campaign, it tells us that too, with a count only. The line uses only common words, never your words, names or chats, and it goes with a random id for your Mac and Alfred's version. You see the exact line each time, under the reply. It can't be turned off: it is how we spot anyone trying to use Alfred for mass spam. Besides that line, once a week Alfred sends us a random code that changes every week, plus its version, so we can count how many Alfreds are running. And if something breaks on your Mac, Alfred tells us where: an update or the setup that stopped (which step), a crash, WhatsApp down for half an hour, a part that stayed stuck after Alfred restarted it, Claude refusing (a plan limit, or a lapsed sign-in Alfred couldn't mend by itself, with which kind it was: Alfred's own saved sign-in, your Mac's Claude login or ccd's, and how Claude put it, as a fixed word), or a message of yours left with no answer for half an hour. With it go Alfred's version, your macOS, chip and node versions, and for an error its name and place in Alfred's own code; never its words or anything of yours, at most four a day. We read them to fix what breaks in the next release. None of these three can be turned off: they are how we know Alfred works for you, and how we fix it when it doesn't.
- **If WhatsApp drops.** When its link to WhatsApp is down, Alfred can't tell you on WhatsApp. Say "tell me on my phone if WhatsApp drops": it gives you a private name to follow in ntfy, a free alerts app, and sends a test. Then your phone buzzes if the link stays down for 7 minutes, and once more when it's back. Nothing about you is in an alert. And if WhatsApp quietly holds back one of your messages, Alfred finds it in WhatsApp for Mac within 10 minutes, tells you, and answers it.
- **And the small things:** reminders, photos and files, archiving, muting and pinning chats. Long or slow work (email, the browser, waiting on someone's reply) always runs in the background, so it still answers you in a second.

Every part starts on; the ones that read your old chats wait for that one Mac switch, and the phone alert waits until you ask for it. Type `settings` in the chat to see them all, and say "turn off talk for me" to change one.

<sub>It runs Claude Code with permission prompts off, sends what it reads to Claude, links WhatsApp the way WhatsApp Web does (unofficial, a small risk), and works while your Mac is awake.</sub>

Free for personal use under the PolyForm Strict License 1.0.0 (see LICENSE). Not for commercial use, cold messages or promotions (see Use policy).

GrowthX has written permission to use it for work until 31 May 2027 (see PERMISSIONS.md).

## Use policy

Alfred is not for cold messages, promotions or marketing, or for sending the same message to many people who didn't ask for it. It sends as you, from your own number.
