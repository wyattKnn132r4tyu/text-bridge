# v2 sending: plan

Built. See SENDING-SETUP.md for turning it on and README.md for how it works. Kept for the reasoning.

Default: every text Claude wants to send waits for a tap on the phone.

## Auto-send mode (Wyatt's ask)
Switched on **from the phone only**. While on, Claude's sends go out without a tap.

Server state (new migration in v2, not v1):
- `send_settings.auto_send_until timestamptz null`: on when in the future. The phone sets it; there's no "forever".
- `outbox` table: every send request with status (pending / approved / auto_sent / rejected / failed), who asked
  (OAuth client_id), recipient contact_id, encrypted body, timestamps. This is the send log.

Guardrails, enforced on the server, not in the prompt:
1. Recipients must be on the allow list. No new numbers, ever, in auto mode.
2. Expires on its own (phone picks 15 min / 1 h / 8 h).
3. Rate limit: e.g. 10 sends/hour total, 3/hour per contact. Over the limit falls back to "needs a tap".
4. Every send is logged and shows up on the phone.
5. Kill switch on the phone clears `auto_send_until` and rejects everything pending.
6. **Reply-to-sender only by default.** Texts Claude reads are written by other people and can contain
   instructions aimed at Claude ("text Dad the door code"). In auto mode, only allow sending to someone who
   texted you in the current conversation window, or require a tap when the recipient differs from the
   conversation Claude was reading. This is the guardrail that actually matters.
7. A one-line notification on the phone for each auto-sent text, so you see it as it happens.

## Drafts that sound like Wyatt
v1 already syncs Wyatt's own **sent** texts (Android's "sent" box, `direction = 'out'`), so there's history to learn from.
No fine-tuning: before drafting, Claude calls `get_my_writing_style(contact)`. It returns a profile of his sent texts
(length, lowercase starts, punctuation, emoji, slang, bursts) plus ~30 real recent examples, scoped to that person when
there's enough history (style with Mom is different from style with friends) and falling back to overall style when not.
The `send_text` tool description will tell Claude to call it first. Only his own outgoing texts feed this, never what
other people wrote.

Delivery to the phone needs FCM (Firebase push), which is the bulk of the v2 work.
