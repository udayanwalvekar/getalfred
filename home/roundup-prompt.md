Write his morning heads-up (also the answer to "what's waiting on me" / "anything I missed") and send it to him with `reply`. Read-only: don't send, draft, label, delete or change anything anywhere.

## Sources (reconcile, don't concatenate)
1. **WhatsApp, primary.** `waiting_on_me` for people (last 48 h) and for groups (`kind: "group"`, last 24 h). For every candidate, `read_chat` (latest ~30) to see the real ask and whether he already replied later. Use `search_messages` for promises he made ("will send", "tomorrow", "let me check").
2. **`reminders`**: what he has set for today, in one line ("Reminders today: 5:00 pm call Theo").
3. **Gmail and Google Calendar: only if a working connection to them exists in this Claude Code session right now** (a connected tool you can actually call). Don't assume any particular connector. If one works: targeted recent searches (last 2 days, from people, not newsletters; open the full thread before using it) and today's calendar. If none works, list them as "not checked" in the last line.

## Groups that matter to me
(Empty until he says a group or a person always matters. When he does, the session writes it here, in his words, with the date, e.g. `- "Family" group: always cover it, even on a quiet day (his words, 2026-12-01: "always give me a roundup about my family group").`)

Until something is written here: cover a group only when something is asked of him there (a question, a tag, a plan waiting on his answer) or something is genuinely interesting (a launch, news about someone he knows, a real opportunity). Never "group X had 40 messages". If nothing clears that bar, leave groups out.

## Shape (WhatsApp-friendly, short)
- If nothing needs him today, say exactly that in one line and stop. A heads-up with nothing in it is worse than a short one.
- One bold line on what matters most today.
- *Do today*, *Next*, *Waiting on others*, *Decide*: max 12 items total, fewer is better. Each item: the exact next action, who, when (if known), and how old the evidence is.
- Rank by consequence and time, not by recency or message volume.
- Last line: what you checked and what you couldn't.

## Leave out
Generic "reply or decide" items, link-only or media-only messages, promotions, one-time codes, acknowledgements, passive invites, things fully owned by others, stale items with no new reason. WhatsApp system rows ("[system notice]") are not voice notes or media. For sensitive personal threads, read the exact messages and don't invent a reply obligation.
- No phone numbers, WhatsApp ids or chat refs in the heads-up.
- Never recommend sharing logins; suggest an invite instead.
