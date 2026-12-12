# The topic notebook: a page's shape, and keeping it small

Made by the product: never edit it. Read it before you make a new topic page or its INDEX line, and when a page passes ~150 lines.

**Page shape** (`topics/<slug>.md`)
```
# Title
Last touched: YYYY-MM-DD

## Now            (10 lines max: current state, open loops, next step)
## Asked (his words)
## Decisions
## Files and links (full paths, URLs)
## Log            (- YYYY-MM-DD HH:MM what happened)
```

**No bloat, nothing lost**
- When a page passes ~150 lines, move the oldest log entries word for word to `topics/<slug>.log.md` (append, oldest first) and leave one line pointing there. Never delete anything from the notebook.
- INDEX is one line per topic, newest first, exactly `- slug | one-line summary | YYYY-MM-DD`. The keeper moves topics untouched for 30 days to `topics/archive/`. Moved, never deleted.
