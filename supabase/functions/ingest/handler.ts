// Phone -> server. The phone sends plaintext over TLS; everything sensitive is
// normalized, hashed and encrypted here before it touches the database.
//
// Routes (all need `Authorization: Bearer <device token>`):
//   POST   /ingest/messages   { messages: [...], app_version?, pending? }
//   POST   /ingest/contacts   { phone, name? }          turn sync on for a person
//   DELETE /ingest/contacts   { phone }                 turn sync off + hard-delete their texts
//   POST   /ingest/ping       { app_version?, pending? } daily keep-alive
//
// Sending (v2):
//   GET    /ingest/outbox             what's waiting (for a tap, or to be sent) + recent log + auto-send state
//   POST   /ingest/outbox/decide      { id, approve }    a tap on Send / Don't send
//   POST   /ingest/outbox/claim       { id }             "I'm about to send this": returns number + text once, ever
//   POST   /ingest/outbox/report      { id, status: "sent"|"failed", error? }
//   POST   /ingest/settings           { auto_send_minutes?: 0|15|60|480, fcm_token? }
//   POST   /ingest/kill               auto-send off + reject everything not yet sent
//   POST   /ingest/contacts/auto      { phone, auto }    may Claude text this person without asking
import { aad, allHashes, decrypt, encrypt, hashWith, type Keyring, tokenMatches } from "../_shared/crypto.ts";
import { normalizeAddress } from "../_shared/phone.ts";
import { AUTO_SEND_MINUTES } from "../_shared/sending.ts";
import type { MessageRow, OutboxRow, SendStore, WriteStore } from "../_shared/store.ts";

export interface IngestDeps {
  store: WriteStore;
  sends: SendStore;
  keyring: Keyring;
  ownerId: string;
  /** sha256 hex of the device token, so the raw token never sits in server config. */
  deviceTokenSha256: string;
  defaultRegion: string;
}

const MAX_BODY_BYTES = 2_000_000;
const MAX_MESSAGES = 500;
const MAX_TEXT = 20_000;
const MAX_NAME = 200;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "expected a JSON object");
  return parsed as Record<string, unknown>;
}

function str(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || v.length === 0) throw new HttpError(400, `${field} must be a non-empty string`);
  if (v.length > max) throw new HttpError(400, `${field} is too long`);
  return v;
}

function optMeta(body: Record<string, unknown>) {
  const app_version = typeof body.app_version === "string" ? body.app_version.slice(0, 40) : undefined;
  const pending = typeof body.pending === "number" && Number.isFinite(body.pending) ? Math.trunc(body.pending) : undefined;
  return { app_version, pending };
}

