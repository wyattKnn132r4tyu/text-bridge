# Calls (call-twin)

[call-twin](https://github.com/wyattKnn132r4tyu/call-twin) answers missed calls in Wyatt's cloned voice on his PC. This part of text-bridge does three things: it tells the PC who's calling, it stores each call encrypted, and it lets Claude read the calls back.

## What's stored

Calls use the same rules as texts. The caller's number, the transcript and the summary are AES-GCM encrypted by the `calls` Edge Function. The recording is encrypted the same way before it goes into the private `call-recordings` Storage bucket. The database sees only times, durations, an urgent flag and a keyed hash of the number. Calls are deleted after `TB_CALL_RETENTION_DAYS` (90 by default; 0 keeps them forever). Turning sync off for a person deletes their calls along with their texts, recordings included, and also any calls from their number from before they were on the list.

## Endpoints (`functions/calls`)

| Route | Auth | What |
| --- | --- | --- |
| `POST /calls/lookup` | PC token | Caller's name and last 20 texts with them (allow-listed people only), plus a statistical profile of how Wyatt texts. It never includes texts sent to anyone else. |
| `POST /calls/save` | PC token | One finished call: summary, transcript, recording (base64, up to 30 MB). |
| `GET /calls/play?t=` | signed link | Decrypted recording. Links come from the MCP `get_call` tool and expire after 30 minutes. |

The PC has its own token (`TB_PC_TOKEN_SHA256`), separate from the phone's, so either one can be revoked on its own.

## MCP tools

- `list_calls`: calls newest first with summaries, optionally for one person.
- `get_call`: one call's transcript, its summary and a 30-minute playback link.

## Deploy

1. Apply `migrations/20261211200000_calls.sql`. It creates the table, RLS and the private bucket.
2. Deploy the `calls` function (`verify_jwt = false`, already in `config.toml`), and redeploy `mcp`.
3. Set these secrets: `TB_PC_TOKEN_SHA256` (call-twin's `make-token.bat` prints it), and optionally `TB_CALL_RETENTION_DAYS`.
