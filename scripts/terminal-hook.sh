#!/bin/sh
# "Message from your Claude": the front door of the two hooks in the person's Claude Code settings (Stop and
# UserPromptSubmit run this in every Claude Code chat). Usage: terminal-hook.sh stop|prompt
#
# Nothing waiting in this chat (no marker file) and no WhatsApp in the prompt: exit at once, no node start.
# Otherwise hand the same input to terminal-hook.ts. Never blocks a prompt or a stop, always exits 0.
in=$(cat)
ROOT=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd) || exit 0
conf="$ROOT/config.env"
val() { sed -n "s/^$1=\"\\(.*\\)\"\$/\\1/p" "$conf" 2>/dev/null | head -n 1; }
STATE=${CLAUDE_WA_STATE:-$(val CLAUDE_WA_STATE)}
[ -n "$STATE" ] && [ -f "$STATE/terminal-on" ] || exit 0          # the part is off (or not set up): nothing to do
sid=$(printf '%s' "$in" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F-]\{36\}\)".*/\1/p' | head -n 1)
[ -n "$sid" ] || exit 0
if [ ! -f "$STATE/terminal/$sid" ]; then
  # nothing waiting here: only a prompt that names WhatsApp (or the product) gets the one note on how to message from here
  [ "$1" = prompt ] || exit 0
  name=$(sed -n 's/^[[:space:]]*"name"[[:space:]]*:[[:space:]]*"\([a-z0-9-]*\)".*/\1/p' "$ROOT/product.json" 2>/dev/null | head -n 1)
  printf '%s' "$in" | sed -n 's/.*"prompt"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | grep -qiE "whatsapp${name:+|$name}" || exit 0
  [ -f "$STATE/terminal/hinted-$sid" ] && exit 0
fi
NODE=${CLAUDE_WA_NODE:-$(val NODE_BIN)}
[ -x "$NODE" ] || NODE=node
printf '%s' "$in" | CLAUDE_WA_CONFIG="$conf" "$NODE" "$ROOT/scripts/terminal-hook.ts" "$1"
exit 0
