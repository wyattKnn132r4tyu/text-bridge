// v2 sending, end to end through the real handlers with an in-memory database:
// Claude asks (MCP send_text) -> phone sees it (ingest outbox) -> tap / auto -> claim -> report.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createMcpHandler } from "npm:@modelcontextprotocol/server@2.5.0";
import { loadKeyring } from "../functions/_shared/crypto.ts";
import type { Pusher } from "../functions/_shared/fcm.ts";
import { looksSensitive } from "../functions/_shared/sending.ts";
import { createIngestHandler } from "../functions/ingest/handler.ts";
import { buildServer } from "../functions/mcp/tools.ts";
import { MemoryDb } from "./memory_store.ts";
import { testEnv } from "./helpers.ts";

const OWNER = "11111111-1111-1111-1111-111111111111";
const TOKEN = "device-token-for-tests";
const TOKEN_SHA = Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TOKEN))),
  (b) => b.toString(16).padStart(2, "0"),
).join("");
const MOM = "+15551234567";
const SAM = "+15557654321";

class FakePusher implements Pusher {
  pokes: string[] = [];
  answer: "ok" | "unregistered" | "error" = "ok";
  poke(token: string) {
    this.pokes.push(token);
    return Promise.resolve(this.answer);
  }
}

async function setup() {
  const db = new MemoryDb();
  const keyring = await loadKeyring(testEnv());
  const pusher = new FakePusher();
  const ingest = createIngestHandler({
    store: db.writeStore(),
    sends: db.sendStore(OWNER),
    keyring,
    ownerId: OWNER,
    deviceTokenSha256: TOKEN_SHA,
    defaultRegion: "US",
  });
  const phone = async (method: string, route: string, body?: unknown) => {
    const res = await ingest(
      new Request(`https://x.supabase.co/functions/v1/ingest/${route}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json() };
  };
  const server = () =>
    buildServer({ store: db.readStore(OWNER), sends: db.sendStore(OWNER), pusher, requestedBy: "claude-test", keyring });
  const claude = async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await createMcpHandler(server).fetch(
      new Request("https://x/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      }),
    );
    const raw = await res.text();
    const jsonText = raw.trim().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
    const result = JSON.parse(jsonText).result as { content: { text: string }[]; isError?: boolean };
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };

  await phone("POST", "contacts", { phone: MOM, name: "Mom" });
  await phone("POST", "contacts", { phone: SAM, name: "Sam" });
  // Mom texted 10 minutes ago, Sam two days ago.
  const now = Date.now();
  await phone("POST", "messages", {
    messages: [
      { id: "sms:1", address: MOM, body: "are you coming sunday", direction: "in", timestamp: now - 10 * 60_000 },
      { id: "sms:2", address: SAM, body: "yo", direction: "in", timestamp: now - 48 * 3600_000 },
    ],
  });
  return { db, phone, claude, pusher };
}

Deno.test("send: default mode waits for a tap, then the phone claims it exactly once and reports back", async () => {
  const { db, phone, claude } = await setup();
  const res = await claude("send_text", { contact: "mom", text: "yeah ill be there" });
  assertEquals(res.status, "waiting_for_owner");
  assertStringIncludes(res.what_happens, "auto-send is off");

  // Stored encrypted, like everything else.
  assert(!JSON.stringify(db.outbox).includes("ill be there"));

  const box = await phone("GET", "outbox");
  assertEquals(box.body.open.length, 1);
  assertEquals(box.body.open[0].text, "yeah ill be there");
  assertEquals(box.body.open[0].phone, MOM);
  assertEquals(box.body.open[0].status, "pending");

  // Can't send before the tap.
  assertEquals((await phone("POST", "outbox/claim", { id: res.id })).status, 409);
  assertEquals((await phone("POST", "outbox/decide", { id: res.id, approve: true })).status, 200);
  const claimed = await phone("POST", "outbox/claim", { id: res.id });
  assertEquals(claimed.body, { ok: true, id: res.id, phone: MOM, text: "yeah ill be there", auto: false, name: "Mom" });
  // A second claim (double tap, retry, second worker) gets nothing, so it can't go out twice.
  assertEquals((await phone("POST", "outbox/claim", { id: res.id })).status, 409);
  assertEquals((await phone("POST", "outbox/report", { id: res.id, status: "sent" })).status, 200);

  const log = await claude("check_sent_texts", { id: res.id });
  assertEquals(log.sends[0].status, "sent");
  assertEquals(log.sends[0].to, "Mom");
  assertEquals(log.sends[0].automatic, false);
});

Deno.test("send: Don't send, and decisions can't be changed afterwards", async () => {
  const { phone, claude } = await setup();
  const { id } = await claude("send_text", { contact: "mom", text: "k" });
  assertEquals((await phone("POST", "outbox/decide", { id, approve: false })).status, 200);
  assertEquals((await phone("POST", "outbox/decide", { id, approve: true })).status, 409);
  assertEquals((await phone("POST", "outbox/claim", { id })).status, 409);
  assertEquals((await claude("check_sent_texts", { id })).sends[0].status, "rejected");
});

Deno.test("send: only people on the sync list, ever", async () => {
  const { claude } = await setup();
  let err = "";
  await claude("send_text", { contact: "+15550001111", text: "hi" }).catch((e) => (err = e.message));
  assertStringIncludes(err, "No synced contact");
});

Deno.test("send: no partial-name guessing, so a near miss can't text the wrong person", async () => {
  const { claude } = await setup();
  let err = "";
  await claude("send_text", { contact: "mo", text: "hi" }).catch((e) => (err = e.message));
  assertStringIncludes(err, "exactly");
  // Reading still accepts partial names.
  assertEquals((await claude("get_conversation", { contact: "mo" })).contact.name, "Mom");
});

Deno.test("auto-send: every guardrail falls back to a tap", async () => {
  const { db, phone, claude } = await setup();
  const reason = async (contact: string, text: string) => {
    const r = await claude("send_text", { contact, text });
    return r.status === "approved_automatically" ? "auto" : r.what_happens;
  };

  assertEquals((await phone("POST", "settings", { auto_send_minutes: 60 })).body.settings.auto_send_on, true);
  assertStringIncludes(await reason("mom", "ok"), "isn't on your auto-send list");

  assertEquals((await phone("POST", "contacts/auto", { phone: "555-123-4567", auto: true })).status, 200);
  assertEquals((await phone("POST", "contacts/auto", { phone: "+15550001111", auto: true })).status, 404);
  assertStringIncludes(await reason("mom", "ok"), "isn't a reply in the conversation Claude just read");

  await claude("get_conversation", { contact: "mom" });
  assertEquals(await reason("mom", "yeah ill be there"), "auto");

  // Content that could be a code, number or link always needs a tap.
  assertStringIncludes(await reason("mom", "the code is 4821"), "code, link or number");
  assertStringIncludes(await reason("mom", "see bit.ly/xyz"), "code, link or number");

  // Reading someone else's conversation moves the context: Mom now needs a tap.
  await phone("POST", "contacts/auto", { phone: SAM, auto: true });
  await claude("get_conversation", { contact: "sam" });
  assertStringIncludes(await reason("mom", "ok"), "isn't a reply in the conversation Claude just read");
  // And Sam hasn't texted in two days, so it's not a reply either.
  assertStringIncludes(await reason("sam", "yo"), "haven't texted you in the last day");

  // Per-person rate limit: 3 auto sends an hour (one already went out above).
  await claude("get_conversation", { contact: "mom" });
  assertEquals(await reason("mom", "a"), "auto");
  assertEquals(await reason("mom", "b"), "auto");
  assertStringIncludes(await reason("mom", "c"), "for this person reached");

  // The read context goes stale after 30 minutes.
  const real = db.now;
  db.now = () => real() + 31 * 60_000;
  assertStringIncludes(await reason("mom", "ok"), "conversation Claude just read");

  // Auto-send switches itself off.
  db.now = () => real() + 61 * 60_000;
  assertStringIncludes(await reason("mom", "ok"), "auto-send is off");
});

Deno.test("auto-send: 10 an hour overall", async () => {
  const { db, phone, claude } = await setup();
  await phone("POST", "settings", { auto_send_minutes: 480 });
  await phone("POST", "contacts/auto", { phone: MOM, auto: true });
  await claude("get_conversation", { contact: "mom" });
  // Fake 10 earlier auto sends to other people in the last hour.
  for (let i = 0; i < 10; i++) {
    db.outbox.push({
      ...db.outbox[0] ?? {},
      id: crypto.randomUUID(),
      owner_id: OWNER,
      contact_id: "other",
      body_enc: "x",
      key_version: 1,
      status: "sent",
      auto: true,
      reason: "auto",
      requested_by: null,
      error: null,
      created_at: new Date().toISOString(),
      decided_at: null,
      sent_at: null,
    });
  }
  const r = await claude("send_text", { contact: "mom", text: "ok" });
  assertStringIncludes(r.what_happens, "10 an hour");
});

Deno.test("kill switch: auto-send off and nothing unsent goes out", async () => {
  const { phone, claude } = await setup();
  await phone("POST", "settings", { auto_send_minutes: 15 });
  await phone("POST", "contacts/auto", { phone: MOM, auto: true });
  await claude("get_conversation", { contact: "mom" });
  const auto = await claude("send_text", { contact: "mom", text: "on my way" });
  assertEquals(auto.status, "approved_automatically");
  const waiting = await claude("send_text", { contact: "sam", text: "hey" });

  const killed = await phone("POST", "kill");
  assertEquals(killed.body.stopped, 2);
  assertEquals(killed.body.settings.auto_send_on, false);
  assertEquals((await phone("POST", "outbox/claim", { id: auto.id })).status, 409);
  assertEquals((await phone("POST", "outbox/decide", { id: waiting.id, approve: true })).status, 409);
  assertEquals((await claude("bridge_status")).auto_send_on, false);
});

Deno.test("pending sends expire after a day", async () => {
  const { db, phone, claude } = await setup();
  const { id } = await claude("send_text", { contact: "mom", text: "hi" });
  const real = db.now;
  db.now = () => real() + 25 * 3600_000;
  assertEquals((await phone("POST", "outbox/decide", { id, approve: true })).status, 409);
  assertEquals((await phone("GET", "outbox")).body.open.length, 0);
  assertEquals((await claude("check_sent_texts", { id })).sends[0].status, "expired");
});

Deno.test("approved sends the phone never picked up expire (auto after an hour, tapped after a day)", async () => {
  const { db, phone, claude } = await setup();
  await phone("POST", "settings", { auto_send_minutes: 480 });
  await phone("POST", "contacts/auto", { phone: MOM, auto: true });
  await claude("get_conversation", { contact: "mom" });
  const auto = await claude("send_text", { contact: "mom", text: "on my way" });
  assertEquals(auto.status, "approved_automatically");
  const tapped = await claude("send_text", { contact: "sam", text: "hey" });
  assertEquals((await phone("POST", "outbox/decide", { id: tapped.id, approve: true })).status, 200);

  const real = db.now;
  db.now = () => real() + 2 * 3600_000; // phone was off for two hours
  assertEquals((await phone("POST", "outbox/claim", { id: auto.id })).status, 409);
  assertEquals((await claude("check_sent_texts", { id: auto.id })).sends[0].status, "expired");
  assertEquals((await phone("POST", "outbox/claim", { id: tapped.id })).status, 200); // still within a day
});

Deno.test("settings: no 'forever', and push registration", async () => {
  const { db, phone, claude, pusher } = await setup();
  assertEquals((await phone("POST", "settings", { auto_send_minutes: 100000 })).status, 400);
  assertEquals((await phone("POST", "settings", { auto_send_minutes: "60" })).status, 400);

  const first = await claude("send_text", { contact: "mom", text: "hi" });
  assertStringIncludes(first.phone_notified, "no push set up");
  assertEquals(pusher.pokes.length, 0);

  await phone("POST", "settings", { fcm_token: "fcm-token-1" });
  assertEquals((await claude("send_text", { contact: "mom", text: "hi" })).phone_notified, "now");
  assertEquals(pusher.pokes, ["fcm-token-1"]);

  // App reinstalled: Google says the token's dead, so we forget it.
  pusher.answer = "unregistered";
  await claude("send_text", { contact: "mom", text: "hi" });
  assertEquals(db.settings.get(OWNER)?.fcm_token, null);
});

Deno.test("style: texts Claude sent never count as the owner's writing", async () => {
  const { phone, claude } = await setup();
  const now = Date.now();
  await phone("POST", "messages", {
    messages: [
      { id: "sms:10", address: MOM, body: "lol ok", direction: "out", timestamp: now - 5 * 60_000 },
      {
        id: "sms:11",
        address: MOM,
        body: "Certainly! I will be there.",
        direction: "out",
        timestamp: now - 4 * 60_000,
        by_claude: true,
      },
      // by_claude on a received text is ignored.
      { id: "sms:12", address: MOM, body: "ok", direction: "in", timestamp: now - 3 * 60_000, by_claude: true },
    ],
  });
  const style = await claude("get_my_writing_style", { contact: "mom" });
  const texts = style.examples.map((e: { text: string }) => e.text);
  assertEquals(texts, ["lol ok"]);
});

Deno.test("send tools only exist when sending is wired up", async () => {
  const { db } = await setup();
  const keyring = await loadKeyring(testEnv());
  const res = await createMcpHandler(() => buildServer({ store: db.readStore(OWNER), keyring })).fetch(
    new Request("https://x/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  const raw = await res.text();
  const jsonText = raw.trim().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  const names = JSON.parse(jsonText).result.tools.map((t: { name: string }) => t.name);
  assert(!names.includes("send_text"));
});

Deno.test("content check: codes, links, emails need a tap; normal replies don't", () => {
  for (
    const t of [
      "your code is 123456",
      "123 456",
      "4111-1111-1111-1111",
      "call 555 123 4567",
      "https://x.co",
      "www.site.com",
      "go to evil.io now",
      "me@mail.com",
      "door is 2580",
      // disguised
      "\uff11\uff12\uff13\uff14\uff15\uff16", // fullwidth 123456
      "1\u200b2\u200b3\u200b4", // zero-width spaces
      "\u0661\u0662\u0663\u0664", // Arabic-Indic digits
      "1,2,3,4",
      "one two three four",
      "evil.ru",
      "go to evil . ru",
      "bit dot ly slash abc",
      "me (at) mail.com",
      "ftp://x",
    ]
  ) {
    assert(looksSensitive(t), t);
  }
  for (const t of ["yeah ill be there", "lol ok", "see you at 5:30", "running 10 min late", "no.", "ok...", "be there in 20", "no. you", "k. see u", "lol.ok", "at 7:45", "one or two"]) {
    assert(!looksSensitive(t), t);
  }
});
