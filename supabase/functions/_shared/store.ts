// Thin data-access layer. The handlers only talk to these interfaces, which lets
// tests run against an in-memory store with no Supabase at all.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.120.0";

export interface ContactRow {
  id: string;
  phone_hash: string;
  hash_version: number;
  phone_enc: string;
  name_enc: string | null;
  key_version: number;
}

export interface ContactSummaryRow extends ContactRow {
  message_count: number;
  last_message_at: string | null;
}

export interface MessageRow {
  contact_id: string;
  device_msg_id: string;
  direction: "in" | "out";
  body_enc: string;
  key_version: number;
  sent_at: string;
  /** Set on texts Claude sent, so they never count as the owner's own writing. */
  sent_by_claude?: boolean;
}

/** What the ingest function (service role) needs. */
export interface WriteStore {
  findContactsByHash(ownerId: string, hashes: string[]): Promise<ContactRow[]>;
  upsertContact(ownerId: string, row: Omit<ContactRow, "id">): Promise<string>;
  /** Deletes the contacts and, via ON DELETE CASCADE, all their messages in one statement. */
  deleteContactsByHash(ownerId: string, hashes: string[]): Promise<number>;
  /** Inserts, skipping rows whose (owner, device_msg_id) already exists. Returns rows actually inserted. */
  insertMessages(ownerId: string, rows: MessageRow[]): Promise<number>;
  heartbeat(ownerId: string, info: { app_version?: string; pending?: number }): Promise<void>;
}

/** What the MCP function (user token, RLS) needs. */
export interface ReadStore {
  listContacts(): Promise<ContactSummaryRow[]>;
  /** Newest first. Pages past PostgREST's 1000-row cap on its own. */
  listMessages(opts: {
    contactId?: string;
    direction?: "in" | "out";
    since?: string;
    before?: string;
    limit: number;
  }): Promise<(MessageRow & { id: number })[]>;
  lastHeartbeat(): Promise<{ last_seen: string; app_version: string | null; pending: number | null } | null>;
}

export type OutboxStatus = "pending" | "approved" | "sending" | "sent" | "failed" | "rejected" | "expired";

export interface OutboxRow {
  id: string;
  contact_id: string;
  body_enc: string;
  key_version: number;
  status: OutboxStatus;
  auto: boolean;
  reason: string;
  requested_by: string | null;
  error: string | null;
  created_at: string;
  decided_at: string | null;
  sent_at: string | null;
}

export interface SendSettings {
  auto_send_until: string | null;
  fcm_token: string | null;
}

/** Pending sends nobody tapped within this long expire. */
export const PENDING_TTL_MS = 24 * 3600_000;
/**
 * Approved sends the phone hasn't picked up within this long expire too, so a phone that
 * was off for a day doesn't fire an old reply into a conversation that has moved on.
 * Auto-approved ones get much less slack than ones Wyatt tapped himself.
 */
export const APPROVED_AUTO_TTL_MS = 3600_000;
export const APPROVED_TAPPED_TTL_MS = 24 * 3600_000;

/**
 * Sending. Service role, so every method is scoped to the one owner explicitly.
 * Used by both the MCP function (Claude asks to send) and ingest (the phone approves, sends, reports).
 */
export interface SendStore {
  /** Claude opened this conversation. Auto-send only replies inside it. */
  noteRead(contactId: string): Promise<void>;
  /** Runs the guardrails in tb_queue_send() and records the request. */
  queueSend(req: {
    id: string;
    contactId: string;
    bodyEnc: string;
    keyVersion: number;
    requestedBy: string | null;
    flagged: boolean;
  }): Promise<{ status: OutboxStatus; auto: boolean; reason: string }>;
  /** Marks stale pending sends (PENDING_TTL_MS) and stale unclaimed approved ones (APPROVED_*_TTL_MS) as expired. */
  expireStale(): Promise<void>;
  listOutbox(opts: { open?: boolean; ids?: string[]; limit: number }): Promise<OutboxRow[]>;
  contactsByIds(ids: string[]): Promise<ContactRow[]>;
  getSettings(): Promise<SendSettings>;
  setSettings(patch: Partial<SendSettings>): Promise<SendSettings>;
  /** pending -> approved / rejected. False if it wasn't pending any more. */
  decide(id: string, approve: boolean): Promise<boolean>;
  /** approved -> sending. Only one caller ever wins, so a text can't go out twice. */
  claim(id: string): Promise<OutboxRow | null>;
  /** sending -> sent / failed. */
  report(id: string, status: "sent" | "failed", error: string | null): Promise<boolean>;
  /** Auto-send off, everything not yet handed to Android rejected. Returns how many were stopped. */
  kill(): Promise<number>;
  setContactAuto(phoneHashes: string[], auto: boolean): Promise<number>;
}

