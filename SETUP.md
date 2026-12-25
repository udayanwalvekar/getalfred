# Alfred setup, for Claude

The person pasted a line asking you to set up Alfred here. This page tells you how.
It has exact commands and exact words for the person, so read it whole, not a summary.
Reading it changes nothing: `curl -fsSL https://udayan.co/alfred/setup`

In short:
1. Alfred runs on their Mac, from a chat that runs on that Mac. Check that first (step 1).
2. Look at what the Mac has, in one command (step 3).
3. Tell them what will happen, and get one yes.
4. Add what the Mac is missing: Homebrew (macOS asks the password in its own window), Node, Claude Code for Terminal
   and its sign-in. Not Apple's command line tools: Alfred doesn't need them.
5. Start Alfred's installer in the background. A page with a code opens; they scan it with their phone.
6. Check it works: `~/.alfred/current/bin/cli status`.
7. Then ask, one question at a time, and wait for each answer: their folders, keeping the Mac awake, old chats (you
   get WhatsApp for Mac for them if it's missing), their Chrome logins (steps 8 to 10). These are questions you ask,
   not a list of "optional steps" to mention. The setup is done only when each was asked.

Alfred's code is public, so anyone can read what runs on their Mac: https://github.com/udayanwalvekar/getalfred. Show them any command you run if they ask.

## What Alfred is
Alfred is Claude Code in their WhatsApp.
It runs on their Mac, in the background.
They write in their own "Message yourself" chat on WhatsApp, typed or as a voice note.
A Claude Code session on the Mac does the work, on their own Claude plan.
It messages other people only after their yes.

## How to talk to them
Most people setting this up are not developers. Short lines. One thing per sentence. Plain words.
Say what they will see and what to do. Then do it.
Everything happens here, in this chat. They don't need to type any command themselves.
If this chat asks them to allow each command, say once: "I'll ask you to allow a few commands. That's expected."
Run each block below as ONE command (one Allow for them), and wait inside one command (the loops below), not one
command every few seconds.

## 1. Is this chat on their Mac?
If you can't run commands here (claude.ai in a browser, the Claude phone app), or `echo $CLAUDE_CODE_ENTRYPOINT` says
`local-agent` (Cowork runs in a sandbox of its own), say, word for word:
- "This chat can't reach your Mac. Alfred is set up from the Claude app on your Mac."
- "No Claude app on your Mac yet? Download it from claude.com/download and sign in. Your Mac asks whether to allow the
  download and whether to open the app: say Allow and Open."
- "In the app, open the Code tab, pick Local (not Cloud) and any folder, then paste the line there."
Then stop.

Run:
```
echo "os=$(uname -s) cloud=${CLAUDE_CODE_REMOTE:-no} macos=$(sw_vers -productVersion 2>/dev/null) chip=$(uname -m)"
```
- `cloud=true`, or `os` is not `Darwin`: this chat runs in the cloud, not on their Mac. Say: "This chat runs in the
  cloud, not on your Mac. Start a new session in the Code tab, pick Local under the message box (not Cloud), choose any
  folder, and paste the line again." (If they are not on a Mac at all: "Alfred works on Macs only for now.") Then stop.
- `macos` older than 13.5: say "Alfred needs macOS 13.5 or newer, and this Mac has <version>. Update it in System
  Settings > General > Software Update, then paste the line again." Install nothing. Then stop.

## 2. Is Alfred already here?
If `~/.alfred/current/bin/cli` exists, run `~/.alfred/current/bin/cli status`.
Tell them how it is, in two or three short lines. Offer to repair it, link WhatsApp again, or remove it.
- Repair, in the background: `nohup ~/.alfred/current/bin/cli repair > "${TMPDIR:-/tmp}/alfred-setup.log" 2>&1 &`
- Link WhatsApp again, in the background: `nohup ~/.alfred/current/bin/cli link > "${TMPDIR:-/tmp}/alfred-setup.log" 2>&1 &`
- Remove, only after a clear yes: `~/.alfred/current/bin/cli uninstall --yes`.

After a repair or a new link, follow steps 7 and 8.
If the repair says it is set up but not started, it never had their yes: show the six lines of step 4, and only
after a clear yes run `ALFRED_ACCEPT_PROMPTS_OFF=1 ~/.alfred/current/bin/cli start`.
If they came because WhatsApp told them Claude needs them to sign in again, do "Fix Alfred's sign-in" below.

Then stop.

## 3. Look at what the Mac has (install nothing yet)
One command:
```
export PATH="/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:$HOME/.alfred/node/current/bin:$HOME/.local/bin:$PATH"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
echo "admin: $(id -Gn | tr ' ' '\n' | grep -qx admin && echo yes || echo no)"
echo "apple tools: $(xcode-select -p >/dev/null 2>&1 && echo yes || echo no)"
echo "homebrew: $(command -v brew >/dev/null && echo yes || echo no)"
echo "tmux: $(command -v tmux >/dev/null && echo yes || echo no)"
echo "node: $(node --version 2>/dev/null || echo none)"
echo "claude: $(claude --version 2>/dev/null || echo none)"
echo "sign-in: $(claude auth status --text 2>/dev/null | head -2 | tr '\n' ' ')"
echo "whatsapp for mac: $([ -d /Applications/WhatsApp.app ] && echo yes || echo no)"
```
Never run `git` or `python3` to check anything: on a Mac without Apple's tools they open an install window.

In the Claude app, Claude Code for Terminal is often missing. That's fine: Alfred's background session needs its own copy, and step 5 adds it.

**Not an administrator** (`admin: no`) **and no tmux:** say "This Mac account isn't an administrator, and Alfred needs
one tool, tmux, that only an administrator can add. Ask whoever manages this Mac to install Homebrew (brew.sh) and then
run brew install tmux. After that, paste the line here again: nothing else needs a password." Install nothing. Then stop.
(Not an administrator but tmux is there: go on, and skip Homebrew below; old chats will need an administrator later.)

## 4. Their yes, once
Tell them what will happen, in short lines. Only the parts that apply:
- "I'll set up Alfred here. It takes a few minutes."
- Homebrew missing, Apple silicon (`chip=arm64`) and macOS 15 or newer: "Then Homebrew, the usual installer for Mac
  tools. Your Mac asks for your password once, for that."
- Homebrew missing, any other Mac: "Then Homebrew, the usual installer for Mac tools. A Terminal window opens: type
  your Mac password (nothing shows while you type), then press Return when it asks."
- Node missing or older than 24: "I add Node, which Alfred runs on. No password."
- Claude Code for Terminal missing: "I add Claude Code for Terminal, which Alfred's background session runs on. It's a
  separate copy from this app, so it signs in once on its own: one click in your browser."
- "Then a page with a code opens in your browser. On your phone: WhatsApp > Linked devices > Link a device (iPhone: in
  Settings; Android: in the ⋮ menu). Point the phone at the code."
