# Alfred

A WhatsApp assistant on your Mac (not the Alfred launcher app): Claude Code in your WhatsApp. You message yourself on WhatsApp, and your laptop does the work.

Paste this into the Claude app:

```
Go to https://udayan.co/alfred/setup and follow the instructions.
```

Claude sets it up right there, in that chat. Your browser shows a code. You scan it with your phone. After that, everything happens in WhatsApp.

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/alfred.png" width="620" alt="Alfred: the name in blocky pixel letters with a dotted shadow, and under it an atom drawn in dots, white on black">

## What it does

1. **Works on your laptop for you, from your phone.** Ask in your own "Message yourself" chat, typed or as a voice note. A quick model answers "hey" in a second. A Claude Code session does the real work, and builds go to Opus.
2. **Messages people for you, and briefs you every morning.** It writes the message, shows you the exact words, and sends only after your yes. At 9 it tells you what's waiting on you.
3. **Talks to your Claude and Codex agents.** "What are my agents doing?" lists them, one line each. It pings you when one finishes or waits for you, and passes them your messages.

**New in 0.4.3: group intro.** "Make a group with Sam and Lena to introduce them": you see the group's name, who goes in and its first message, and one yes makes it, with you as its admin. If WhatsApp won't let it add someone (their privacy settings), it tells you who.

**New in 0.4.2: set it up from the Claude app, and WhatsApp someone from it.** Paste the line above into a chat. Claude adds what your Mac is missing and links WhatsApp, with no Terminal. Ask Claude in an app chat to message someone: the exact words come to your Message yourself chat, and your yes there sends them. Your Claude Code also gets a small Alfred skill, so every chat knows what Alfred is and how to use it.

**New in 0.4.0: message from your Claude.** In any Claude Code chat in Terminal on your Mac, ask Claude to WhatsApp someone. It puts the exact words under its reply, and your typed yes sends them. Anything else and nothing goes; it tells you once and doesn't ask again. For this it adds two small hooks to your Claude Code; `turn off message from your claude` (in WhatsApp) takes them out.

**New in 0.3.0, off until you turn them on:**
- **Talk for me.** "talk for me with Sam for 10 min": it answers Sam by itself, in your voice, for the minutes you set, and shows you every line. It never agrees to money, codes, plans or promises.
- **Build your own feature.** "build me a feature that sends me a summary every Friday": Claude builds it as an add-on, tests it, and shows you what it does. It goes on only after your yes. "my features" lists them.

Also: reminders, your browser (a browser on your laptop with its own profile, so it never touches your everyday logins), photos and files (to you, and to other people on your yes), archiving, muting and pinning chats by asking, people notes if you turn them on, and `settings` in the chat to switch any of it off.

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/whatsapp.png" width="300" alt="The welcome on WhatsApp"> <img src="https://cdn.jsdelivr.net/npm/getalfred/docs/settings.png" width="300" alt="settings, and turning a part off">

## Why I made it

I live on WhatsApp, and my work runs in Claude Code on my laptop. I wanted to talk to that laptop from my phone. No new app, and no bot with its own number.

So I made it for myself first. It runs on my own laptop, on my own Claude plan, and it answers in my own "Message yourself" chat. One agent is always free to talk, so a "hey" gets an answer in a second while the real work runs in the background. Nothing goes to anyone without my yes.

Then my team wanted it. This is that, with one command.

## Install

You need a Mac and the Claude app (or Claude Code). Paste this into a chat:

```
Go to https://udayan.co/alfred/setup and follow the instructions.
```

Claude checks your Mac and adds what's missing. It asks your yes before it starts.

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/setup-page.png" width="380" alt="The page that opens in your browser: Alfred's picture, a code to scan, and three short steps">

Then a page opens in your browser with a code. On your phone, open WhatsApp > Settings > Linked devices > Link a device, and scan it. It starts by itself every time the laptop starts.

What it may ask you on the way:
- **Your Mac password**, once, if Homebrew isn't on the Mac yet. Homebrew is the usual installer for Mac tools; Alfred gets Node 24 and tmux with it. In the background it gets what voice notes need (a 550 MB voice model in ~/models/whisper, which stays if you uninstall).
- **One click to sign in**, if Claude Code for Terminal isn't on the Mac yet. Alfred's background session runs on it.
- **To scan a code** with your phone.
- **"Let me read your old chats?"** (only with WhatsApp for Mac installed) Yes means one switch in the Mac's System Settings: Full Disk Access, for one small helper file. The morning brief and messaging people need it.

Then open WhatsApp, search your own name to find **Message yourself**, pin it, and say hi. Its replies come from your own number, so your phone won't buzz for them.

Rather type it yourself? In Terminal (you need Node):

```
npx getalfred
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://cdn.jsdelivr.net/npm/getalfred/docs/welcome-dark.png">
  <img src="https://cdn.jsdelivr.net/npm/getalfred/docs/welcome-light.png" width="620" alt="The first screen of the install, in Terminal: Welcome to Alfred, the atom beside the name in pixel letters with a purple shadow, then what it is and three lines on how it runs">
</picture>

It takes about two minutes, and shows the code right in Terminal. It also offers lfg, a free tool that keeps the laptop awake with the lid shut.

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/done.png" width="420" alt="The last screen: what to do on your phone">

<img src="https://cdn.jsdelivr.net/npm/getalfred/docs/agents.png" width="300" alt="What are my agents doing?">

It updates itself. Ask "are you there?" or type `settings` in WhatsApp to see how it is and turn things on or off. Or ask Claude in any chat: "is Alfred working?", "turn off the morning brief", "link WhatsApp again", "remove Alfred". In Terminal, `npx getalfred` again does the same, and `npx getalfred uninstall` removes it all (the Claude Code hooks and skill too) and unlinks WhatsApp.

Free to use, not for sale. Code: https://github.com/udayanwalvekar/getalfred (see LICENSE).

<sub>It runs Claude Code with permission prompts off, links WhatsApp the way WhatsApp Web does (unofficial), and works while your laptop is awake.</sub>