function check<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data;
}

export function supabaseWriteStore(admin: SupabaseClient): WriteStore {
  return {
    async findContactsByHash(ownerId, hashes) {
      if (hashes.length === 0) return [];
      return check(
        await admin
          .from("contacts")
          .select("id, phone_hash, hash_version, phone_enc, name_enc, key_version")
          .eq("owner_id", ownerId)
          .in("phone_hash", hashes),
      ) as ContactRow[];
    },
    async upsertContact(ownerId, row) {
      const data = check(
        await admin
          .from("contacts")
          .upsert({ ...row, owner_id: ownerId, updated_at: new Date().toISOString() }, { onConflict: "owner_id,phone_hash" })
          .select("id")
          .single(),
      ) as { id: string };
      return data.id;
    },
    async deleteContactsByHash(ownerId, hashes) {
      if (hashes.length === 0) return 0;
      const data = check(
        await admin.from("contacts").delete().eq("owner_id", ownerId).in("phone_hash", hashes).select("id"),
      ) as { id: string }[];
      return data.length;
    },
    async insertMessages(ownerId, rows) {
      if (rows.length === 0) return 0;
      const data = check(
        await admin
          .from("messages")
          .upsert(rows.map((r) => ({ ...r, owner_id: ownerId })), {
            onConflict: "owner_id,device_msg_id",
            ignoreDuplicates: true,
          })
          .select("id"),
      ) as { id: number }[];
      return data.length;
    },
    async heartbeat(ownerId, info) {
      check(
        await admin.from("heartbeats").upsert({
          owner_id: ownerId,
          last_seen: new Date().toISOString(),
          app_version: info.app_version ?? null,
          pending: info.pending ?? null,
        }),
      );
    },
  };
}