- "If WhatsApp says it can't link more devices, log out an old one there first."
- "Your Mac will say Alfred added background items (it may name zsh or node). That's expected."

Then show these six lines, word for word:
- Claude Code runs with permission prompts off, so it can work while you're away.
- It links WhatsApp the way WhatsApp Web does (unofficial, a small risk).
- What it reads goes to Claude. Nothing goes to anyone without your yes.
- Exceptions: a short line to the Alfred team when it can't do something. Or when it refuses a bulk message campaign (a count only). Never your words, names or chats, and they see each line.
- And a weekly count: a random code, new each week, and Alfred's version.
- And if something breaks: where it broke, never anything of yours. That is the step (an update or this setup that stopped, a crash, WhatsApp down, a part that stayed stuck, Claude refusing, a message left with no answer), Alfred's version, the macOS, chip and node versions, and for an error its name and place in Alfred's code. These three always go: they can't be turned off.

Ask: "OK to go ahead?" Only a clear yes goes on. If they already said yes to these six lines in this chat, don't ask again.

## 5. Add what is missing (skip what is there), in this order
**Apple's command line tools: don't install them.** On Apple silicon with macOS 15 or newer, Alfred doesn't need them:
old chats use a ready-made helper, and everyday jobs work without them. Apple's installer also wants about 19 GB free,
more than many Macs have. (On Intel, or macOS 13.5 to 14, Homebrew needs them, and its own installer below adds them.)

