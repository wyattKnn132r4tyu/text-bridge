// Phone -> server. The phone sends plaintext over TLS; everything sensitive is
// normalized, hashed and encrypted here before it touches the database.
//
// Routes (all need `Authorization: Bearer <device token>`):
//   POST   /ingest/messages   { messages: [...], app_version?, pending? }
//   POST   /ingest/contacts   { phone, name? }          turn sync on for a person
//   DELETE /ingest/contacts   { phone }                 turn sync off + hard-delete their texts
//   POST   /ingest/ping       { app_version?, pending? } daily keep-alive
import { aad, allHashes, encrypt, hashWith, type Keyring, tokenMatches } from "../_shared/crypto.ts";
import { normalizeAddress } from "../_shared/phone.ts";
import type { MessageRow, WriteStore } from "../_shared/store.ts";

export interface IngestDeps {
  store: WriteStore;
  keyring: Keyring;
  ownerId: string;
  /** sha256 hex of the device token, so the raw token never sits in server config. */
  deviceTokenSha256: string;
  defaultRegion: string;
  /**
   * Turning sync off for someone also wipes their phone calls (call-twin). Calls
   * rows would cascade with the contact, but encrypted recordings live in Storage,
   * which no SQL cascade reaches, and calls from before they were on the list are
   * only tied to them by number. Runs before the contact row is deleted.
   */
  purgeCalls?: (contactIds: string[], phoneHashes: string[]) => Promise<void>;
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
  const { store, keyring, ownerId, defaultRegion } = deps;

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
    if (deps.purgeCalls) {
      const ids = (await store.findContactsByHash(ownerId, hashes)).map((c) => c.id);
      await deps.purgeCalls(ids, hashes);
    }
    const deleted = await store.deleteContactsByHash(ownerId, hashes);
    return json(200, { ok: true, deleted });
  }

  async function ingestMessages(body: Record<string, unknown>) {
    const list = body.messages;
    if (!Array.isArray(list)) throw new HttpError(400, "messages must be an array");
    if (list.length > MAX_MESSAGES) throw new HttpError(413, `at most ${MAX_MESSAGES} messages per request`);

    type Parsed = { id: string; addr: string; body: string; sentAt: string; direction: "in" | "out" };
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
      parsed.push({ id, addr, body: text, sentAt: ts.toISOString(), direction });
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
      });
    }

    const stored = await store.insertMessages(ownerId, rows);
    await store.heartbeat(ownerId, optMeta(body));
    return json(200, { ok: true, stored, duplicates: rows.length - stored, ignored, rejected });
  }

  return async function handle(req: Request): Promise<Response> {
    try {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!token || !(await tokenMatches(token, deps.deviceTokenSha256))) {
        return json(401, { error: "unauthorized" });
      }

      const route = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
      if (route === "ping" && req.method === "POST") {
        const body = await readJson(req).catch(() => ({}));
        await store.heartbeat(ownerId, optMeta(body));
        return json(200, { ok: true, server_time: new Date().toISOString() });
      }
      if (route === "messages" && req.method === "POST") return await ingestMessages(await readJson(req));
      if (route === "contacts" && req.method === "POST") return await addContact(await readJson(req));
      if (route === "contacts" && req.method === "DELETE") return await removeContact(await readJson(req));
      return json(404, { error: "not found" });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      console.error("ingest failed", e);
      return json(500, { error: "internal error" });
    }
  };
}
