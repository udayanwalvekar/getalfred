#!/bin/zsh
# Keeps the WhatsApp Claude session alive in a hidden tmux session, and runs the self-healing watchdog
# every 20 s. Run by launchd (<prefix>.session, made by ./setup.sh). Nothing shows on screen.
# Peek at it any time:  tmux attach -t <its tmux name>   (leave it running: press ctrl-b, then d)
# Health and failure record:  ./setup.sh status

ROOT=${0:A:h:h}
SELF=$ROOT/scripts/session-keeper.sh
CONF=${CLAUDE_WA_CONFIG:-$ROOT/config.env}
[[ -r $CONF ]] || { echo "no config.env: run setup first"; sleep 60; exit 1 }
source $CONF
HOMEDIR=${HOME_DIR:-$ROOT/home}
export CLAUDE_WA_STATE CLAUDE_WA_PORT CLAUDE_WA_TMUX_NAME
[[ -n $CLAUDE_BIN ]] && export CLAUDE_WA_CLAUDE_BIN=$CLAUDE_BIN
[[ -n $TMUX_BIN ]] && export TMUX_BIN
NAME=$CLAUDE_WA_TMUX_NAME
TMUX_CMD=${TMUX_BIN:-tmux}
NODE=${NODE_BIN:-node}
BRIDGE_LABEL=${LABEL_PREFIX:-local.$(/usr/bin/plutil -extract name raw -o - $ROOT/product.json 2>/dev/null || print alfred)}.bridge
# The first time Claude Code opens the kit's home folder with permission prompts off it asks twice
# (trust this folder? / accept Bypass Permissions mode?). It answers those only when he said yes to
# running with prompts off: ./setup.sh start writes this file after showing him what that means.
CONSENT=$CLAUDE_WA_STATE/permissions-off-accepted
SESSION_PATH=${PATH}
for d in ${NODE:h} ${CLAUDE_BIN:h} ${TMUX_BIN:h}; do [[ -n $d && $d != . ]] && SESSION_PATH=$d:$SESSION_PATH; done
export PATH=$SESSION_PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
ts() { date -u +%FT%TZ }
# Claude Code finds his login in the keychain under his user name: never start the session without it.
export USER=${USER:-$(id -un)} LOGNAME=${LOGNAME:-$(id -un)}

# This script reloads itself when the file changes (a keeper started before a config change once kept
# launching the old model all day).
SELF_MTIME=$(stat -f %m $SELF 2>/dev/null)

# Pick "Yes" in a two-line menu whose default is "No, exit": one Down, check, then Enter.
choose_yes() {
  $TMUX_CMD send-keys -t "=$NAME:" Down
  sleep 0.4
  local line=$($TMUX_CMD capture-pane -p -t "=$NAME:" 2>/dev/null | grep '❯' | tail -1)
  if [[ $line == *Yes* ]]; then
    $TMUX_CMD send-keys -t "=$NAME:" Enter
    return 0
  fi
  echo "$(ts) expected the cursor on Yes, saw: ${line//[^[:print:]]/}"
  return 1
}

consent_noted=0
start_session() {
  if [[ ! -e $CONSENT ]]; then
    (( consent_noted++ % 180 == 0 )) && echo "$(ts) not starting the session yet: ./setup.sh start has not been run (it asks him first about permission prompts being off)"
    return
  fi
  echo "$(ts) starting session ($(grep -E '^(MODEL|EFFORT)=' $HOMEDIR/session.conf 2>/dev/null | tr '\n' ' '))"
  # A clean environment: nothing from launchd's or anyone's shell leaks into the session. The token (if any)
  # is read inside run-session.sh, so it never appears on a command line.
  $TMUX_CMD new-session -d -s $NAME -x 220 -y 60 -c $HOMEDIR \
    "env -i HOME=$HOME USER=$USER LOGNAME=$USER SHELL=/bin/zsh TERM=xterm-256color LANG=en_US.UTF-8 PATH=$PATH /bin/zsh $ROOT/scripts/run-session.sh; sleep 5"
  local trusted=0 accepted=0 confirmed=0
  # two minutes: run-session.sh checks her Claude account's apps (up to 25 s) and asks ccd before claude starts
  for i in {1..120}; do
    sleep 1
    pane=$($TMUX_CMD capture-pane -p -t "=$NAME:" 2>/dev/null) || return
    # Only the first start shows these two; Claude Code remembers both answers.
    if [[ $pane == *"Yes, I trust this folder"* && $trusted == 0 ]]; then
      choose_yes && trusted=1 && echo "$(ts) trusted the kit's home folder (first start)"
      continue
    fi
    if [[ $pane == *"Bypass Permissions mode"* && $pane == *"Yes, I accept"* && $accepted == 0 ]]; then
      choose_yes && accepted=1 && echo "$(ts) accepted permission prompts off (first start)"
      continue
    fi
    # Claude Code asks at every start to confirm a local (development) channel. Answer it.
    if [[ $pane == *"Loading development channels"* && $pane == *"I am using this for local development"* && $confirmed == 0 ]]; then
      $TMUX_CMD send-keys -t "=$NAME:" Enter
      echo "$(ts) confirmed development channel"
      confirmed=1
      continue
    fi
    # Claude Code's own questions at start ("Try the new fullscreen renderer?"): the safe answer, never a wait
    (( i % 3 == 0 )) && dialog_check
    # The chat prompt is up (its footer shows): every question is answered. Dialogs can come in any order, so
    # only this ends the loop.
    if [[ $confirmed == 1 && $pane == *"bypass permissions on"* ]]; then
      # An organization account can block channels: the session then starts but drops every message.
      sleep 6
      pane=$($TMUX_CMD capture-pane -p -t "=$NAME:" 2>/dev/null)
      if [[ $pane == *"waiting for your organization's policy"* || $pane == *"Messages are dropped"* || $pane == *"enable channels"* ]]; then
        echo "$(ts) PROBLEM: Claude Code is not delivering WhatsApp messages to the session: this Claude account's organization has not allowed channels (an Owner enables them under claude.ai > Organization settings > Claude Code > Channels), or its policy did not load. A personal Pro/Max account has no such switch."
      fi
      return
    fi
  done
  (( confirmed )) || echo "$(ts) did not see the channel confirmation prompt"
}