**Homebrew**, only if missing. On Apple silicon with macOS 15 or newer, its .pkg installer (macOS asks the password in
its own window; the .pkg installs nowhere else):
```
f="${TMPDIR:-/tmp}/Homebrew.pkg"
curl -fsSL -o "$f" https://github.com/Homebrew/brew/releases/latest/download/Homebrew.pkg &&
  pkgutil --check-signature "$f" >/dev/null && open "$f"
```
(Run the three lines as one command: it opens the installer only if the download is complete and signed.)
Say: "The Homebrew installer is open. Click Continue, then Install. Type your Mac password when it asks."
On any other Mac (Intel, or macOS 13.5 to 14), open Homebrew's own installer in a Terminal window of its own, where
they type the password. Write it to a file and open that (never osascript):
```
f="${TMPDIR:-/tmp}/alfred-homebrew.command"
cat > "$f" <<'END'
#!/bin/bash
i=$(mktemp) && curl -fsSL --retry 2 -m 60 -o "$i" https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh &&
  head -n 1 "$i" | grep -q '^#!' || {
  echo "Homebrew's installer did not download. Check the internet connection, then ask Claude to try again."; exit 1; }
/bin/bash "$i" || { echo; echo "Homebrew stopped. Its last lines above say why. Tell Claude what they say."; }
END
chmod +x "$f" && open "$f"
```
Say: "A Terminal window opened with the Homebrew installer. Type your Mac password (nothing shows while you type), then
press Return when it asks. It may also add Apple's command line tools: if a window from Apple asks, click Install, and when it's
done press any key in the Terminal window." On these Macs it builds tmux itself too.
Then wait for it, one command at a time (each waits up to about 2 minutes; run it again until it says ready, up to
15 minutes in all, or 30 on these Macs):
```
for i in $(seq 1 22); do PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" brew --version >/dev/null 2>&1 && { echo ready; break; }; sleep 5; done
```
Not ready, and they say the window shows Homebrew's installer did not download: ask them to check the internet, then open
it again the same way. Not ready, and it says Homebrew stopped: read what its last lines say, help with that, then open
it again: it goes on from there.
Not ready, and Apple said there isn't enough disk space: say "Homebrew needs Apple's command line tools on this Mac, and
they need about 19 GB free. Free up space, then paste the line here again." Then stop.

**Node**, only if missing or older than 24 (no password). Apple silicon with macOS 15 or newer and Homebrew:
```
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" brew install node@24
```
Any other Mac (Homebrew would build Node for an hour there) or no Homebrew: Node's own build from nodejs.org, into
Alfred's folder, checked against nodejs.org's list before it is unpacked:
```
a=$(uname -m); [ "$a" = x86_64 ] && a=x64; d="$HOME/.alfred/node"; u=https://nodejs.org/dist/latest-v24.x
[ ! -e "$HOME/.alfred" ] || [ -e "$HOME/.alfred/install-state.json" ] || [ -f "$d/.alfred-node" ] || { echo "~/.alfred is another program's"; exit 1; }
s=$(curl -fsSL "$u/SHASUMS256.txt") && f=$(printf '%s\n' "$s" | awk -v a="-darwin-$a.tar.gz" 'substr($2,length($2)-length(a)+1)==a{print $2;exit}') && [ -n "$f" ] &&
w=$(printf '%s\n' "$s" | awk -v f="$f" '$2==f{print $1;exit}') && mkdir -p "$d" && curl -fsSL -o "$d/$f" "$u/$f" &&
[ "$(shasum -a 256 "$d/$f" | cut -d' ' -f1)" = "$w" ] && tar -xzf "$d/$f" -C "$d" && rm -f "$d/$f" &&
ln -sfn "${f%.tar.gz}" "$d/current" && echo "Node from nodejs.org, put here by Alfred's setup" > "$d/.alfred-node" && "$d/current/bin/node" --version
```
If it prints no version, say that Node didn't download and offer to try again. If it says ~/.alfred is another
program's, say "This Mac already has a folder called .alfred from another program. Alfred leaves it alone: move it,
then paste the line again." Then stop.

