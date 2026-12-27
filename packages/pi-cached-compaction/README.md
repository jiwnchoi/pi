# @jiwnchoi/pi-cached-compaction

Context checkpoint compaction for Pi with prompt cache reuse and proactive
background summarization.

Automatic threshold compaction starts generating a checkpoint proactively in the
background at `turn_end` once context usage crosses 85% of Pi's effective
auto-compaction threshold (including model overrides), so multi-turn tool calls
keep running without triggering `Auto-compaction cancelled` messages.

By default, summarization reuses the live session prefix (`systemPrompt`, active
`tools` with `toolChoice: "none"`, projected messages up to the cut point, and
the active `sessionId` with `cacheRetention: "short"`) so provider prompt caches
hit on the summarized history. If the cached request is rejected or produces a
tool call, it automatically falls back to serialized compaction. Truncated
responses (`stopReason: "length"`) retry without reasoning and then with the
model's full `maxTokens`, and transient provider errors retry with backoff.

A completed checkpoint is applied at the next turn boundary, or immediately when
idle. If Pi's threshold is reached while a background checkpoint is still in
flight, `session_before_compact` awaits the in-flight job and applies it instead
of cancelling auto-compaction. Messages retained by the original checkpoint and
all messages added while summarizing remain in context. Background requests are
discarded on branch/model changes, another compaction, context edits, session
replacement, or reload.

Manual `/compact` and context-overflow recovery still run in the foreground. If
background summarization fails, the next automatic attempt falls back to Pi's
normal compaction.

## Optional Configuration

Create `~/.pi/agent/cached-compaction.json` to override defaults:

```json
{
  "triggerRatio": 0.85,
  "usePromptCache": true,
  "model": "provider/model-id"
}
```

- `triggerRatio`: Fraction of Pi's effective threshold (`0.5`–`0.98`, default `0.85`).
- `usePromptCache`: Reuse the session prompt cache prefix when using the active model (default `true`).
- `model`: Optional `"provider/model-id"` override for summarization (uses serialized mode when different from the active model).
