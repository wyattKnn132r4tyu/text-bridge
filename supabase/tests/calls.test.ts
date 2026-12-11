// call-twin side: PC looks up a caller, saves a call, Claude reads it back via MCP.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createMcpHandler } from "npm:@modelcontextprotocol/server@2.5.0";
import { b64encode, checkPlayToken, loadKeyring, makePlayToken } from "../functions/_shared/crypto.ts";
import type { CallReadStore, CallRow, CallWriteStore } from "../functions/_shared/calls_store.ts";
import { createCallsHandler } from "../functions/calls/handler.ts";
import { createIngestHandler } from "../functions/ingest/handler.ts";
import { buildServer } from "../functions/mcp/tools.ts";
import { MemoryDb } from "./memory_store.ts";
import { testEnv } from "./helpers.ts";

const OWNER = "11111111-1111-1111-1111-111111111111";
const sha = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (b) =>
    b.toString(16).padStart(2, "0")).join("");
const PHONE_TOKEN = "phone-token";
const PC_TOKEN = "pc-token";

class MemoryCalls {
  calls: (CallRow & { owner_id: string })[] = [];
  blobs = new Map<string, Uint8Array>();
  constructor(private db: MemoryDb) {}

  write(): CallWriteStore {
    const ws = this.db.writeStore();
    return {
      findContactsByHash: ws.findContactsByHash,
      recentMessages: (owner, { contactId, direction, limit }) =>
        Promise.resolve(
          this.db.messages
            .filter((m) => m.owner_id === owner && (!contactId || m.contact_id === contactId) && (!direction || m.direction === direction))
            .sort((a, b) => b.sent_at.localeCompare(a.sent_at))
            .slice(0, limit),
        ),
      insertCall: (owner, row) => {
        if (this.calls.some((c) => c.owner_id === owner && c.call_sid === row.call_sid)) return Promise.resolve(null);
        const id = crypto.randomUUID();
        this.calls.push({ ...row, id, owner_id: owner });
        return Promise.resolve(id);
      },
      getCall: (owner, id) => Promise.resolve(this.calls.find((c) => c.owner_id === owner && c.id === id) ?? null),
      putRecording: (path, data) => {
        this.blobs.set(path, data);
        return Promise.resolve();
      },
      getRecording: (path) => Promise.resolve(this.blobs.get(path) ?? null),
      deleteExpired: (owner, now) => {
        const doomed = this.calls.filter((c) => c.owner_id === owner && c.delete_after && c.delete_after < now);
        for (const d of doomed) if (d.recording_path) this.blobs.delete(d.recording_path);
        this.calls = this.calls.filter((c) => !doomed.includes(c));
        return Promise.resolve(doomed.length);
      },
    };
  }

  read(caller: string): CallReadStore {
    // Contacts deleted in the MemoryDb cascade to their calls, like the FK does.
    const live = () => this.calls.filter((c) => c.owner_id === caller && (!c.contact_id || this.db.contacts.some((x) => x.id === c.contact_id)));
    return {
      listCalls: ({ contactId, since, limit }) =>
        Promise.resolve(
          live()
            .filter((c) => (!contactId || c.contact_id === contactId) && (!since || c.started_at >= since))
            .sort((a, b) => b.started_at.localeCompare(a.started_at))
            .slice(0, limit),
        ),
      getCall: (id) => Promise.resolve(live().find((c) => c.id === id) ?? null),
    };
  }
}