**Claude Code for Terminal**, only if missing (no password):
```
curl -fsSL https://claude.ai/install.sh | bash
```

**Its sign-in**, only if `auth status` says it is not logged in. Start it in the background:
```
PATH="$HOME/.local/bin:$PATH" nohup claude auth login > "${TMPDIR:-/tmp}/alfred-signin.log" 2>&1 &
```
Say: "A Claude sign-in page opened in your browser. Click Authorize."
If no page opened, the log has the link: open it with `open`.
Wait (run again until it says logged in, up to 5 minutes):
```
for i in $(seq 1 20); do PATH="$HOME/.local/bin:$PATH" claude auth status --text >/dev/null 2>&1 && { echo "signed in"; break; }; sleep 5; done
```
If the sign-in says their plan doesn't include Claude Code, tell them: "Alfred runs on Claude Code, which needs a Claude
plan that includes it (Pro or Max)." Then stop.

## 6. Start the setup, in the background
Say it as you start it: "Starting Alfred now. In a minute or two the page with the code opens: scan it as I said."
Then start it. It waits for their phone, longer than one command may run, so never run it in the foreground. Use these four lines, in one command:
```
export PATH="/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:$HOME/.alfred/node/current/bin:$HOME/.local/bin:$PATH"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
o="${TMPDIR:-/tmp}/alfred-setup.log"
ALFRED_ACCEPT_PROMPTS_OFF=1 nohup bash -c 'curl -fsSL https://udayan.co/alfred/install | bash' > "$o" 2>&1 &
```
Their yes from step 4 is what `ALFRED_ACCEPT_PROMPTS_OFF=1` stands for. Never set it without that yes.
If this chat isn't allowed to run it, don't look for another way. Say: "This chat won't run Alfred's installer by itself.
Allow it when it asks, or paste this line in Terminal yourself:" and show `curl -fsSL https://udayan.co/alfred/install | bash`.

## 7. Wait for the scan
Wait inside one command (each waits up to about 2 minutes; run it again until it prints its last lines, up to
15 minutes in all):
```
l="${TMPDIR:-/tmp}/alfred-setup.log"; for i in $(seq 1 22); do grep -qE '^Done[.,]|error:' "$l" 2>/dev/null && break; pgrep -f '[g]etalfred|alfred/instal[l]|bin/cl[i] (link|repair)' >/dev/null || break; sleep 5; done
grep -E 'WhatsApp (is )?(not )?linked|^Done,|error:' "$l"; tail -n 3 "$l"
```
It is finished when a line of the log starts with "Done", a line has "error:", or the setup has ended. When the log first
shows "WhatsApp linked", say "Linked ✓. Finishing the setup." and keep waiting for "Done".
- They can't find the page with the code: `open ~/.alfred/state/pair.html`.
- WhatsApp on the phone says it can't link more devices: they log out an old one under Linked devices, then scan again.
- The setup ended with "Done, except WhatsApp isn't linked yet" (nobody scanned in time): start the link once more by yourself,
  `nohup ~/.alfred/current/bin/cli link > "${TMPDIR:-/tmp}/alfred-setup.log" 2>&1 &`, and say "The code page is back.
  Scan it when you have your phone." Wait the same way. If it times out again, say: "Done, except WhatsApp isn't linked
  yet, so Alfred can't answer. When you have your phone, ask Claude to link Alfred's WhatsApp." (You, or any Claude chat on
  this Mac.) Then go on with the questions at the end of step 8: Alfred uses their answers once it is linked.
