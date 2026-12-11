# Text bridge

Lets Claude read the texts on your Android phone, for the people you pick, and (v2) send texts you approve,
or that pass auto-send's guardrails while you have it switched on.

```
Android app ──HTTPS, plaintext──▶ ingest Edge Function ──encrypted──▶ Postgres
 (sideloaded)                     normalize + HMAC + AES-GCM          (RLS, no plaintext)
                                                                          │
Claude ◀──MCP over OAuth── mcp Edge Function ◀──user token, RLS──────────┘
                           decrypts, read-only tools
```

- **`supabase/`**: migration, the `ingest` and `mcp` Edge Functions, tests.
- **`android/`**: the phone app. Built by CI; download the APK from the Actions tab.
- **`consent/`**: the static "Allow Claude?" page used during the one-time Claude login.
- **`docs/SETUP.md`**: step-by-step setup. Start here.
- **`docs/SENDING-SETUP.md`**: turning on texting from Claude (Firebase push, approvals, auto-send).

## Design in one screen

- **The phone does no crypto.** It sends plaintext over TLS to `ingest`, which normalizes numbers to E.164,
  hashes them with HMAC-SHA256 + a secret pepper (a plain hash of a phone number is trivially brute-forced), and
  encrypts bodies, numbers and names with AES-256-GCM. The AAD binds each ciphertext to its row.
- **Keys are versioned.** `TB_AES_KEY_n` / `TB_PEPPER_n` function secrets, `key_version` / `hash_version` columns.
- **Allow list is enforced twice:** the phone only uploads allowed people, and the server drops anyone not on the list.
- **Sync off = hard delete.** Deleting a contact row cascades to their messages in the same statement.
- **The phone's SMS database is the upload queue.** A watermark only advances after the server confirms, so texts
  survive being offline or a paused project. WorkManager retries with backoff; a 30-minute job catches sent texts
  and pings daily to keep the free project awake.
- **MCP auth** uses `@supabase/server` (`withOAuthProtectedResource` + `withSupabase({ auth: 'user' })`). One token,
  no custom scopes (Supabase doesn't support them yet), and every tool is read-only. Only `TB_OWNER_USER_ID` gets in.

## Tools Claude gets

`list_contacts`, `get_conversation`, `recent_messages`, `search_messages`, `conversation_stats`,
`get_my_writing_style`, `bridge_status`, and for sending `send_text` and `check_sent_texts`.

## Sending (v2)

- `send_text` only **queues** a text in `outbox` (encrypted like everything else). The decision, a tap or
  auto, is made by `tb_queue_send()` in Postgres under a per-owner lock, so rate limits can't be raced and no
  prompt can argue with it. Default is a tap. Auto-send needs: auto-send on (expires: 15 min / 1 h / 8 h),
  the person ticked for auto, the reply is in the conversation Claude last opened (30 min), they texted in the
  last day, no code/link/number in the text, under 3/h per person and 10/h total.
- The server pokes the phone with a content-free FCM push (HTTP v1, service-account JWT signed in Deno). The phone
  fetches the outbox over HTTPS, notifies or sends, and **claims** each text before sending: `approved -> sending`
  is a conditional update, so a text can go out at most once. Android's sent callback reports `sent` / `failed`.
- Kill switch (`tb_kill_switch`) turns auto off and rejects everything not yet handed to Android.
- Texts sent for Claude are tagged `sent_by_claude` on sync and excluded from `get_my_writing_style`.

## Tests

```bash
cd supabase && deno task test     # crypto, number matching, ingest, MCP tools, OAuth gate
# Postgres migration / RLS / cascade tests: see .github/workflows/ci.yml
cd android && ./gradlew testDebugUnitTest assembleDebug
```
