// call-twin (the AI answering Wyatt's calls on his PC) <-> server.
//
// Routes:
//   POST /calls/lookup  { phone }   PC token. Who is calling: name, recent texts, Wyatt's texting style.
//   POST /calls/save    { ... }     PC token. Store one finished call: summary, transcript, recording.
//   GET  /calls/play?t=<token>      No login; the token is a short-lived signed link minted by the MCP get_call tool.
//
// The PC sends plaintext over TLS, like the phone does for texts. Everything is
// normalized, hashed and encrypted here before it reaches the database or Storage.
import {
  aad,
  allHashes,
  b64decode,
  callAad,
  checkPlayToken,
  decrypt,
  decryptBytes,
  encrypt,
  encryptBytes,
  hashWith,
  type Keyring,
  tokenMatches,
} from "../_shared/crypto.ts";
import { normalizeAddress } from "../_shared/phone.ts";
import type { CallWriteStore } from "../_shared/calls_store.ts";
import { styleProfile } from "../mcp/analysis.ts";

export interface CallsDeps {
  store: CallWriteStore;
  keyring: Keyring;
  ownerId: string;
  /** sha256 hex of the PC's token. Separate from the phone's token so either can be revoked alone. */
  pcTokenSha256: string;
  defaultRegion: string;
  /** 0 = keep forever. */
  retentionDays: number;
}

const MAX_BODY_BYTES = 40_000_000; // ~30 MB of base64 audio, about 4 hours of Opus
const MAX_RECORDING_BYTES = 30_000_000;
const MAX_TURNS = 2000;
const MAX_TURN_CHARS = 4000;
const MAX_SUMMARY = 4000;
const RECENT_TEXTS = 20;
const STYLE_SAMPLE = 500;
const MIME_EXT: Record<string, string> = { "audio/ogg": "ogg", "audio/wav": "wav", "audio/mpeg": "mp3" };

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

export interface TranscriptTurn {
  who: "caller" | "me";
  text: string;
  t?: number; // seconds from call start
}

function parseTranscript(v: unknown): TranscriptTurn[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, "transcript must be an array");
  if (v.length > MAX_TURNS) throw new HttpError(413, "transcript too long");
  return v.map((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    if (r.who !== "caller" && r.who !== "me") throw new HttpError(400, "transcript.who must be caller or me");
    if (typeof r.text !== "string") throw new HttpError(400, "transcript.text must be a string");
    const turn: TranscriptTurn = { who: r.who, text: r.text.slice(0, MAX_TURN_CHARS) };
    if (typeof r.t === "number" && Number.isFinite(r.t) && r.t >= 0) turn.t = Math.round(r.t * 10) / 10;
    return turn;
  });
}