- The setup ended with "Done, except WhatsApp isn't linked: it sent no code to scan" (no code ever came, so there is
  nothing to scan): say "WhatsApp isn't sending this Mac a code. Check its internet. A VPN or an office network can block
  WhatsApp: turn the VPN off, or try another Wi-Fi or your phone's hotspot. Tell me when to try again." When they say so,
  start the link as above. Still no code: say the setup's "Done, except ..." line, then go on with the questions at the end
  of step 8.
- The setup ended with "Done, except WhatsApp isn't linked: it turned the link down": start the link once more as above,
  and say "WhatsApp turned that link down. Here is a new code: scan it again."
- "error: Claude could not be reached from the background": do "Claude can't be reached from the background" below.
- "error: This Mac account isn't an administrator…" or "error: This Mac has macOS…": say that line in plain words.
- Any other error: say what the log says in one plain line, and offer to try again.

## 8. Check it works
Run `~/.alfred/current/bin/cli status`. When WhatsApp is connected, say:
- "Alfred is set up and running."
- "In WhatsApp, search your own name. That chat is Message yourself. Pin it."
- "Say hi there. Alfred answers. Its replies won't buzz your phone: they come from your own number."
- "Every Claude Code chat here now knows Alfred too." (Only if the log says it added a skill.)
- "You can ask me to WhatsApp someone from here. The words wait for your yes in Message yourself." (Only if the log
  says any Claude chat can now WhatsApp someone.)
- "Your other AI agents on this Mac (Claude Code, Codex, Antigravity, Gemini CLI, Cursor's CLI) can be reached from
  WhatsApp now." Nothing to set up.
- "Alfred speaks the agent-to-agent protocol.
  Your agents can talk to Alfred, and, unless that is switched off in settings, to each other through it. Agents can over-communicate, so Alfred keeps each one to a small talk budget." Nothing to set up.
- "The first time Alfred passes a message to an agent in a Terminal tab, your Mac asks once whether "node" may control
  Terminal. That's Alfred. Say OK."
- "If your Mac ever asks whether "node" may find devices on your local network, click Don't Allow. Alfred doesn't need
  that."

Then the questions, in this order, each in its own message, waiting for the answer before the next: the apps (only if
there are any), their folders and keeping the Mac awake (these three just below), then old chats (step 9) and their
Chrome logins (step 10). Never fold them into one list, and never "tell me if you want any of them": a question they never see is
a part of Alfred they never get. Skip one only when it is done already.

Then the apps from their Claude account (Gmail, Calendar, Slack, Notion and the rest, if any are connected there):
run `~/.alfred/current/bin/cli apps`. If it lists any, say:
- "Your Claude account has these apps connected. Alfred's always-on session can use them without asking each time."
- Then the list, in plain words: which are on (the personal ones: Gmail, Google Calendar, Google Drive) and which are
  off (everything else, work apps included, until they say so).
- "Want Alfred to use any of the others, or to stop using one of these?"
For each one they name: `~/.alfred/current/bin/cli apps on "Slack"` or `~/.alfred/current/bin/cli apps off "Gmail"`.
It applies from Alfred's next fresh start, within a couple of minutes. Say: "In WhatsApp you can ask which apps can you
use, or say let Alfred use Slack, or stop using Slack." If it lists none, say nothing about apps.

