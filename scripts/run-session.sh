#!/bin/zsh
# Starts the assistant's Claude Code session. The keeper runs this inside the hidden tmux session with a
# clean environment; this process then becomes claude (exec), so the watchdog sees claude's own
# command line.
#
#   scripts/run-session.sh           start the session (only from the keeper)
#   scripts/run-session.sh --print   print the command it would run (the token is never printed)
#
# Model and effort come from home/session.conf, read fresh at every start. Permission prompts are OFF
# (--dangerously-skip-permissions) so it can work while he is away; home/settings.json holds deny rules
# that keep the WhatsApp login, the tokens and the bridge's queue out of reach even so.
# The Claude account: the long-lived token from `claude setup-token` in <state>/claude-token, passed in
# the environment only (never on a command line, where any program could read it); without that file,
# his normal Claude Code login. When this Mac has ccd with an account added (src/lib/ccd.ts), the session
# starts through ccd instead, on the account with the most room; if ccd would start nothing, the old way.

ROOT=${0:A:h:h}
CONF=${CLAUDE_WA_CONFIG:-$ROOT/config.env}
[[ -r $CONF ]] || { echo "no config.env: run setup first"; exit 1 }
source $CONF
HOMEDIR=${HOME_DIR:-$ROOT/home}

MODEL=sonnet EFFORT=medium
[[ -r $HOMEDIR/session.conf ]] && source $HOMEDIR/session.conf
# Plain names only (sonnet, opus, opus[1m], claude-sonnet-5-5); anything else falls back.
model_re='^[A-Za-z0-9._-]+(\[[A-Za-z0-9]+\])?$' effort_re='^[A-Za-z0-9_-]+$'
if [[ ! $MODEL =~ $model_re || ! $EFFORT =~ $effort_re ]]; then
  echo "session.conf has an unusable MODEL/EFFORT; using sonnet/medium" >&2
  MODEL=sonnet EFFORT=medium
fi

CLAUDE=${CLAUDE_BIN:-claude}
# The stamp of the switched-on parts goes into the session's name: the watchdog restarts a session (once
# it is idle) whose stamp no longer matches the settings file, so a switch flipped later takes effect.
TAG=$(${NODE_BIN:-node} $ROOT/scripts/features.ts tag 2>/dev/null)
[[ $TAG =~ '^[0-9a-f]{6}$' ]] || TAG=000000
args=(
  --dangerously-skip-permissions
  --mcp-config $HOMEDIR/mcp-whatsapp.json
  --settings $HOMEDIR/settings.json
  --model $MODEL --effort $EFFORT
  --dangerously-load-development-channels server:whatsapp
  -n WhatsApp-$TAG
)

TOKEN_FILE=$CLAUDE_WA_STATE/claude-token
# Or a token kept in the keychain (TOKEN_KEYCHAIN="service/account" in config.env; TOKEN_KEYCHAIN_FILE when HOME can't find it).
kc_token() {
  [[ $TOKEN_KEYCHAIN =~ '^[A-Za-z0-9_.@-]+/[A-Za-z0-9_.@-]+$' ]] || return 1
  /usr/bin/security find-generic-password -s ${TOKEN_KEYCHAIN%%/*} -a ${TOKEN_KEYCHAIN#*/} -w ${TOKEN_KEYCHAIN_FILE:+$TOKEN_KEYCHAIN_FILE} 2>/dev/null
}
# A token's print (the first 16 hex of its SHA-256, no whitespace: src/lib/claude-blocked.ts tokenPrint), never the token;
# and whether Claude refused that token in the session in the last 6 hours (the watchdog noted its print): then it is
# set aside until a new one is saved (or those hours pass), and the session starts on this Mac's own login (or ccd)
# instead of stopping on it.
REFUSED_FILE=$CLAUDE_WA_STATE/claude-token-refused.json
tok_print() { print -rn -- "${1//[[:space:]]/}" | /usr/bin/shasum -a 256 2>/dev/null | cut -c1-16 }
tok_refused() {
  [[ -n $1 && -r $REFUSED_FILE ]] || return 1
  local j="$(cat $REFUSED_FILE 2>/dev/null)"
  [[ $j == *"\"fp\":\"$1\""* && $j =~ '"at":([0-9]+)' ]] || return 1
  (( $(date +%s) * 1000 - ${match[1]} < 21600000 ))
}
if [[ $1 == --print ]]; then
  acct=$([[ -s $TOKEN_FILE ]] && echo 'token file (claude setup-token)' || { [[ -n $TOKEN_KEYCHAIN ]] && echo 'keychain' || echo 'Claude Code login' })
  [[ -s $TOKEN_FILE ]] && tok_refused "$(tok_print "$(<$TOKEN_FILE)")" && acct='Claude Code login (the saved token was refused: set aside until a new one is saved)'
  print -r -- "account: $acct"
  print -r -- "folder: $HOMEDIR"
  print -r -- "$(${NODE_BIN:-node} $ROOT/scripts/ccd.ts status 2>/dev/null)"
  print -r -- "$CLAUDE ${(j: :)args}"
  exit 0