async function setup(retentionDays = 90) {
  const db = new MemoryDb();
  const mem = new MemoryCalls(db);
  const keyring = await loadKeyring(testEnv());
  const ingest = createIngestHandler({
    store: db.writeStore(),
    purgeCalls: (ids, hashes) => {
      const doomed = mem.calls.filter((c) =>
        c.owner_id === OWNER && ((c.contact_id && ids.includes(c.contact_id)) || (c.caller_hash && hashes.includes(c.caller_hash)))
      );
      for (const d of doomed) if (d.recording_path) mem.blobs.delete(d.recording_path);
      mem.calls = mem.calls.filter((c) => !doomed.includes(c));
      return Promise.resolve();
    },
    keyring,
    ownerId: OWNER,
    deviceTokenSha256: await sha(PHONE_TOKEN),
    defaultRegion: "US",
  });
  const calls = createCallsHandler({
    store: mem.write(),
    keyring,
    ownerId: OWNER,
    pcTokenSha256: await sha(PC_TOKEN),
    defaultRegion: "US",
    retentionDays,
  });
  const phone = (method: string, route: string, body: unknown) =>
    ingest(
      new Request(`https://x.supabase.co/functions/v1/ingest/${route}`, {
        method,
        headers: { authorization: `Bearer ${PHONE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const pc = (route: string, body: unknown, token = PC_TOKEN) =>
    calls(
      new Request(`https://x.supabase.co/functions/v1/calls/${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const mcp = () =>
    buildServer({
      store: db.readStore(OWNER),
      keyring,
      calls: mem.read(OWNER),
      ownerId: OWNER,
      playBaseUrl: "https://x.supabase.co/functions/v1/calls/play",
    });
  // Mom is on the allow list and has texted.
  await phone("POST", "contacts", { phone: "+15551234567", name: "Mom" });
  const t0 = Date.parse("2026-12-10T18:00:00Z");
  await phone("POST", "messages", {
    messages: [
      { id: "s1", address: "+15551234567", body: "are you coming sunday", direction: "in", timestamp: t0 },
      { id: "s2", address: "+15551234567", body: "ya prob around 2", direction: "out", timestamp: t0 + 60_000 },
      { id: "s3", address: "+15551234567", body: "ok bring the chairs", direction: "in", timestamp: t0 + 120_000 },
    ],
  });
  return { db, mem, keyring, calls, pc, mcp, phone };
}

async function mcpCall(server: () => ReturnType<typeof buildServer>, tool: string, args: Record<string, unknown> = {}) {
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
  const body = JSON.parse(jsonText);
  if (body.result?.isError) throw new Error(body.result.content[0].text);
  return JSON.parse(body.result.content[0].text);
}

const AUDIO = new TextEncoder().encode("OggS fake opus bytes: Mom said bring the chairs");
const saveBody = (over: Record<string, unknown> = {}) => ({
  call_sid: "CA0123456789abcdef",
  phone: "(555) 123-4567",
  handled_by: "ai",
  started_at: "2026-12-11T20:00:00Z",
  duration_s: 74.4,
  urgent: false,
  summary: "Mom wants you to bring the folding chairs Sunday.",
  transcript: [
    { who: "caller", text: "hey honey did you get my text about the chairs", t: 1.2 },
    { who: "me", text: "yeah I'll bring them", t: 3.4 },
  ],
  recording_b64: b64encode(AUDIO),
  recording_mime: "audio/ogg",
  ...over,
});

Deno.test("calls: the PC token is required, and the phone's token doesn't work here", async () => {
  const { pc } = await setup();
  assertEquals((await pc("lookup", { phone: "+15551234567" }, "nope")).status, 401);
  assertEquals((await pc("lookup", { phone: "+15551234567" }, PHONE_TOKEN)).status, 401);
  assertEquals((await pc("lookup", { phone: "+15551234567" })).status, 200);
});

Deno.test("calls: lookup names an allow-listed caller and returns recent texts oldest first + style", async () => {
  const { pc } = await setup();
  const r = await (await pc("lookup", { phone: "555.123.4567" })).json();
  assertEquals(r.known, true);
  assertEquals(r.name, "Mom");
  assertEquals(r.recent.map((m: { text: string }) => m.text), ["are you coming sunday", "ya prob around 2", "ok bring the chairs"]);
  assertEquals(r.recent[1].from, "me");
  assertEquals(r.style.profile.texts_analyzed, 1);
  assertEquals(r.style.examples, undefined, "never hand out texts sent to other people");
});

Deno.test("calls: lookup of a stranger reveals nothing but still gives the style", async () => {
  const { pc } = await setup();
  const r = await (await pc("lookup", { phone: "+15550001111" })).json();
  assertEquals(r.known, false);
  assertEquals(r.name, null);
  assertEquals(r.recent, []);
  assertEquals(r.style.profile.texts_analyzed, 1);
  assert(!JSON.stringify(r).includes("prob around"), "a stranger's lookup must not carry any text");
});

Deno.test("calls: save stores everything encrypted, recording included", async () => {
  const { mem, pc } = await setup();
  const res = await (await pc("save", saveBody())).json();
  assertEquals(res.ok, true);
  assertEquals(res.known_caller, true);
  assertEquals(mem.calls.length, 1);
  const row = mem.calls[0];
  assertEquals(row.duration_s, 74);
  assert(row.contact_id);
  assert(row.recording_path && !row.recording_path.includes("555"), "path must not reveal the number");
  const dump = JSON.stringify(mem.calls) + new TextDecoder().decode(mem.blobs.get(row.recording_path!)!);
  for (const secret of ["chairs", "5551234567", "Mom", "fake opus"]) {
    assert(!dump.includes(secret), `"${secret}" leaked into storage`);
  }
});

Deno.test("calls: the same call saved twice is stored once", async () => {
  const { mem, pc } = await setup();
  await pc("save", saveBody());
  const again = await (await pc("save", saveBody())).json();
  assertEquals(again.duplicate, true);
  assertEquals(mem.calls.length, 1);
});

Deno.test("calls: bad input is refused", async () => {
  const { pc } = await setup();
  assertEquals((await pc("save", saveBody({ call_sid: "../../etc" }))).status, 400);
  assertEquals((await pc("save", saveBody({ handled_by: "robot" }))).status, 400);
  assertEquals((await pc("save", saveBody({ started_at: "yesterday" }))).status, 400);
  assertEquals((await pc("save", saveBody({ recording_mime: "text/html" }))).status, 400);
  assertEquals((await pc("save", saveBody({ transcript: [{ who: "god", text: "x" }] }))).status, 400);
  assertEquals((await pc("nope", {})).status, 404);
});

Deno.test("calls: unknown caller is stored with their number encrypted, no contact", async () => {
  const { mem, pc, mcp } = await setup();
  await pc("save", saveBody({ phone: "+15550001111", call_sid: "CAstranger" }));
  assertEquals(mem.calls[0].contact_id, null);
  const list = await mcpCall(mcp, "list_calls");
  assertEquals(list.calls[0].caller, "+15550001111");
  assertEquals(list.calls[0].on_allow_list, false);
});

Deno.test("calls: MCP lists the call and get_call returns the transcript and a working play link", async () => {
  const { calls, pc, mcp } = await setup();
  await pc("save", saveBody());
  const list = await mcpCall(mcp, "list_calls");
  assertEquals(list.calls.length, 1);
  assertEquals(list.calls[0].caller, "Mom");
  assertEquals(list.calls[0].summary, "Mom wants you to bring the folding chairs Sunday.");
  const full = await mcpCall(mcp, "get_call", { call_id: list.calls[0].call_id });
  assertEquals(full.transcript[0], { speaker: "caller", at_seconds: 1.2, text: "hey honey did you get my text about the chairs" });
  assertEquals(full.transcript[1].speaker, "AI (as you)");
  assertStringIncludes(full.recording_link, "https://x.supabase.co/functions/v1/calls/play?t=");

  const played = await calls(new Request(full.recording_link));
  assertEquals(played.status, 200);
  assertEquals(played.headers.get("content-type"), "audio/ogg");
  assertEquals(new Uint8Array(await played.arrayBuffer()), AUDIO);
});

Deno.test("calls: play links expire and can't be forged or retargeted", async () => {
  const { keyring, calls, pc, mem } = await setup();
  await pc("save", saveBody());
  const id = mem.calls[0].id;
  const play = (t: string) => calls(new Request(`https://x/functions/v1/calls/play?t=${encodeURIComponent(t)}`));

  const old = await makePlayToken(keyring, id, 60, Date.now() - 3600_000);
  assertEquals((await play(old)).status, 403);
  const good = await makePlayToken(keyring, id, 60);
  assertEquals(await checkPlayToken(keyring, good), id);
  const [, exp, ver, mac] = good.split(".");
  assertEquals((await play(`${crypto.randomUUID()}.${exp}.${ver}.${mac}`)).status, 403);
  assertEquals((await play(`${id}.${Number(exp) + 9999}.${ver}.${mac}`)).status, 403);
  assertEquals((await play("garbage")).status, 403);
  // Another keyring (someone else's server) can't mint links for this one.
  const other = await loadKeyring(testEnv());
  assertEquals((await play(await makePlayToken(other, id, 60))).status, 403);
});

Deno.test("calls: old calls are deleted after the retention period, recording too", async () => {
  const { mem, pc } = await setup(30);
  await pc("save", saveBody({ call_sid: "CAold" }));
  const old = mem.calls[0];
  old.delete_after = new Date(Date.now() - 1000).toISOString();
  const res = await (await pc("save", saveBody({ call_sid: "CAnew" }))).json();
  assertEquals(res.expired_deleted, 1);
  assertEquals(mem.calls.map((c) => c.call_sid), ["CAnew"]);
  assertEquals(mem.blobs.has(old.recording_path!), false);
});

Deno.test("calls: retention 0 keeps calls forever", async () => {
  const { mem, pc } = await setup(0);
  await pc("save", saveBody());
  assertEquals(mem.calls[0].delete_after, null);
});

Deno.test("calls: turning sync off for someone deletes their calls and recordings, earlier ones too", async () => {
  const { mem, pc, phone } = await setup();
  const audio = b64encode(new Uint8Array([1, 2, 3, 4]));
  const base = { handled_by: "ai", started_at: "2026-12-10T19:00:00Z", duration_s: 30, recording_b64: audio, recording_mime: "audio/ogg" };
  await pc("save", { ...base, call_sid: "CAmom", phone: "+15551234567" });
  // A call from a number before it was on the list: tied only by number.
  await pc("save", { ...base, call_sid: "CAnew", phone: "+15559990000" });
  await phone("POST", "contacts", { phone: "+15559990000", name: "New" });
  await pc("save", { ...base, call_sid: "CAother", phone: "+15558887777" });
  assertEquals(mem.blobs.size, 3);

  assertEquals((await phone("DELETE", "contacts", { phone: "(555) 123-4567" })).status, 200);
  assertEquals((await phone("DELETE", "contacts", { phone: "+15559990000" })).status, 200);
  assertEquals(mem.calls.map((c) => c.call_sid), ["CAother"]);
  assertEquals(mem.blobs.size, 1);
});