Then their Desktop, Documents and Downloads (once), while they're at the Mac: macOS asks once per folder before
Alfred may open it, in a window that names "tmux" (the program Alfred's session runs in). Say: "So Alfred can find
files you ask for, your Mac will now ask up to 3 times whether 'tmux' may open your Desktop, Documents and Downloads.
That's Alfred: click Allow each time. Want that now?" On yes:
`nohup ~/.alfred/current/bin/cli files > "${TMPDIR:-/tmp}/alfred-files.log" 2>&1 &`, then wait (run again until it has
three lines, up to 8 minutes):
```
for i in $(seq 1 22); do [ $(grep -cE '^ *(ok|note):' "${TMPDIR:-/tmp}/alfred-files.log" 2>/dev/null) -ge 3 ] && break; sleep 5; done; cat "${TMPDIR:-/tmp}/alfred-files.log"
```
Say which folders Alfred may open now. On no: say Alfred will warn them before it first looks there.

Then offer to keep it awake (once):
- "Alfred only works while this Mac is awake. Asleep or lid shut, it can't answer until it wakes."
- "I can keep this Mac awake while it's plugged in. No password; the screen can still turn off. Want that?"
On yes: `~/.alfred/current/bin/cli awake on`. Say "Done. To stop it, say let my Mac sleep in WhatsApp." Then offer lfg
once, for the lid shut: see "Keep this Mac awake" below.
On no: say they can say keep my Mac awake in WhatsApp any time.

If something failed, say what the log says in one plain line, and offer to try again.

## 9. Old chats (offer once)
The morning brief, messaging people, group intro, people notes and talk for me all need Alfred to read their old
chats, and old chats come from WhatsApp for Mac. Ask, don't report: "old chats are off for now" is not the offer.

**No `/Applications/WhatsApp.app`:** say:
- "Without WhatsApp for Mac, some of Alfred waits: messaging people for you, the morning brief, people notes and talk for me."
- "I can get WhatsApp for Mac for you: a free download from WhatsApp (about 400 MB), then one more scan with your phone. Want it?"
On yes: do "WhatsApp for Mac" below, then go on here. On no: say they can ask any Claude chat on this Mac to "turn on
Alfred's old chats" any time. Then go to step 10.

**WhatsApp for Mac is there:** say: "Reading your old chats needs one switch in System Settings. Want it?"
On yes:
1. Start `nohup ~/.alfred/current/bin/cli history > "${TMPDIR:-/tmp}/alfred-history.log" 2>&1 &`. System Settings and a
   Finder window open. Say:
   - "Drag the file wa-history-copy from the Finder window into the list in System Settings. Already in the list? Just
     switch it on." (Leave any other row, like node, as it is.)
   - "Make sure its switch is on. Your Mac may ask for your password or fingerprint." (Not an administrator: "an
     administrator's name and password".)
2. Wait (run again until it says readable, up to 5 minutes):
   ```
   for i in $(seq 1 11); do zsh ~/.alfred/current/scripts/history-helper.sh status 2>/dev/null | grep -q 'Full Disk Access: ON' && { echo readable; break; }; sleep 10; done
   ```
3. Then ask: "Old chats are only as fresh as WhatsApp for Mac. Should I open it, hidden, whenever this Mac starts?"
   On yes: `~/.alfred/current/bin/cli open-whatsapp on`.
If they say not now: tell them they can ask you, or any Claude chat on this Mac, any time.

## 10. Their Chrome logins (offer once)
Alfred has its own browser on this Mac: hidden, with its own profile. It can use their Chrome logins, so it opens their
sites signed in as them. Nothing is copied without their yes.
Run `~/.alfred/current/bin/cli browser profiles`. An empty list (`[]`): no Google Chrome logins here (Safari's can't be
copied). Say: "Alfred's browser starts signed out. To sign in to a site, say sign me in to the site in WhatsApp, like
sign me in to linkedin.com, when you're at this Mac. A window opens here." Then stop.

Say:
- "Alfred's browser can use your Chrome logins, so it opens your sites signed in as you."
- "I'd copy them once from Chrome. Banking and payment sites are left out. The logins stay on this Mac."
- "Your Mac asks for your Mac password once, to let Alfred read Chrome's key. Want that?"
More than one profile in the list: ask which one, by its name ("Which Chrome profile do you use for your own sites:
Personal or Work?"). The one with `"lastUsed":true` is the one they used last.

On yes, start it in the background (with `--profile "Name"` only if they picked one):
```
nohup ~/.alfred/current/bin/cli browser import --profile "Name" > "${TMPDIR:-/tmp}/alfred-browser.log" 2>&1 &
```
Say: "A window from 'security' asks for your Mac password, to unlock Chrome's key. Type it and click Allow (not
Always Allow: that would let any program on this Mac read it)."
Wait up to 11 minutes the same way (the log gets a line with `"ok"`). A line with `"ok":true` has the number of sites:
say "Done. Alfred's browser is signed in as you on N sites." Anything else: say in one plain line that nothing was
copied, and that they can say copy my logins in WhatsApp any time.
On no: run `~/.alfred/current/bin/cli browser no`, and say they can say copy my logins in WhatsApp any time.

## Apple's command line tools
Only when they ask for them ("install Apple's command line tools"): Alfred and its setup don't need them. Only for an
administrator (`id -Gn` has `admin`), and Apple's installer wants about 19 GB free. Start Apple's own installer:
```
xcode-select --install
```
Say: "A window from Apple asks to install the command line developer tools. Click Install, then Agree. It takes about
10 minutes; I'll wait." Then wait (run again until it says ready, up to 15 minutes):
```
for i in $(seq 1 22); do xcode-select -p >/dev/null 2>&1 && { echo ready; break; }; sleep 5; done
```
If they clicked Cancel, or Apple says there isn't enough disk space, or it isn't ready by then: say Alfred works without
them, and they can ask any Claude chat on this Mac to "install Apple's command line tools" later.
Once they are in and Alfred is already running (`~/.alfred/current/bin/cli` exists), restart it so its session can use
them: `~/.alfred/current/bin/cli restart`.

## WhatsApp for Mac
Only for an administrator (it goes into /Applications). Not an administrator: say "Getting WhatsApp for Mac needs an
administrator of this Mac. Ask them to install it from whatsapp.com/download, then ask me to turn on Alfred's old
chats." Then go on to step 10. One command: it downloads WhatsApp's own installer, checks it is
signed by WhatsApp (team 57T9237FN3) before anything is copied, puts the app in /Applications and opens it:
```
d="${TMPDIR:-/tmp}/alfred-wa"; rm -rf "$d"; mkdir -p "$d" &&
curl -fsSL -o "$d/WhatsApp.dmg" "https://web.whatsapp.com/desktop/mac_native/release/?configuration=Release" &&
hdiutil attach -nobrowse -readonly -mountpoint "$d/mnt" "$d/WhatsApp.dmg" >/dev/null &&
codesign --verify --deep --strict "$d/mnt/WhatsApp.app" && codesign -dv "$d/mnt/WhatsApp.app" 2>&1 | grep -qx 'TeamIdentifier=57T9237FN3' &&
ditto "$d/mnt/WhatsApp.app" /Applications/WhatsApp.app; r=$?
hdiutil detach "$d/mnt" >/dev/null 2>&1; rm -rf "$d"; [ "$r" = 0 ] && open -a /Applications/WhatsApp.app && echo installed
```
It can take a few minutes (about 400 MB). If it doesn't print "installed", say WhatsApp for Mac didn't install and offer
https://www.whatsapp.com/download instead.
Say: "WhatsApp for Mac is open and shows a code. On your phone: WhatsApp > Linked devices > Link a device, and point it
at the code on your Mac's screen. Tell me when it shows your chats."
When they say it does, go on with old chats (step 9, "WhatsApp for Mac is there").

## Fix Alfred's sign-in
WhatsApp told them "Claude needs you to sign in again on your Mac".
- `~/.alfred/state/claude-token` exists: Alfred runs on a saved sign-in of its own, and that is what lapsed. Do "Claude
  can't be reached from the background" below (a new one).
- Otherwise run `PATH="$HOME/.local/bin:$PATH" claude auth status --text`. Not logged in: start the sign-in in the
  background exactly as in step 5 ("Its sign-in"), say "A Claude sign-in page opened in your browser. Click
  Authorize.", and wait the same way.
- Then check, from the background, the way Alfred uses it: `~/.alfred/current/bin/cli claude-check`.
  - It says Claude answers: say "Done. Alfred answers again within a minute, and replies to what you sent meanwhile."
  - It doesn't: say what it printed in one plain line, then do "Claude can't be reached from the background".

## Claude can't be reached from the background
Rare: the Mac's Claude sign-in works here but not for Alfred's background session. The fix is a long-lived sign-in
just for Alfred, made in a Terminal window (the token is pasted there, never in this chat). Say:
- "Alfred's background session can't use your Claude sign-in on this Mac. One fix, once, in a Terminal window."
- "A browser page opens: click Authorize. The Terminal window then shows a long code starting with sk-ant-. Copy it
  and paste it on the line below it in the same window."
- "With this kind of sign-in, email and calendar from Claude's connectors don't work in Alfred."
Then open it (never osascript):
```
f="${TMPDIR:-/tmp}/alfred-claude-token.command"
printf '#!/bin/zsh\n%s claude-token\n' "$HOME/.alfred/current/bin/cli" > "$f" && chmod +x "$f" && open "$f"
```
When they say it's done:
- The setup had stopped (the log said "error: Claude could not be reached from the background"): finish it, the whole
  setup from where it stopped, in the background:
  `nohup ~/.alfred/current/bin/cli repair > "${TMPDIR:-/tmp}/alfred-setup.log" 2>&1 &`
  Never `link` or `start` instead: they skip the rest of the setup. Wait as in step 7. If it says it is set up but not
  started, their yes from step 4 stands: `ALFRED_ACCEPT_PROMPTS_OFF=1 ~/.alfred/current/bin/cli start`
  Then steps 8 to 10, as if from the start.
- Otherwise run `~/.alfred/current/bin/cli claude-check` and say what it found in one line.

## Switch Alfred to the Claude login
For email, calendar and Drive (apps from their Claude account load only on a normal Claude login, never on the saved
sign-in some Macs need). Only if `~/.alfred/state/claude-token` exists.
1. Check the login: `PATH="$HOME/.local/bin:$PATH" claude auth status --text`. Not logged in: sign in as in step 5 ("Its sign-in").
2. Set the saved sign-in aside and check: `mv ~/.alfred/state/claude-token ~/.alfred/state/claude-token.off && ~/.alfred/current/bin/cli claude-check`
3. It says Claude answers: `~/.alfred/current/bin/cli restart`; say "Done. Alfred now runs on your Claude login: ask it which apps can you use."
4. It doesn't: put it back, `mv ~/.alfred/state/claude-token.off ~/.alfred/state/claude-token && ~/.alfred/current/bin/cli restart`, and say
   "Alfred can't use your Claude login from the background on this Mac, so email and calendar can't work in it for now."

## Keep this Mac awake
- Plugged in, lid open: `~/.alfred/current/bin/cli awake on` (no password; the screen can still turn off). Off again:
  `~/.alfred/current/bin/cli awake off`. In WhatsApp: "keep my Mac awake", "let my Mac sleep".
- Lid shut: macOS sleeps whatever an app asks. lfg, a small free tool, keeps it awake with the lid shut for the hours they
  choose; it asks for their Mac password when they run it, in Terminal. Offer it once: "For the lid shut there's lfg: you
  type lfg in Terminal when you leave, and your Mac password. Want it?" On yes:
  `curl -fsSL https://raw.githubusercontent.com/udayanwalvekar/lfg/main/lfg.sh | bash`.

## Voice notes
They download by themselves after setup (Homebrew's whisper-cpp and ffmpeg, and a 550 MB voice model). If WhatsApp said
they need Homebrew, do Homebrew from step 5 first. Then start, in the background:
`nohup ~/.alfred/current/bin/cli voice-setup > "${TMPDIR:-/tmp}/alfred-voice.log" 2>&1 &`. Say "Voice notes are
getting ready. WhatsApp tells you when they work." Nothing else to wait for.

## Rules
- Run the setup, `link` and `repair` in the background: they wait for the phone, longer than one command may run.
- Their password is only ever typed into macOS's own window (or Homebrew's own Terminal window). Never ask for it or handle it.
- Open pages and installers with `open`. Not with osascript: that makes macOS ask for a permission it doesn't need.
- Never run `git` or `python3` on a Mac without Apple's tools: they open Apple's install window.
- Alfred has an `alfred` command too, but nobody needs it. Use `~/.alfred/current/bin/cli` yourself.
