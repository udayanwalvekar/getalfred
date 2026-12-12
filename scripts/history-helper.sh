#!/bin/zsh
# The history helper (src/native/wa-history-copy.c): the only program that opens WhatsApp Desktop's data,
# so the macOS pop-up "… would like to access data from other apps" is never tied to bridge restarts.
# It runs as its own launchd agent; he gives this ONE small program Full Disk Access once.
#
#   scripts/history-helper.sh build                  bin/wa-history-copy for this Mac: the release's prebuilt one (checksum
#                                                    checked) for the usual install folder, else compiled here
#   scripts/history-helper.sh prebuild DIR           the release's build (both chips, signed ad hoc, with its checksum)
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


# The prebuilt helper in the package (the release builds it: `prebuild`): for the default install folder
# (~/.<name>/state) nothing is compiled on her Mac, so Apple's command line tools are not needed (they need ~19 GB free:
# fresh-Mac run, 12 Dec 2026). Its checksum is checked before it is used. Anything else (a sandbox, a kit run from its
# own folder) compiles as before.
PREBUILT=$ROOT/prebuilt/wa-history-copy
REPLACED=0   # 1 = this run put a new file in place: a helper already running must be started again to use it
from_prebuilt() {
  [[ $STATE == $HOME/.$PNAME/state && -f $PREBUILT && -r $PREBUILT.sha256 ]] || return 1
  # built from this very source (a stale prebuilt/ beside edited C is never used)
  local src_sum=$(shasum -a 256 $SRC 2>/dev/null | cut -d' ' -f1)
  [[ -n $src_sum && "$(<$PREBUILT.source-sha256 2>/dev/null)" == "$src_sum" ]] || { echo "the prebuilt helper is not from this source: not used"; return 1 }
  local want=$(cut -d' ' -f1 < $PREBUILT.sha256) got=$(shasum -a 256 $PREBUILT | cut -d' ' -f1)
  [[ -n $want && $want == $got ]] || { echo "the prebuilt helper does not match its checksum: not used"; return 1 }
  if [[ -x $BIN && "$(<$BIN.source-sha256 2>/dev/null)" == "prebuilt $want" ]]; then echo "in place already: $BIN"; return 0; fi
  mkdir -p ${BIN:h} && cp $PREBUILT $BIN.tmp && chmod 755 $BIN.tmp || return 1
  # checked before it replaces anything: a bad file never takes the place of a helper that works
  /usr/bin/codesign --verify $BIN.tmp 2>/dev/null || { echo "the prebuilt helper's signature does not verify: not used"; rm -f $BIN.tmp; return 1 }
  [[ -x $BIN ]] && echo "NOTE: a new helper: if Full Disk Access was on for the old one, it has to be given again ($PNAME history)."
  mv -f $BIN.tmp $BIN || return 1
  print -r -- "prebuilt $want" > $BIN.source-sha256
  REPLACED=1
  echo "in place: $BIN (prebuilt, checksum checked)"
}

# The release's own build of it (release.yml, scripts/release.sh): Apple silicon and Intel in one file, macOS 13.5 and
# later, the install folder under the real home folder, hardened runtime, signed ad hoc, and its checksum beside it.
prebuild() {
  local out=$1 tmp
  [[ -n $out ]] || { echo "usage: history-helper.sh prebuild DIR"; return 2 }
  mkdir -p $out && tmp=$(mktemp -d) || return 1
  cc -O2 -Wall -Wextra -mmacosx-version-min=13.5 -DWA_STATE_REL="\".$PNAME/state\"" -arch arm64 -o $tmp/arm64 $SRC -lsqlite3 \
    && cc -O2 -Wall -Wextra -mmacosx-version-min=13.5 -DWA_STATE_REL="\".$PNAME/state\"" -arch x86_64 -o $tmp/x86_64 $SRC -lsqlite3 \
    && lipo -create -output $out/wa-history-copy $tmp/arm64 $tmp/x86_64 \
    && codesign --force --sign - --options runtime $out/wa-history-copy || { rm -rf $tmp; echo "prebuild failed"; return 1 }
  rm -rf $tmp
  shasum -a 256 $out/wa-history-copy | sed 's|  .*|  wa-history-copy|' > $out/wa-history-copy.sha256
  shasum -a 256 $SRC | cut -d' ' -f1 > $out/wa-history-copy.source-sha256
  echo "built: $out/wa-history-copy ($(lipo -archs $out/wa-history-copy))"
}

build() {
  # one built on this Mac from the same source stays: replacing it would cost the Full Disk Access it may have
  if [[ -x $BIN && -r $BIN.source-sha256 && "$(<$BIN.source-sha256)" == "$(shasum -a 256 $SRC 2>/dev/null | cut -d' ' -f1) $STATE" ]]; then
    echo "built already: $BIN"; return 0
  fi
  from_prebuilt && return 0
  local want="$(shasum -a 256 $SRC | cut -d' ' -f1) $STATE"
  if [[ -x $BIN && -r $BIN.source-sha256 && "$(<$BIN.source-sha256)" == "$want" ]]; then
    echo "built already: $BIN"
    return 0
  fi
  [[ -x $BIN ]] && echo "NOTE: this is a new build: if Full Disk Access was on for the old one, it has to be given again ($PNAME history)."
  mkdir -p ${BIN:h}
  compile $BIN || { echo "build failed (needs the Xcode command line tools: xcode-select --install)"; return 1 }
  print -r -- "$want" > $BIN.source-sha256
  REPLACED=1
  echo "built: $BIN"
}

# Compile + sign. Hardened runtime: macOS then refuses to load anyone else's code into this
# program (DYLD_INSERT_LIBRARIES and friends), so its Full Disk Access can't be borrowed.
compile() {
  # Without Apple's command line tools, cc is Apple's stand-in that opens its install window (~19 GB): never call it then.
  /usr/bin/xcode-select -p >/dev/null 2>&1 || { echo "no compiler on this Mac (Apple's command line tools aren't in)"; return 1 }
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
    if loaded && (( REPLACED )); then
      # a new file: the running helper is the old one, so it is started again (its Full Disk Access is the new file's)
      launchctl kickstart -k $DOMAIN/$LABEL && sleep 2
    elif loaded; then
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
  prebuild) prebuild $2 ;;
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
