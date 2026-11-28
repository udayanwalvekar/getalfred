#!/bin/zsh
# The history helper (src/native/wa-history-copy.c): the only program that opens WhatsApp Desktop's data,
# so the macOS pop-up "… would like to access data from other apps" is never tied to bridge restarts.
# It runs as its own launchd agent; he gives this ONE small program Full Disk Access once.
#
#   scripts/history-helper.sh build                  compile bin/wa-history-copy for this Mac (runs nothing, shows nothing)
#   scripts/history-helper.sh install                no-pop-up mode: the helper reads WhatsApp's data only once
#                                                    Full Disk Access is on for it; never a pop-up
#   scripts/history-helper.sh install --allow-popup  no Full Disk Access needed: macOS asks once at every Mac
#                                                    login ("wa-history-copy would like to access data from other
#                                                    apps"), Allow lasts until the Mac restarts
#   scripts/history-helper.sh restart                after Full Disk Access was switched on (not needed: it looks again by itself)
#   scripts/history-helper.sh status                 running? Full Disk Access on? (asks the helper; shows nothing)
#   scripts/history-helper.sh uninstall              stop and remove it
#
# Rebuilding makes a new program as far as macOS is concerned, so its Full Disk Access switch would have to
# be given again: `build` does nothing when the source and the state folder are unchanged.
# On screen: `install` makes macOS show its "Background Items Added" notice once.

ROOT=${0:A:h:h}
CONF=${CLAUDE_WA_CONFIG:-$ROOT/config.env}
[[ -r $CONF && -z $CLAUDE_WA_NO_CONFIG ]] && source $CONF   # tests set CLAUDE_WA_NO_CONFIG=1
SRC=$ROOT/src/native/wa-history-copy.c
BIN=${HELPER_BIN:-$ROOT/bin/wa-history-copy}
DEFAULT_STATE=$HOME/.claude/channels/whatsapp   # the program's own default when none is compiled in
STATE=${CLAUDE_WA_STATE:-$HOME/.$(/usr/bin/plutil -extract name raw -o - $ROOT/product.json 2>/dev/null || print alfred)/state}
LABEL=${LABEL_PREFIX:-local.$(/usr/bin/plutil -extract name raw -o - $ROOT/product.json 2>/dev/null || print alfred)}.history
PLIST=$HOME/Library/LaunchAgents/$LABEL.plist
SOCK=$STATE/history-helper.sock
NO_POPUP=$STATE/history-helper.no-popup
DOMAIN=gui/$(id -u)
NODE=${NODE_BIN:-node}
PNAME=$(/usr/bin/plutil -extract name raw -o - $ROOT/product.json 2>/dev/null || print alfred)


build() {
  local want="$(shasum -a 256 $SRC | cut -d' ' -f1) $STATE"
  if [[ -x $BIN && -r $BIN.source-sha256 && "$(<$BIN.source-sha256)" == "$want" ]]; then
    echo "built already: $BIN"
    return 0
  fi
  [[ -x $BIN ]] && echo "NOTE: this is a new build: if Full Disk Access was on for the old one, it has to be given again ($PNAME history)."
  mkdir -p ${BIN:h}
  compile $BIN || { echo "build failed (needs the Xcode command line tools: xcode-select --install)"; return 1 }
  print -r -- "$want" > $BIN.source-sha256
  echo "built: $BIN"
}

# Compile + sign. Hardened runtime: macOS then refuses to load anyone else's code into this
# program (DYLD_INSERT_LIBRARIES and friends), so its Full Disk Access can't be borrowed.
compile() {
  # The state folder is compiled in when it is not the default one (the program takes no arguments).
  local -a flags
  [[ $STATE != $DEFAULT_STATE ]] && flags=(-DWA_STATE_DIR="\"$STATE\"")
  cc -O2 -Wall -Wextra $flags -o $1 $SRC -lsqlite3 && codesign --force --sign - --options runtime $1 2>/dev/null
}

plist() {
  local made=${LAUNCHD_DIR:-$ROOT/launchd}/$LABEL.plist
  [[ -r $made ]] || $NODE $ROOT/scripts/kit-config.ts files >/dev/null || return 1
  cp $made $PLIST
}

loaded() { launchctl print $DOMAIN/$LABEL >/dev/null 2>&1 }

status() {
  if [[ ! -S $SOCK ]]; then
    echo "not installed (or not started yet): chat history can't be read. Install: $PNAME history"
    return 1
  fi
  $NODE --input-type=module -e "
    import { askHelper } from '$ROOT/src/lib/history.ts'
    const r = await askHelper('$SOCK', 'status', 3000)
    const noPopup = $([[ -e $NO_POPUP ]] && echo true || echo false)
    const busy = r.busyWith ? ' Busy now: ' + r.busyWith + ' (' + Math.round(r.busyMs / 1000) + ' s; it stops a stuck job by itself after 15 s).' : ''
    if (r.timedOut) console.log('helper is running but not answering: a macOS pop-up may be waiting on the Mac screen, or it is stuck. Fix: scripts/history-helper.sh restart')
    else if (!r.ok) console.log('helper is not running: ' + (r.error ?? 'no answer'))
    else if (r.fda) console.log('helper running (pid ' + r.pid + '). Full Disk Access: ON. macOS will never ask.' + busy)
    else if (noPopup) console.log('helper running (pid ' + r.pid + '). Full Disk Access: OFF, no-pop-up mode: chat history stays unreadable (and no pop-up can come) until Full Disk Access is switched on for $BIN ($PNAME history)')
    else console.log('helper running (pid ' + r.pid + '). Full Disk Access: OFF. macOS asks once after every Mac login; Allow lasts until the Mac restarts.')
    process.exit(r.ok && (r.fda || !noPopup) ? 0 : 3)
  "
}

case $1 in
  build) build ;;
  install)
    build || exit 1
    mkdir -p $STATE && chmod 700 $STATE
    if [[ $2 == --allow-popup ]]; then rm -f $NO_POPUP; else : > $NO_POPUP; fi
    plist || exit 1
    if loaded; then
      # Never restart a running helper here: in --allow-popup mode that throws away its Allow (a new pop-up).
      echo "already installed and running; the mode is updated (the helper reads it on every request)."
    else
      launchctl bootstrap $DOMAIN $PLIST
      sleep 2
    fi
    status
    ;;
  restart)
    [[ ! -e $NO_POPUP ]] && echo "NOTE: pop-up mode: unless Full Disk Access is on, macOS asks once more now (wa-history-copy would like to access data from other apps)."
    launchctl kickstart -k $DOMAIN/$LABEL && sleep 2 && status
    ;;
  build-to) compile $2 ;;   # for the tests: the installed recipe, to another path
  status)
    status; rc=$?
    # Only the open WhatsApp app writes new messages into its database.
    /usr/bin/pgrep -x WhatsApp >/dev/null || echo "NOTE: WhatsApp is not open on this Mac: the history stops at the moment it was closed and catches up once it is opened."
    exit $rc ;;
  uninstall)
    if loaded && ! launchctl bootout $DOMAIN/$LABEL; then echo "could not stop the helper; nothing removed"; exit 1; fi
    rm -f $PLIST $SOCK $SOCK.lock $NO_POPUP
    echo "removed: chat history can't be read until it is installed again"
    ;;
  *) sed -n '2,17p' $0; exit 2 ;;
esac
