// End to end through the real handlers, with an in-memory database:
// phone uploads -> ingest -> stored encrypted -> MCP tools decrypt and read.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createMcpHandler } from "npm:@modelcontextprotocol/server@2.5.0";
import { loadKeyring } from "../functions/_shared/crypto.ts";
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

async function setup() {
  const db = new MemoryDb();
  const keyring = await loadKeyring(testEnv());
  const ingest = createIngestHandler({
    store: db.writeStore(),
    sends: db.sendStore(OWNER),
    keyring,
    ownerId: OWNER,
    deviceTokenSha256: TOKEN_SHA,
    defaultRegion: "US",
  });
  const call = (method: string, route: string, body: unknown, token = TOKEN) =>
    ingest(
      new Request(`https://x.supabase.co/functions/v1/ingest/${route}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: method === "GET" ? undefined : JSON.stringify(body),
      }),
    );
  return { db, keyring, call };
}

const t0 = Date.parse("2026-12-10T18:00:00Z");
const msg = (id: number, address: string, body: string, direction = "in", offsetMin = id) => ({
  id: `sms:${id}`,
  address,
  body,
  direction,
  timestamp: t0 + offsetMin * 60_000,
});

Deno.test("ingest: rejects a wrong or missing device token", async () => {
  const { call } = await setup();
  assertEquals((await call("POST", "ping", {}, "nope")).status, 401);
  assertEquals((await call("POST", "ping", {}, "")).status, 401);
  assertEquals((await call("POST", "ping", {})).status, 200);
});

Deno.test("ingest: only allow-listed people are stored, in any number format, nothing in plaintext", async () => {
  const { db, call } = await setup();
  assertEquals((await call("POST", "contacts", { phone: "(555) 123-4567", name: "Mom" })).status, 200);

  const res = await call("POST", "messages", {
    app_version: "1.0",
    pending: 0,
    messages: [
      msg(1, "+15551234567", "dinner sunday?"),
      msg(2, "5551234567", "bring the dog", "out"),
      msg(3, "+15559999999", "random person, should be dropped"),
      msg(4, "72975", "your code is 123456"),
      { id: "sms:5", address: "+15551234567" }, // malformed
    ],
  });
  assertEquals(await res.json(), { ok: true, stored: 2, duplicates: 0, ignored: 2, rejected: 1 });
  assertEquals(db.messages.length, 2);

  const dump = JSON.stringify({ c: db.contacts, m: db.messages });
  for (const secret of ["dinner", "dog", "5551234567", "Mom", "random", "123456"]) {
    assert(!dump.includes(secret), `"${secret}" leaked into the database`);
  }
});

Deno.test("ingest: re-uploading the same texts doesn't duplicate them", async () => {
  const { db, call } = await setup();
  await call("POST", "contacts", { phone: "+15551234567" });
  await call("POST", "messages", { messages: [msg(1, "+15551234567", "a"), msg(2, "+15551234567", "b")] });
  const again = await (await call("POST", "messages", { messages: [msg(1, "+15551234567", "a"), msg(3, "+15551234567", "c")] }))
    .json();
  assertEquals(again.stored, 1);
  assertEquals(again.duplicates, 1);
  assertEquals(db.messages.length, 3);
});

Deno.test("ingest: turning sync off deletes the person AND all their texts", async () => {
  const { db, call } = await setup();
  await call("POST", "contacts", { phone: "+15551234567", name: "Mom" });
  await call("POST", "contacts", { phone: "+15557654321", name: "Sam" });
  await call("POST", "messages", {
    messages: [msg(1, "+15551234567", "a"), msg(2, "+15551234567", "b"), msg(3, "+15557654321", "c")],
  });
  const res = await (await call("DELETE", "contacts", { phone: "555-123-4567" })).json();
  assertEquals(res.deleted, 1);
  assertEquals(db.contacts.length, 1);
  assertEquals(db.messages.length, 1);
  // And new texts from them are dropped again.
  const after = await (await call("POST", "messages", { messages: [msg(9, "+15551234567", "hi")] })).json();
  assertEquals(after.ignored, 1);
});

Deno.test("ingest: input limits", async () => {
  const { call } = await setup();
  assertEquals((await call("POST", "contacts", { phone: "+1" })).status, 400);
  assertEquals((await call("POST", "contacts", { phone: "" })).status, 400);
  assertEquals((await call("POST", "messages", { messages: "nope" })).status, 400);
  const many = Array.from({ length: 501 }, (_, i) => msg(i, "+15551234567", "x"));
  assertEquals((await call("POST", "messages", { messages: many })).status, 413);
  assertEquals((await call("GET", "messages", {})).status, 404);
});

// ---- MCP side ----

async function mcpCall(server: () => ReturnType<typeof buildServer>, tool: string, args: Record<string, unknown> = {}) {
  const handler = createMcpHandler(server);
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  const res = await handler.fetch(
    new Request("https://x/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }),
  );
  const raw = await res.text();
  // Response may be plain JSON or a single SSE event.
  const jsonText = raw.trim().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  const body = JSON.parse(jsonText);
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result as { content: { text: string }[]; isError?: boolean };
}

Deno.test("mcp: read tools decrypt what ingest stored", async () => {
  const { db, keyring, call } = await setup();
  await call("POST", "contacts", { phone: "+15551234567", name: "Mom" });
  await call("POST", "contacts", { phone: "+15557654321", name: "Sam Rivera" });
  await call("POST", "messages", {
    messages: [
      msg(1, "+15551234567", "dinner sunday?"),
      msg(2, "+15551234567", "yes, bringing pie", "out"),
      msg(3, "+15557654321", "did you see the game"),
    ],
  });
  const server = () => buildServer({ store: db.readStore(OWNER), keyring });

  const contacts = JSON.parse((await mcpCall(server, "list_contacts")).content[0].text).contacts;
  assertEquals(contacts.length, 2);
  assertEquals(contacts.find((c: { name: string }) => c.name === "Mom").phone, "+15551234567");

  const convo = JSON.parse((await mcpCall(server, "get_conversation", { contact: "mom" })).content[0].text);
  assertEquals(convo.messages.map((m: { text: string }) => m.text), ["dinner sunday?", "yes, bringing pie"]);
  assertEquals(convo.messages[1].direction, "sent");

  const byNumber = JSON.parse((await mcpCall(server, "get_conversation", { contact: "(555) 765-4321" })).content[0].text);
  assertEquals(byNumber.contact.name, "Sam Rivera");

  const byPartial = JSON.parse((await mcpCall(server, "get_conversation", { contact: "sam" })).content[0].text);
  assertEquals(byPartial.messages.length, 1);

  const found = JSON.parse((await mcpCall(server, "search_messages", { query: "PIE", days: 3650 })).content[0].text);
  assertEquals(found.matches.length, 1);
  assertEquals(found.matches[0].contact, "Mom");

  const status = JSON.parse((await mcpCall(server, "bridge_status")).content[0].text);
  assert(status.healthy);

  const missing = await mcpCall(server, "get_conversation", { contact: "nobody" });
  assert(missing.isError);
  assertStringIncludes(missing.content[0].text, "No synced contact");
});

Deno.test("mcp: another account sees nothing (RLS simulation)", async () => {
  const { db, keyring, call } = await setup();
  await call("POST", "contacts", { phone: "+15551234567", name: "Mom" });
  await call("POST", "messages", { messages: [msg(1, "+15551234567", "secret")] });
  const server = () => buildServer({ store: db.readStore("22222222-2222-2222-2222-222222222222"), keyring });
  const contacts = JSON.parse((await mcpCall(server, "list_contacts")).content[0].text).contacts;
  assertEquals(contacts, []);
});

Deno.test("mcp: no tool can write", async () => {
  const { db, keyring } = await setup();
  const handler = createMcpHandler(() => buildServer({ store: db.readStore(OWNER), keyring }));
  const res = await handler.fetch(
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
  const tools = JSON.parse(jsonText).result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
  assertEquals(tools.map((t) => t.name).sort(), [
    "bridge_status",
    "conversation_stats",
    "get_conversation",
    "get_my_writing_style",
    "list_contacts",
    "recent_messages",
    "search_messages",
  ]);
  assert(tools.every((t) => t.annotations?.readOnlyHint === true));
});

Deno.test("mcp: stats and writing style use only the right messages", async () => {
  const { db, keyring, call } = await setup();
  await call("POST", "contacts", { phone: "+15551234567", name: "Mom" });
  await call("POST", "contacts", { phone: "+15557654321", name: "Sam" });
  const now = Date.now();
  const m = (id: number, addr: string, body: string, dir: string, minsAgo: number) => ({
    id: `sms:${id}`,
    address: addr,
    body,
    direction: dir,
    timestamp: now - minsAgo * 60_000,
  });
  await call("POST", "messages", {
    messages: [
      m(1, "+15551234567", "are you coming sunday?", "in", 60),
      m(2, "+15551234567", "yes I will be there at 6.", "out", 55),
      m(3, "+15557654321", "yo", "in", 30),
      m(4, "+15557654321", "lol omw 🔥", "out", 29),
      m(5, "+15557654321", "bet", "out", 28),
    ],
  });
  const server = () => buildServer({ store: db.readStore(OWNER), keyring });

  const everyone = JSON.parse((await mcpCall(server, "conversation_stats")).content[0].text);
  assertEquals(everyone.total_texts, 5);
  assertEquals(everyone.people.map((p: { contact: string }) => p.contact), ["Sam", "Mom"]);
  assertEquals(everyone.people[1].your_typical_reply, "5 min");

  const style = JSON.parse((await mcpCall(server, "get_my_writing_style", { contact: "sam" })).content[0].text);
  // Only Wyatt's own sent texts to Sam, never what Sam wrote.
  assertEquals(style.examples.map((e: { text: string }) => e.text).sort(), ["bet", "lol omw 🔥"]);
  assertEquals(style.profile.texts_analyzed, 2);
  // Thin history with Sam -> overall profile included too.
  assertEquals(style.overall_profile.texts_analyzed, 3);
});

Deno.test("mcp: one unreadable text doesn't break the whole conversation", async () => {
  const { db, keyring, call } = await setup();
  await call("POST", "contacts", { phone: "+15551234567", name: "Mom" });
  await call("POST", "messages", { messages: [msg(1, "+15551234567", "hi"), msg(2, "+15551234567", "you there?")] });
  db.messages[0].body_enc = db.messages[1].body_enc; // wrong row's ciphertext: AAD check fails
  const server = () => buildServer({ store: db.readStore(OWNER), keyring });
  const convo = JSON.parse((await mcpCall(server, "get_conversation", { contact: "mom" })).content[0].text);
  assertEquals(convo.messages.map((m: { text: string }) => m.text), ["[this text couldn't be decrypted]", "you there?"]);
});