export function supabaseReadStore(client: SupabaseClient): ReadStore {
  return {
    async listContacts() {
      return check(
        await client
          .from("contact_summary")
          .select("id, phone_hash, phone_enc, name_enc, key_version, message_count, last_message_at")
          .order("last_message_at", { ascending: false, nullsFirst: false }),
      ) as ContactSummaryRow[];
    },
    async listMessages({ contactId, direction, since, before, limit }) {
      // Supabase caps a single response at 1000 rows by default, so page.
      const PAGE = 1000;
      const out: (MessageRow & { id: number })[] = [];
      while (out.length < limit) {
        const from = out.length;
        const to = Math.min(limit, from + PAGE) - 1;
        let q = client
          .from("messages")
          .select("id, contact_id, device_msg_id, direction, body_enc, key_version, sent_at, sent_by_claude")
          .order("sent_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to);
        if (contactId) q = q.eq("contact_id", contactId);
        if (direction) q = q.eq("direction", direction);
        if (since) q = q.gte("sent_at", since);
        if (before) q = q.lt("sent_at", before);
        const page = check(await q) as (MessageRow & { id: number })[];
        out.push(...page);
        if (page.length < to - from + 1) break;
      }
      return out;
    },
    async lastHeartbeat() {
      const rows = check(
        await client.from("heartbeats").select("last_seen, app_version, pending").limit(1),
      ) as { last_seen: string; app_version: string | null; pending: number | null }[];
      return rows[0] ?? null;
    },
  };
}

const OUTBOX_COLS =
  "id, contact_id, body_enc, key_version, status, auto, reason, requested_by, error, created_at, decided_at, sent_at";

export function supabaseSendStore(admin: SupabaseClient, ownerId: string): SendStore {
  const now = () => new Date().toISOString();
  return {
    async noteRead(contactId) {
      check(await admin.from("read_context").upsert({ owner_id: ownerId, contact_id: contactId, read_at: now() }));
    },
    async queueSend(r) {
      const rows = check(
        await admin.rpc("tb_queue_send", {
          p_id: r.id,
          p_owner: ownerId,
          p_contact: r.contactId,
          p_body_enc: r.bodyEnc,
          p_key_version: r.keyVersion,
          p_requested_by: r.requestedBy,
          p_flagged: r.flagged,
        }),
      ) as { status: OutboxStatus; auto: boolean; reason: string }[];
      return rows[0];
    },
    async expireStale() {
      const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
      check(
        await admin.from("outbox").update({ status: "expired", decided_at: now() })
          .eq("owner_id", ownerId).eq("status", "pending")
          .lt("created_at", ago(PENDING_TTL_MS)),
      );
      for (const [auto, ttl] of [[true, APPROVED_AUTO_TTL_MS], [false, APPROVED_TAPPED_TTL_MS]] as const) {
        check(
          await admin.from("outbox").update({ status: "expired", reason: "the phone didn't pick it up in time" })
            .eq("owner_id", ownerId).eq("status", "approved").eq("auto", auto)
            .lt("decided_at", ago(ttl)),
        );
      }
    },
    async listOutbox({ open, ids, limit }) {
      let q = admin.from("outbox").select(OUTBOX_COLS).eq("owner_id", ownerId)
        .order("created_at", { ascending: false }).limit(limit);
      if (open) q = q.in("status", ["pending", "approved"]);
      if (ids) q = q.in("id", ids);
      return check(await q) as OutboxRow[];
    },
    async contactsByIds(ids) {
      if (ids.length === 0) return [];
      return check(
        await admin.from("contacts").select("id, phone_hash, hash_version, phone_enc, name_enc, key_version")
          .eq("owner_id", ownerId).in("id", ids),
      ) as ContactRow[];
    },
    async getSettings() {
      const rows = check(
        await admin.from("send_settings").select("auto_send_until, fcm_token").eq("owner_id", ownerId).limit(1),
      ) as SendSettings[];
      return rows[0] ?? { auto_send_until: null, fcm_token: null };
    },
    async setSettings(patch) {
      const data = check(
        await admin.from("send_settings").upsert({ owner_id: ownerId, ...patch, updated_at: now() })
          .select("auto_send_until, fcm_token").single(),
      ) as SendSettings;
      return data;
    },
    async decide(id, approve) {
      const data = check(
        await admin.from("outbox")
          .update({ status: approve ? "approved" : "rejected", decided_at: now(), ...(approve ? {} : { reason: "you said no" }) })
          .eq("owner_id", ownerId).eq("id", id).eq("status", "pending")
          .gte("created_at", new Date(Date.now() - PENDING_TTL_MS).toISOString())
          .select("id"),
      ) as { id: string }[];
      return data.length === 1;
    },
    async claim(id) {
      // Conditional update: whoever flips approved -> sending first gets the row; everyone else gets nothing.
      const data = check(
        await admin.from("outbox").update({ status: "sending" })
          .eq("owner_id", ownerId).eq("id", id).eq("status", "approved").select(OUTBOX_COLS),
      ) as OutboxRow[];
      return data[0] ?? null;
    },
    async report(id, status, error) {
      const data = check(
        await admin.from("outbox")
          .update({ status, error: error?.slice(0, 300) ?? null, sent_at: status === "sent" ? now() : null })
          .eq("owner_id", ownerId).eq("id", id).eq("status", "sending").select("id"),
      ) as { id: string }[];
      return data.length === 1;
    },
    async kill() {
      return check(await admin.rpc("tb_kill_switch", { p_owner: ownerId })) as number;
    },
    async setContactAuto(hashes, auto) {
      if (hashes.length === 0) return 0;
      const data = check(
        await admin.from("contacts").update({ auto_send: auto }).eq("owner_id", ownerId).in("phone_hash", hashes).select("id"),
      ) as { id: string }[];
      return data.length;
    },
  };
}
