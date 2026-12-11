#!/usr/bin/env bash
# Generates the server secrets and the phone's device token. Run once on your
# own computer. Nothing is written to disk; copy the output where it says.
set -euo pipefail

rand() { openssl rand -base64 32; }
AES=$(rand)
PEPPER=$(rand)
TOKEN=$(openssl rand -hex 32)
TOKEN_SHA=$(printf '%s' "$TOKEN" | openssl dgst -sha256 -r | cut -d' ' -f1)

cat <<OUT
== 1. Paste into a terminal in this repo (needs the Supabase CLI, logged in and linked) ==

supabase secrets set \\
  TB_OWNER_USER_ID=<your auth user id, from Authentication > Users> \\
  TB_KEY_VERSION=1 \\
  TB_AES_KEY_1='$AES' \\
  TB_PEPPER_1='$PEPPER' \\
  TB_DEVICE_TOKEN_SHA256=$TOKEN_SHA \\
  TB_DEFAULT_REGION=US

== 2. Type this into the Text bridge app on your phone (Device token) ==

$TOKEN

== 3. Back up the AES key and pepper somewhere safe (password manager). ==
   Lose them and every stored text is unreadable, by design.
OUT
