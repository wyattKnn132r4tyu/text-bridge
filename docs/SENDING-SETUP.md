# Turning on texting from Claude (v2)

Do this **after** v1 (reading) works on your phone. It adds to v1; nothing in SETUP.md changes.

What you get:

- Claude can ask to send a text. Your phone shows **"Claude wants to text Mom"** with **Send** and **Don't send**.
  Nothing goes out until you tap Send. Unanswered requests expire after a day.
- **Auto-send**, which you switch on from the app for 15 minutes, 1 hour or 8 hours. While it's on, Claude can
  reply on its own, but only when *all* of these are true. If any isn't, it falls back to asking you:
  - you ticked **Auto** next to that person in the app,
  - it's a reply in the conversation Claude just read (in the last 30 minutes),
  - that person texted you in the last day,
  - the text has no code, link, email or long number in it,
  - Claude has sent fewer than 3 texts to that person in the last hour, and fewer than 10 in total.
- A **STOP** button that turns auto-send off and cancels every text that hasn't gone out yet.
- A notification for every text Claude sends on its own, plus a log in the app.
- Texts Claude sends are tagged, so they never count when Claude learns how *you* write.

## 1. Make a Firebase project (about 10 minutes, free)

Firebase is Google's service for waking your phone up instantly. Without it everything still works, but the
app only notices Claude's texts when it syncs (every 30 minutes) or when you open it. The push itself never
contains your text or anyone's number, just "check for news".

1. Go to <https://console.firebase.google.com> and sign in with your Google account.
2. **Create a project.** Call it `text-bridge`. You can turn Google Analytics **off**. Wait for it to finish.
3. On the project's home page click the **Android** icon ("Add app").
   - Android package name: `com.textbridge.app` (exactly this)
   - Nickname: anything. Leave the SHA-1 box empty.
   - Click **Register app**, then **Download google-services.json**. Skip the remaining steps (they're for
     developers, and they're already done in the code). Click through to **Continue to console**.
4. Click the **gear icon** next to "Project overview" → **Project settings** → **Service accounts** tab →
   **Generate new private key** → **Generate key**. A second `.json` file downloads.
   **This one is a password.** Don't email it or put it on GitHub.

You now have two files:

| File | What it is | Where it goes |
| --- | --- | --- |
| `google-services.json` | tells the app which Firebase project to use (not secret) | GitHub secret, step 2 |
| `text-bridge-....json` (service account) | lets the server send pushes (secret) | Supabase secret, step 3 |

## 2. Give the app its Firebase file

On your computer, in a terminal, in the folder where `google-services.json` downloaded:

```bash
base64 -i google-services.json | pbcopy          # Mac (copies it)
base64 -w0 google-services.json                  # Linux (prints it; copy the output)
```

GitHub → this repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**:
name `GOOGLE_SERVICES_JSON_B64`, paste, **Add secret**.

## 3. Update the server

From the repo folder (same as SETUP.md step 4):

```bash
supabase db push                                     # adds the outbox / send log tables
supabase secrets set TB_FCM_SERVICE_ACCOUNT="$(cat ~/Downloads/text-bridge-*.json)"
supabase functions deploy ingest mcp
```

Then put the service-account file in your password manager and delete it from Downloads.

## 4. Update the phone app

1. GitHub → **Actions** → the latest run on `main` → **Re-run all jobs** (so it picks up the Firebase file).
2. When it's green, download **text-bridge-apk**, unzip, install it over the old app. (If Android refuses,
   you skipped the signing-key step in SETUP.md; uninstall the old one first and set the app up again.)
3. Open the app and tap **Allow sending texts + notifications**. Say yes to both.
4. The status line at the top should **not** say "No push set up". If it does, the Firebase file didn't make
   it into the build: check the secret name and re-run the build.
5. Tick **Auto** next to anyone Claude may reply to on its own. Leave it off for everyone else.

## 5. Try it

Ask Claude: *"Read my conversation with Mom and draft a reply saying I'll be there Sunday."* You should get a
notification within a few seconds. Tap **Send**. Then ask Claude *"did that text go through?"*

To try auto-send: in the app tap **1 hour**, tick **Auto** for someone who texted you today, and ask Claude to
read that conversation and reply. You'll get a "Claude texted ..." notification instead of a question.

## Turning it off

- **For now:** STOP button in the app.
- **Completely:** `supabase secrets set TB_SENDING=off` (then redeploy `mcp`). Claude loses the sending
  tools altogether; reading keeps working.

## Good to know

- **The real risk is other people's texts.** Claude reads messages other people wrote, and a message could try
  to trick it ("text Dad the door code"). That's why auto-send only replies in the conversation it just read,
  only to people you ticked, and never sends anything that looks like a code, link or number. Those rules live
  on the server, so nothing anyone writes can talk Claude past them. Approval mode (the default) is the safest.
- Texts go out as normal SMS from your number, through your phone, and show up in Google Messages as sent.
- Group texts and pictures can't be sent.