export function createIngestHandler(deps: IngestDeps) {
  const { store, sends, keyring, ownerId, defaultRegion } = deps;

  function normalizeOrThrow(raw: string): string {
    const n = normalizeAddress(raw, defaultRegion);
    if (!n) throw new HttpError(400, "could not understand that phone number");
    return n;
  }

  async function addContact(body: Record<string, unknown>) {
    const phone = normalizeOrThrow(str(body.phone, "phone", 64));
    const name = body.name == null || body.name === "" ? null : str(body.name, "name", MAX_NAME);
    const hash = await hashWith(keyring, keyring.current, phone);
    const phoneEnc = await encrypt(keyring, phone, aad.contactPhone(hash));
    const nameEnc = name ? await encrypt(keyring, name, aad.contactName(hash)) : null;
    // Already on the list under an older pepper version? Keep that row (and its
    // history) rather than creating a duplicate under the new hash.
    const existing = await store.findContactsByHash(ownerId, (await allHashes(keyring, phone)).map((h) => h.hash));
    const old = existing.find((c) => c.phone_hash !== hash);
    if (old) return json(200, { ok: true, contact_id: old.id });
    const id = await store.upsertContact(ownerId, {
      phone_hash: hash,
      hash_version: keyring.current,
      phone_enc: phoneEnc.data,
      name_enc: nameEnc?.data ?? null,
      key_version: phoneEnc.version,
    });
    return json(200, { ok: true, contact_id: id });
  }

  async function removeContact(body: Record<string, unknown>) {
    const phone = normalizeOrThrow(str(body.phone, "phone", 64));
    const hashes = (await allHashes(keyring, phone)).map((h) => h.hash);
    const deleted = await store.deleteContactsByHash(ownerId, hashes);
    return json(200, { ok: true, deleted });
  }

  async function ingestMessages(body: Record<string, unknown>) {
    const list = body.messages;
    if (!Array.isArray(list)) throw new HttpError(400, "messages must be an array");
    if (list.length > MAX_MESSAGES) throw new HttpError(413, `at most ${MAX_MESSAGES} messages per request`);

    type Parsed = { id: string; addr: string; body: string; sentAt: string; direction: "in" | "out"; byClaude: boolean };
    const parsed: Parsed[] = [];
    let rejected = 0;
    for (const m of list) {
      if (!m || typeof m !== "object") {
        rejected++;
        continue;
      }
      const r = m as Record<string, unknown>;
      const id = typeof r.id === "string" && r.id.length > 0 && r.id.length <= 128 ? r.id : null;
      const addr = typeof r.address === "string" ? normalizeAddress(r.address, defaultRegion) : null;
      const text = typeof r.body === "string" ? r.body.slice(0, MAX_TEXT) : null;
      const ts = typeof r.timestamp === "number" && Number.isFinite(r.timestamp) ? new Date(r.timestamp) : null;
      const direction = r.direction === "in" || r.direction === "out" ? r.direction : null;
      if (!id || !addr || text === null || !ts || isNaN(ts.getTime()) || !direction) {
        rejected++;
        continue;
      }
      parsed.push({
        id,
        addr,
        body: text,
        sentAt: ts.toISOString(),
        direction,
        byClaude: direction === "out" && r.by_claude === true,
      });
    }

    // One lookup for every distinct address, under every pepper version we hold.
    const addrHashes = new Map<string, string[]>();
    for (const addr of new Set(parsed.map((p) => p.addr))) {
      addrHashes.set(addr, (await allHashes(keyring, addr)).map((h) => h.hash));
    }
    const contacts = await store.findContactsByHash(ownerId, [...addrHashes.values()].flat());
    const byHash = new Map(contacts.map((c) => [c.phone_hash, c.id]));

    const rows: MessageRow[] = [];
    let ignored = 0;
    for (const p of parsed) {
      const contactId = addrHashes.get(p.addr)!.map((h) => byHash.get(h)).find(Boolean);
      if (!contactId) {
        // Not on the allow list. Dropped here, never stored.
        ignored++;
        continue;
      }
      const e = await encrypt(keyring, p.body, aad.messageBody(contactId, p.id));
      rows.push({
        contact_id: contactId,
        device_msg_id: p.id,
        direction: p.direction,
        body_enc: e.data,
        key_version: e.version,
        sent_at: p.sentAt,
        sent_by_claude: p.byClaude,
      });
    }

    const stored = await store.insertMessages(ownerId, rows);
    await store.heartbeat(ownerId, optMeta(body));
    return json(200, { ok: true, stored, duplicates: rows.length - stored, ignored, rejected });
  }

  // ---------- sending ----------

  function uuid(v: unknown): string {
    if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
      throw new HttpError(400, "id must be a uuid");
    }
    return v.toLowerCase();
  }

  async function describe(rows: OutboxRow[], withText: boolean) {
    const contacts = new Map((await sends.contactsByIds([...new Set(rows.map((r) => r.contact_id))])).map((c) => [c.id, c]));
    return Promise.all(rows.map(async (r) => {
      const c = contacts.get(r.contact_id);
      return {
        id: r.id,
        name: c?.name_enc ? await decrypt(keyring, c.name_enc, c.key_version, aad.contactName(c.phone_hash)) : null,
        phone: c ? await decrypt(keyring, c.phone_enc, c.key_version, aad.contactPhone(c.phone_hash)) : null,
        text: withText ? await decrypt(keyring, r.body_enc, r.key_version, aad.outboxBody(r.id, r.contact_id)) : undefined,
        status: r.status,
        auto: r.auto,
        reason: r.reason,
        error: r.error,
        created_at: r.created_at,
        sent_at: r.sent_at,
      };
    }));
  }

  async function settingsView() {
    const s = await sends.getSettings();
    const on = !!s.auto_send_until && new Date(s.auto_send_until).getTime() > Date.now();
    return { auto_send_on: on, auto_send_until: on ? s.auto_send_until : null, push_registered: !!s.fcm_token };
  }

  async function outbox() {
    await sends.expireStale();
    const [open, log] = await Promise.all([sends.listOutbox({ open: true, limit: 50 }), sends.listOutbox({ limit: 30 })]);
    return json(200, {
      ok: true,
      open: await describe(open, true),
      log: await describe(log, true),
      settings: await settingsView(),
    });
  }

  async function decide(body: Record<string, unknown>) {
    const id = uuid(body.id);
    if (typeof body.approve !== "boolean") throw new HttpError(400, "approve must be true or false");
    const ok = await sends.decide(id, body.approve);
    return json(ok ? 200 : 409, ok ? { ok } : { ok, error: "that text isn't waiting for a decision any more" });
  }

  async function claim(body: Record<string, unknown>) {
    const id = uuid(body.id);
    await sends.expireStale(); // an approved send the phone sat on too long must not go out now
    const row = await sends.claim(id);
    if (!row) return json(409, { ok: false, error: "not ready to send (already sent, stopped, or still needs a tap)" });
    const [d] = await describe([row], true);
    return json(200, { ok: true, id: d.id, phone: d.phone, text: d.text, auto: d.auto, name: d.name });
  }

  async function report(body: Record<string, unknown>) {
    const id = uuid(body.id);
    if (body.status !== "sent" && body.status !== "failed") throw new HttpError(400, "status must be sent or failed");
    const error = typeof body.error === "string" ? body.error.slice(0, 300) : null;
    const ok = await sends.report(id, body.status, error);
    return json(ok ? 200 : 409, { ok });
  }

  async function settings(body: Record<string, unknown>) {
    const patch: { auto_send_until?: string | null; fcm_token?: string | null } = {};
    if ("auto_send_minutes" in body) {
      const m = body.auto_send_minutes;
      if (m === 0) {
        patch.auto_send_until = null;
      } else if (typeof m === "number" && (AUTO_SEND_MINUTES as readonly number[]).includes(m)) {
        patch.auto_send_until = new Date(Date.now() + m * 60_000).toISOString();
      } else {
        throw new HttpError(400, `auto_send_minutes must be 0 or one of ${AUTO_SEND_MINUTES.join(", ")}`);
      }
    }
    if ("fcm_token" in body) patch.fcm_token = body.fcm_token == null ? null : str(body.fcm_token, "fcm_token", 4096);
    if (Object.keys(patch).length) await sends.setSettings(patch);
    return json(200, { ok: true, settings: await settingsView() });
  }

  async function contactAuto(body: Record<string, unknown>) {
    const phone = normalizeOrThrow(str(body.phone, "phone", 64));
    if (typeof body.auto !== "boolean") throw new HttpError(400, "auto must be true or false");
    const hashes = (await allHashes(keyring, phone)).map((h) => h.hash);
    const updated = await sends.setContactAuto(hashes, body.auto);
    if (updated === 0) throw new HttpError(404, "that person isn't on the sync list yet");
    return json(200, { ok: true });
  }

  return async function handle(req: Request): Promise<Response> {
    try {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!token || !(await tokenMatches(token, deps.deviceTokenSha256))) {
        return json(401, { error: "unauthorized" });
      }

      // Everything after ".../ingest/", e.g. "outbox/claim".
      const parts = new URL(req.url).pathname.replace(/\/+$/, "").split("/");
      const at = parts.lastIndexOf("ingest");
      const route = (at >= 0 ? parts.slice(at + 1) : parts.slice(-1)).join("/");
      const post = req.method === "POST";
      if (route === "ping" && post) {
        const body = await readJson(req).catch(() => ({}));
        await store.heartbeat(ownerId, optMeta(body));
        return json(200, { ok: true, server_time: new Date().toISOString() });
      }
      if (route === "messages" && req.method === "POST") return await ingestMessages(await readJson(req));
      if (route === "contacts" && req.method === "POST") return await addContact(await readJson(req));
      if (route === "contacts" && req.method === "DELETE") return await removeContact(await readJson(req));
      if (route === "contacts/auto" && post) return await contactAuto(await readJson(req));
      if (route === "outbox" && req.method === "GET") return await outbox();
      if (route === "outbox/decide" && post) return await decide(await readJson(req));
      if (route === "outbox/claim" && post) return await claim(await readJson(req));
      if (route === "outbox/report" && post) return await report(await readJson(req));
      if (route === "settings" && post) return await settings(await readJson(req));
      if (route === "kill" && post) return json(200, { ok: true, stopped: await sends.kill(), settings: await settingsView() });
      return json(404, { error: "not found" });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      console.error("ingest failed", e);
      return json(500, { error: "internal error" });
    }
  };
}
