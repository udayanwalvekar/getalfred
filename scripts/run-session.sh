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
if [[ $1 == --print ]]; then
  print -r -- "account: $([[ -s $TOKEN_FILE ]] && echo 'token file (claude setup-token)' || { [[ -n $TOKEN_KEYCHAIN ]] && echo 'keychain' || echo 'Claude Code login' })"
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
# the assistant's own session: `<name> message` (for his other Claude Code chats) refuses to run here
export CLAUDE_WA_ASSISTANT=1
# group intro: his own recent intros next to the rules (CLAUDE.md pulls in intros.md); never holds up the start
${NODE_BIN:-node} $ROOT/scripts/intros.ts $HOMEDIR/intros.md >/dev/null 2>&1
cd $HOMEDIR || exit 1
# ccd: "<ccd path><TAB><accounts to pass over><TAB><chat id>" when it names an account to start on, else nothing.
# The chat id lets the watchdog read this session's own chat file for a usage limit.
ccd_line=$(CLAUDE_WA_STATE=$CLAUDE_WA_STATE CLAUDE_WA_CONFIG=$CONF ${NODE_BIN:-node} $ROOT/scripts/ccd.ts session ${CLAUDE_CODE_OAUTH_TOKEN:+--own-token} 2>/dev/null)
ccd_parts=("${(@ps:\t:)ccd_line}")
if [[ ${#ccd_parts} == 3 && ${ccd_parts[1]} == /* && ${ccd_parts[3]} =~ '^[0-9a-f-]{36}$' ]]; then
  export CCD_SKIP=${ccd_parts[2]}
  exec ${ccd_parts[1]} $args --session-id ${ccd_parts[3]}
fi
exec $CLAUDE $args