fi

# Never bill a pay-per-use key by accident, never another server.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_OAUTH_TOKEN
if [[ -s $TOKEN_FILE ]]; then
  chmod 600 $TOKEN_FILE 2>/dev/null
  export CLAUDE_CODE_OAUTH_TOKEN="$(<$TOKEN_FILE)"
  # Not CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: on Claude Code 2.1.332 it forces the permission mode back to
  # "manual", and the session can't work unattended (measured). A deny rule guards the token instead.
elif [[ -n $TOKEN_KEYCHAIN ]]; then
  kc=$(kc_token) && [[ $kc == sk-ant-* ]] && export CLAUDE_CODE_OAUTH_TOKEN=$kc
  unset kc
fi
# Which sign-in this session starts on, for the watchdog (src/lib/claude-blocked.ts sessionSignin): when Claude refuses
# it, the next start moves to the next sign-in this Mac has, and the problem report says which one lapsed.
signin=login tok_fp=
if [[ -n $CLAUDE_CODE_OAUTH_TOKEN ]]; then
  [[ -s $TOKEN_FILE ]] && signin=token || signin=keychain
  tok_fp=$(tok_print "$CLAUDE_CODE_OAUTH_TOKEN")
  [[ $tok_fp =~ '^[0-9a-f]{16}$' ]] || tok_fp=
  if tok_refused "$tok_fp"; then
    echo "the saved Claude token was refused before: starting on this Mac's own Claude login instead (until a new one is saved)" >&2
    unset CLAUDE_CODE_OAUTH_TOKEN
    signin=login tok_fp=
  fi
