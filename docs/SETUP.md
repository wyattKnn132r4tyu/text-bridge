# Setting up Text bridge (read-only v1)

About an hour, start to finish. Do the steps in order. Anything in `<angle brackets>` is yours to fill in.

## 0. Before you start

- **Turn off RCS** in Google Messages: Settings → RCS chats → off. RCS texts don't go through the normal SMS
  system, so the bridge can't see them. You lose typing dots, read receipts and full-quality photos.
- **Pictures and group texts don't sync in v1.** Those are MMS, a different system. Plain one-to-one texts only.
- Install the [Supabase CLI](https://supabase.com/docs/guides/cli) on your computer and run `supabase login`.

## 1. Wake up the Supabase project

Text bridge has its own project, `dzqcvomjtwpwhkcxvbyl` (separate from your other app). On the free plan it pauses
again after about a week with no traffic; the phone app checks in daily to prevent that, but if the phone is off
for a week it'll pause and texts queue on the phone until you restore it from the dashboard. Upgrading to Pro removes that risk.

## 2. Supabase dashboard settings

1. **Signing key.** Project Settings → JWT Keys → create a new **ECC (P-256)** key and make it the current key.
   The MCP server refuses old-style tokens, so this is required.
2. **Your account.** Authentication → Users → Add user → your email, auto-confirm. Copy the user's **UID**.
3. **Lock sign-ups.** Authentication → Sign In / Providers → turn **off** "Allow new users to sign up".
4. **OAuth server.** Authentication → OAuth Server → enable it, turn on **dynamic client registration**,
   set Authorization Path to `/oauth/consent`.
5. Do step 3 below, then come back: Authentication → URL Configuration → **Site URL** = your consent page
   address (e.g. `https://textbridge-abc123.netlify.app`), and add `https://textbridge-abc123.netlify.app/**`
   to Redirect URLs.

## 3. Put the consent page online

This is the "Allow Claude to read your texts?" page you see once when connecting Claude.

1. Project Settings → API Keys → copy the **publishable** key (starts `sb_publishable_`).
2. Paste it into `consent/config.js`.
3. Go to <https://app.netlify.com/drop> and drag the whole `consent` folder onto it. (Cloudflare Pages works too.)
4. Note the address it gives you, and finish step 2.5.

## 4. Database and functions

From the repo folder:

```bash
supabase link --project-ref dzqcvomjtwpwhkcxvbyl
supabase db push                       # creates the tables
./scripts/gen-secrets.sh               # prints a command + your phone's device token
# run the "supabase secrets set ..." command it printed, with your UID from step 2.2
supabase functions deploy ingest mcp
```

**Save the AES key and pepper** from that script in your password manager. If they're lost, every stored text
is unreadable. That's on purpose.

## 5. The phone app

1. **(Recommended, once) Make a stable signing key**, so future updates install over the old app instead of
   needing an uninstall:
   ```bash
   keytool -genkeypair -keystore debug.keystore -storepass android -alias androiddebugkey \
     -keypass android -keyalg RSA -validity 10000 -dname "CN=Android Debug"
   base64 -i debug.keystore | pbcopy   # macOS; on Linux: base64 -w0 debug.keystore
   ```
   GitHub → this repo → Settings → Secrets and variables → Actions → New secret
   `ANDROID_DEBUG_KEYSTORE_B64`, paste. Then re-run the latest CI run.
2. GitHub → Actions → latest green run → download **text-bridge-apk**, unzip, send `app-debug.apk` to the phone.
3. Open it on the phone. Android will warn about installing from unknown sources and Play Protect may say
   "unrecognized app". That's expected for a sideloaded app: install anyway.
4. In the app:
   - Server: `https://dzqcvomjtwpwhkcxvbyl.supabase.co/functions/v1/ingest`
   - Device token: the long hex string from `gen-secrets.sh`. Save.
   - Allow reading texts.
   - Add the people you want synced. Adding someone also uploads your existing texts with them.
5. Phone Settings → Apps → Text bridge → Battery → **Unrestricted**. Otherwise Android may delay syncs for hours.

## 6. Connect Claude

Claude → Settings → Connectors → Add custom connector → URL
`https://dzqcvomjtwpwhkcxvbyl.supabase.co/functions/v1/mcp`. It opens your consent page: enter your email, tap the
link in the email, then Allow. Then ask Claude something like "check bridge_status" or "what did Mom text me today?"

## Stopping sync for someone

Tap **Stop** next to them in the app. That deletes them and **every stored text with them** from the server in one
step. Texts on your phone aren't touched.

## Good to know

- **What's protected:** message text, phone numbers and names are encrypted before they're stored. The database
  only sees scrambled data, plus timestamps and whether each text was sent or received.
- **What isn't:** the keys live in Supabase function secrets, so anyone who gets into your Supabase account could
  read everything. Turn on 2-factor login for Supabase and GitHub.
- **Texts from other people can contain anything,** including text written to trick an AI. The connector can
  only read, which limits the damage, but don't let Claude act on instructions that show up inside a text.
- **Timing:** incoming texts sync within seconds. Texts you send show up within 30 minutes, or right away the
  next time someone texts you.
- **Not built yet:** sending texts (v2), pictures/group texts, and a job to re-encrypt old rows after rotating keys
  (the `key_version` columns are there so that's possible later).