export function createCallsHandler(deps: CallsDeps) {
  const { store, keyring, ownerId, defaultRegion } = deps;

  /** Normalized number + its contact row, if the caller is on the allow list. */
  async function identify(rawPhone: unknown) {
    const phone = typeof rawPhone === "string" ? normalizeAddress(rawPhone.slice(0, 64), defaultRegion) : null;
    if (!phone) return { phone: null, contact: null };
    const hashes = (await allHashes(keyring, phone)).map((h) => h.hash);
    const found = await store.findContactsByHash(ownerId, hashes);
    // Prefer the row under the newest pepper, same as ingest.
    const contact = hashes.map((h) => found.find((c) => c.phone_hash === h)).find(Boolean) ?? null;
    return { phone, contact };
  }

  async function lookup(body: Record<string, unknown>) {
    const { phone, contact } = await identify(body.phone);
    const mine = await store.recentMessages(ownerId, { direction: "out", limit: STYLE_SAMPLE });
    const myTexts = await Promise.all(mine.map(async (m) => ({
      text: await decrypt(keyring, m.body_enc, m.key_version, aad.messageBody(m.contact_id, m.device_msg_id)),
      sent_at: m.sent_at,
    })));
    // Only the statistical profile. Example texts would carry what you said to
    // other people, which a caller could try to fish out of the AI.
    const style = { profile: styleProfile(myTexts) };
    if (!contact) return json(200, { known: false, phone, name: null, recent: [], style });

    const name = contact.name_enc ? await decrypt(keyring, contact.name_enc, contact.key_version, aad.contactName(contact.phone_hash)) : null;
    const rows = await store.recentMessages(ownerId, { contactId: contact.id, limit: RECENT_TEXTS });
    const recent = (await Promise.all(rows.map(async (m) => ({
      from: m.direction === "in" ? "them" : "me",
      sent_at: m.sent_at,
      text: await decrypt(keyring, m.body_enc, m.key_version, aad.messageBody(m.contact_id, m.device_msg_id)),
    })))).reverse();
    return json(200, { known: true, phone, name, contact_id: contact.id, recent, style });
  }

  async function save(body: Record<string, unknown>) {
    const callSid = typeof body.call_sid === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(body.call_sid) ? body.call_sid : null;
    if (!callSid) throw new HttpError(400, "call_sid must be 1-64 letters, digits, _ or -");
    const handledBy = body.handled_by === "voicemail" ? "voicemail" : body.handled_by === "ai" ? "ai" : null;
    if (!handledBy) throw new HttpError(400, "handled_by must be ai or voicemail");
    const started = typeof body.started_at === "string" ? new Date(body.started_at) : null;
    if (!started || isNaN(started.getTime())) throw new HttpError(400, "started_at must be an ISO time");
    const duration = typeof body.duration_s === "number" && Number.isFinite(body.duration_s) && body.duration_s >= 0
      ? Math.round(body.duration_s)
      : null;
    if (duration === null) throw new HttpError(400, "duration_s must be a non-negative number");
    const summary = typeof body.summary === "string" ? body.summary.slice(0, MAX_SUMMARY) : null;
    const transcript = parseTranscript(body.transcript);

    let recording: Uint8Array | null = null;
    let mime: string | null = null;
    if (body.recording_b64 != null) {
      mime = typeof body.recording_mime === "string" && body.recording_mime in MIME_EXT ? body.recording_mime : null;
      if (!mime) throw new HttpError(400, `recording_mime must be one of ${Object.keys(MIME_EXT).join(", ")}`);
      if (typeof body.recording_b64 !== "string") throw new HttpError(400, "recording_b64 must be a string");
      try {
        recording = b64decode(body.recording_b64);
      } catch {
        throw new HttpError(400, "recording_b64 is not valid base64");
      }
      if (recording.length > MAX_RECORDING_BYTES) throw new HttpError(413, "recording too large");
    }

    const { phone, contact } = await identify(body.phone);
    const callerHash = phone ? (contact?.phone_hash ?? await hashWith(keyring, keyring.current, phone)) : null;
    const callerEnc = phone && callerHash ? await encrypt(keyring, phone, callAad.caller(callerHash)) : null;
    const summaryEnc = summary ? await encrypt(keyring, summary, callAad.summary(ownerId, callSid)) : null;
    const transcriptEnc = transcript.length
      ? await encrypt(keyring, JSON.stringify(transcript), callAad.transcript(ownerId, callSid))
      : null;

    let recordingPath: string | null = null;
    if (recording) {
      // The path says nothing about who called; it's just the owner and Twilio's random call id.
      recordingPath = `${ownerId}/${callSid}.${MIME_EXT[mime!]}.enc`;
      const sealed = await encryptBytes(keyring, recording, callAad.recording(ownerId, callSid));
      await store.putRecording(recordingPath, sealed.data);
    }

    const deleteAfter = deps.retentionDays > 0 ? new Date(Date.now() + deps.retentionDays * 86400_000).toISOString() : null;
    const id = await store.insertCall(ownerId, {
      contact_id: contact?.id ?? null,
      caller_hash: callerHash,
      hash_version: callerHash ? (contact?.hash_version ?? keyring.current) : null,
      caller_enc: callerEnc?.data ?? null,
      call_sid: callSid,
      handled_by: handledBy,
      started_at: started.toISOString(),
      duration_s: duration,
      urgent: body.urgent === true,
      summary_enc: summaryEnc?.data ?? null,
      transcript_enc: transcriptEnc?.data ?? null,
      recording_path: recordingPath,
      recording_mime: recording ? mime : null,
      key_version: keyring.current,
      delete_after: deleteAfter,
    });
    const expired = await store.deleteExpired(ownerId, new Date().toISOString());
    return json(200, { ok: true, call_id: id, duplicate: id === null, known_caller: !!contact, expired_deleted: expired });
  }

  async function play(url: URL) {
    const callId = await checkPlayToken(keyring, url.searchParams.get("t") ?? "");
    if (!callId) return json(403, { error: "link expired or invalid" });
    const call = await store.getCall(ownerId, callId);
    if (!call?.recording_path || !call.recording_mime) return json(404, { error: "no recording" });
    const sealed = await store.getRecording(call.recording_path);
    if (!sealed) return json(404, { error: "no recording" });
    const audio = await decryptBytes(keyring, sealed, call.key_version, callAad.recording(ownerId, call.call_sid));
    return new Response(audio as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        "content-type": call.recording_mime,
        "content-length": String(audio.length),
        "cache-control": "private, no-store",
        "content-disposition": `inline; filename="call-${call.started_at.slice(0, 10)}.${MIME_EXT[call.recording_mime]}"`,
      },
    });
  }

  return async function handle(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      const route = url.pathname.replace(/\/+$/, "").split("/").pop();
      if (route === "play" && req.method === "GET") return await play(url);

      const auth = req.headers.get("authorization") ?? "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!token || !(await tokenMatches(token, deps.pcTokenSha256))) return json(401, { error: "unauthorized" });

      if (route === "lookup" && req.method === "POST") return await lookup(await readJson(req));
      if (route === "save" && req.method === "POST") return await save(await readJson(req));
      return json(404, { error: "not found" });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      console.error("calls failed", e);
      return json(500, { error: "internal error" });
    }
  };
}