fi
note_signin() { [[ -n $CLAUDE_WA_STATE ]] && print -r -- "{\"source\":\"$1\",\"fp\":\"$2\",\"at\":$(( $(date +%s) * 1000 ))}" > $CLAUDE_WA_STATE/session-signin.json.tmp && mv -f $CLAUDE_WA_STATE/session-signin.json.tmp $CLAUDE_WA_STATE/session-signin.json }
# the assistant's own session: `<name> message` (for his other Claude Code chats) refuses to run here
export CLAUDE_WA_ASSISTANT=1
# group intro: his own recent intros next to the rules (CLAUDE.md pulls in intros.md); never holds up the start
${NODE_BIN:-node} $ROOT/scripts/intros.ts $HOMEDIR/intros.md >/dev/null 2>&1
cd $HOMEDIR || exit 1
# ccd: "<ccd path><TAB><accounts to pass over><TAB><chat id>" when it names an account to start on, else nothing.
# The chat id lets the watchdog read this session's own chat file for a usage limit.
ccd_line=$(CLAUDE_WA_STATE=$CLAUDE_WA_STATE CLAUDE_WA_CONFIG=$CONF ${NODE_BIN:-node} $ROOT/scripts/ccd.ts session ${CLAUDE_CODE_OAUTH_TOKEN:+--own-token} 2>/dev/null)
ccd_parts=("${(@ps:\t:)ccd_line}")
# Every session's chat id is noted (ccd or not), so the watchdog can read this session's own chat file for a usage
# limit or a lapsed login and tell her (src/lib/claude-blocked.ts) instead of leaving her with silence.
note_chat() { [[ -n $CLAUDE_WA_STATE ]] && print -r -- "{\"sessionId\":\"$1\",\"at\":$(( $(date +%s) * 1000 ))}" > $CLAUDE_WA_STATE/session-chat.json.tmp && mv -f $CLAUDE_WA_STATE/session-chat.json.tmp $CLAUDE_WA_STATE/session-chat.json }
# Apps from her Claude account (claude.ai connectors): only the ones she keeps load here (src/lib/apps.ts). The account
# is scanned now, with the account this session uses, and every other connector, a new one too, goes into this
# session's deny list before it starts. Anything short of a good scan written into the settings (a failed or empty
# scan, an unwritable file) = no connector at all in this session (fail closed). A session on ccd's accounts or a
# saved token gets none anyway (Claude Code loads connectors only on a claude.ai login): nothing to scan, none loaded.
# The session's name carries the new stamp, so the watchdog's check agrees.
if [[ ${#ccd_parts} == 3 && ${ccd_parts[1]} == /* ]]; then apps_src=ccd
elif [[ -n $CLAUDE_CODE_OAUTH_TOKEN ]]; then apps_src=token
else apps_src=login; fi
[[ $CLAUDE_WA_APPS_SOURCE == (login|token|ccd) ]] && apps_src=$CLAUDE_WA_APPS_SOURCE   # proofs only: a sandbox on a made-up token playing a claude.ai login
apps_out=$(CLAUDE_WA_STATE=$CLAUDE_WA_STATE CLAUDE_WA_CLAUDE_BIN=$CLAUDE ${NODE_BIN:-node} $ROOT/scripts/apps.ts refresh $HOMEDIR/settings.json --source $apps_src --session-env 2>/dev/null)
[[ $apps_src == login && $apps_out == *'"ok":true'* && $apps_out == *'"applied":true'* ]] || export ENABLE_CLAUDEAI_MCP_SERVERS=false
# NB-5 (fresh-Mac run): on a saved sign-in the session offered "connect Gmail to your Claude Code", which can never work
# there. It reads how it is signed in now (CLAUDE.md pulls in signin.md), and says the one fix that does.
NAME_TITLE=$(/usr/bin/plutil -extract title raw -o - $ROOT/product.json 2>/dev/null)
if [[ $apps_src == token && -s $TOKEN_FILE ]]; then
  print -r -- "You run on a saved Claude sign-in (a token), not his own Claude login. Apps from his Claude account (Gmail, Calendar, Drive …) can never load on it: never offer to connect one to Claude or Claude Code, it can't work here. When he asks for email, calendar or Drive, say in one line: \"Email and calendar need Claude signed in the normal way on your Mac. At your Mac, open the Claude app and say: switch ${NAME_TITLE:-Alfred} to my Claude login.\" Never his mail in a browser: Google's own pages never go in one." > $HOMEDIR/signin.md
elif [[ $apps_src != login ]]; then
  print -r -- "You run on a saved Claude account (through ccd or a key kept on this Mac), not his own Claude login. Apps from his Claude account (Gmail, Calendar, Drive …) can never load on it: never offer to connect one to Claude or Claude Code. When he asks for email, calendar or Drive, say in one line that apps from his Claude account don't load with the sign-in you use on this Mac. Never his mail in a browser: Google's own pages never go in one." > $HOMEDIR/signin.md
elif [[ $apps_src == login ]]; then
  print -r -- "You run on his own Claude login. Apps from his Claude account (Gmail, Calendar, Drive …) load here only as he chose: he can say \"which apps can you use?\" or \"let ${NAME_TITLE:-Alfred} use Slack\"." > $HOMEDIR/signin.md
fi
# NB-8: his Desktop, Documents and Downloads. Asked for at setup (`<name> files`); if not all allowed, the session warns
# him before its first look there, so three windows naming "tmux" are never a surprise on a Mac nobody is at.
files=$(<$CLAUDE_WA_STATE/files.json 2>/dev/null)
if [[ $files == *'"Desktop":"ok"'* && $files == *'"Documents":"ok"'* && $files == *'"Downloads":"ok"'* ]]; then
  print -r -- "His Desktop, Documents and Downloads folders are open to you (he allowed them at setup)." >> $HOMEDIR/signin.md
else
  print -r -- "His Desktop, Documents and Downloads may not be open to you yet (unless he allowed them after setup): his Mac asks him once per folder, in a window naming \"tmux\" (that's you). Before your first look into one of them in this chat, send him one line first: \"Your Mac will ask whether 'tmux' may open your Desktop, Documents and Downloads. That's me: click Allow.\" If he says he isn't at his Mac, don't look: ask him to say it again when he is, or to send the file from WhatsApp for Mac. Never wait minutes on a folder that doesn't answer: stop, and tell him in one line." >> $HOMEDIR/signin.md
fi
TAG=$(${NODE_BIN:-node} $ROOT/scripts/features.ts tag 2>/dev/null)
[[ $TAG =~ '^[0-9a-f]{6}$' ]] || TAG=000000
args[$(( ${args[(i)-n]} + 1 ))]=WhatsApp-$TAG   # the value after -n, wherever it is in the list
# No Apple command line tools on this Mac: git, python3 and the rest are stand-ins that open Apple's install window,
# on a Mac nobody may be at. An invalid DEVELOPER_DIR makes them fail at once with an error the session can read.
# And a stand-in for each of those tools first on the PATH (the fresh-Mac run saw the session's own `python3` open
# Apple's window), saying in one line why it can't run. Apple's tools need ~19 GB free, so many Macs never get them.
# Claude Code's Bash tool builds its PATH from a login shell, where macOS's path_helper puts /usr/bin first again, so
# the stand-ins also go in through CLAUDE_ENV_FILE, which Claude Code runs before each Bash command (its docs).
if ! ${CLAUDE_WA_XCODE_SELECT:-/usr/bin/xcode-select} -p >/dev/null 2>&1; then   # (the variable: tests only)
  export DEVELOPER_DIR=/nonexistent-apple-command-line-tools-not-installed
  shims=${APP_DIR:-$ROOT}/no-apple-tools
  mkdir -p $shims
  for t in git python3 python pip3 pip make cc c++ clang clang++ gcc g++ xcrun swift swiftc lldb; do
    print -r -- "#!/bin/sh
echo \"$t: Apple's command line tools aren't on this Mac, so $t can't run here. Do it another way (node is there), or tell him in one line that it needs Apple's command line tools.\" >&2
exit 127" > $shims/$t && chmod 755 $shims/$t
  done
  export PATH=$shims:$PATH
  print -r -- "export PATH=\"$shims:\$PATH\"
export DEVELOPER_DIR=$DEVELOPER_DIR" > $shims/env.sh
  export CLAUDE_ENV_FILE=$shims/env.sh
fi
if [[ ${#ccd_parts} == 3 && ${ccd_parts[1]} == /* && ${ccd_parts[3]} =~ '^[0-9a-f-]{36}$' ]]; then
  export CCD_SKIP=${ccd_parts[2]}
  note_signin ccd ''
  note_chat ${ccd_parts[3]}
  exec ${ccd_parts[1]} $args --session-id ${ccd_parts[3]}
fi
note_signin $signin "$tok_fp"
chat_id=${(L)$(/usr/bin/uuidgen 2>/dev/null)}
if [[ $chat_id =~ '^[0-9a-f-]{36}$' ]]; then
  note_chat $chat_id
  exec $CLAUDE $args --session-id $chat_id
fi
exec $CLAUDE $args