# Replace the session; $1 = queue position at the decision, $2 = --restart for a watchdog repair
# (a rollover is counted for the rollover crash-loop guard, a repair has its own limit).
replace_session() {
  $TMUX_CMD kill-session -t "=$NAME" 2>/dev/null
  echo "$(ts) replaced: $($NODE $ROOT/scripts/idle-check.ts finish $1 $2 2>&1)"
  start_session
}

# One watchdog tick (rules + tests: src/lib/watchdog.ts, src/lib/idle.ts). It prints at most one
# line: an action for us, "notified …", or "note …" when a condition changes.
watch() {
  local out queued
  out=$($NODE $ROOT/scripts/watchdog.ts tick 2>/dev/null)   # stdout only: it is parsed below
  [[ -z $out ]] && return
  case $out in
    restart_bridge\ *)
      echo "$(ts) watchdog: $out"
      launchctl kickstart -k gui/$(id -u)/$BRIDGE_LABEL 2>&1 | sed "s/^/$(ts) launchctl: /"
      ;;
    restart_session\ *|roll\ *)
      queued=$(echo $out | awk '{print $2}')
      if [[ $queued != <-> ]]; then echo "$(ts) watchdog: unexpected output, doing nothing: $out"; return; fi
      echo "$(ts) watchdog: $out"
      if [[ $out == roll\ * ]]; then replace_session $queued; else replace_session $queued --restart; fi
      ;;
    *)
      echo "$(ts) watchdog: $out"
      ;;
  esac
}

# NB-7 (fresh-Mac run, 12 Dec 2026): Claude Code's own questions ("Try the new fullscreen renderer?") on the hidden
# screen. Known ones get their safe answer (scripts/dialogs.ts); an unknown one is a PROBLEM line at once, and if it is
# still up a minute later she hears it once on WhatsApp, with what to do.
unknown_q= unknown_since=0 told_q=
dialog_check() {
  local pane out q i
  pane=$($TMUX_CMD capture-pane -p -t "=$NAME:" 2>/dev/null) || return
  out=$(print -r -- "$pane" | $NODE $ROOT/scripts/dialogs.ts check 2>/dev/null)
  case $out in
    answer\ *)
      local -a w=(${=out})
      for (( i = 0; i < w[2]; i++ )); do $TMUX_CMD send-keys -t "=$NAME:" Down; sleep 0.3; done
      for (( i = 0; i < w[3]; i++ )); do $TMUX_CMD send-keys -t "=$NAME:" Up; sleep 0.3; done
      $TMUX_CMD send-keys -t "=$NAME:" Enter
      echo "$(ts) answered Claude Code's question: ${out#answer * * }"
      unknown_q= ;;
    unknown\ *)
      q=${out#unknown }
      if [[ $q != $unknown_q ]]; then
        unknown_q=$q unknown_since=$(date +%s)
        echo "$(ts) PROBLEM: Claude Code is asking a question on Alfred's screen that nothing here answers: \"$q\" (at the Mac: ask Claude to answer Alfred's Claude Code question)"
      elif (( $(date +%s) - unknown_since >= 60 )) && [[ $told_q != $q ]]; then
        $NODE $ROOT/scripts/dialogs.ts tell "$q" >/dev/null 2>&1 && told_q=$q
      fi ;;
    *) unknown_q= ;;
  esac
}

n=0
while true; do
  if [[ $(stat -f %m $SELF 2>/dev/null) != $SELF_MTIME ]]; then
    echo "$(ts) keeper script changed: reloading"
    exec /bin/zsh $SELF
  fi
  if ! $TMUX_CMD has-session -t "=$NAME" 2>/dev/null; then
    start_session
  else
    dialog_check
    watch
  fi
  if (( n % 1080 == 0 )); then   # every ~6 hours: topics untouched for 30 days move to topics/archive (never deleted)
    out=$($NODE $ROOT/scripts/archive-topics.ts $HOMEDIR/topics 2>&1)
    [[ -n $out ]] && echo "$(ts) $out"
  fi
  n=$((n + 1))
  sleep 20
done
