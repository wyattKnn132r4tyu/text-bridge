// Data access for calls. Same idea as store.ts: handlers only see interfaces,
// so tests run on an in-memory version.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.120.0";
import type { ContactRow, MessageRow } from "./store.ts";

export const RECORDING_BUCKET = "call-recordings";

export interface CallRow {
  id: string;
  contact_id: string | null;
  caller_hash: string | null;
  hash_version: number | null;
  caller_enc: string | null;
  call_sid: string;
  handled_by: "ai" | "voicemail";
  started_at: string;
  duration_s: number;
  urgent: boolean;
  summary_enc: string | null;
  transcript_enc: string | null;
  recording_path: string | null;
  recording_mime: string | null;
  key_version: number;
  delete_after: string | null;
}

/** What the `calls` function (service role) needs. */
export interface CallWriteStore {
  findContactsByHash(ownerId: string, hashes: string[]): Promise<ContactRow[]>;
  /** Newest first. */
  recentMessages(ownerId: string, opts: { contactId?: string; direction?: "in" | "out"; limit: number }): Promise<MessageRow[]>;
  /** Inserts the call. If (owner, call_sid) already exists, leaves it alone and returns null. */
  insertCall(ownerId: string, row: Omit<CallRow, "id">): Promise<string | null>;
  getCall(ownerId: string, id: string): Promise<CallRow | null>;
  putRecording(path: string, data: Uint8Array): Promise<void>;
  getRecording(path: string): Promise<Uint8Array | null>;
  /** Removes calls past their delete_after (and their recordings). Returns how many. */
  deleteExpired(ownerId: string, now: string): Promise<number>;
}

/** What the MCP function (user token, RLS) needs. */
export interface CallReadStore {
  listCalls(opts: { contactId?: string; since?: string; limit: number }): Promise<CallRow[]>;
  getCall(id: string): Promise<CallRow | null>;
}

const CALL_COLUMNS = "id, contact_id, caller_hash, hash_version, caller_enc, call_sid, handled_by, started_at, duration_s, urgent, " +
  "summary_enc, transcript_enc, recording_path, recording_mime, key_version, delete_after";

function check<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data;
}

export function supabaseCallWriteStore(admin: SupabaseClient): CallWriteStore {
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
    async recentMessages(ownerId, { contactId, direction, limit }) {
      let q = admin
        .from("messages")
        .select("contact_id, device_msg_id, direction, body_enc, key_version, sent_at")
        .eq("owner_id", ownerId)
        .order("sent_at", { ascending: false })
        .limit(Math.min(limit, 1000));
      if (contactId) q = q.eq("contact_id", contactId);
      if (direction) q = q.eq("direction", direction);
      return check(await q) as MessageRow[];
    },
    async insertCall(ownerId, row) {
      const data = check(
        await admin
          .from("calls")
          .upsert({ ...row, owner_id: ownerId }, { onConflict: "owner_id,call_sid", ignoreDuplicates: true })
          .select("id"),
      ) as { id: string }[];
      return data[0]?.id ?? null;
    },
    async getCall(ownerId, id) {
      const rows = check(await admin.from("calls").select(CALL_COLUMNS).eq("owner_id", ownerId).eq("id", id).limit(1)) as unknown as CallRow[];
      return rows[0] ?? null;
    },
    async putRecording(path, data) {
      const { error } = await admin.storage.from(RECORDING_BUCKET).upload(path, data, {
        contentType: "application/octet-stream",
        upsert: true,
      });
      if (error) throw new Error(error.message);
    },
    async getRecording(path) {
      const { data, error } = await admin.storage.from(RECORDING_BUCKET).download(path);
      if (error || !data) return null;
      return new Uint8Array(await data.arrayBuffer());
    },
    async deleteExpired(ownerId, now) {
      const doomed = check(
        await admin.from("calls").select("id, recording_path").eq("owner_id", ownerId).lt("delete_after", now).limit(200),
      ) as { id: string; recording_path: string | null }[];
      if (doomed.length === 0) return 0;
      const paths = doomed.map((d) => d.recording_path).filter((p): p is string => !!p);
      if (paths.length) {
        const { error } = await admin.storage.from(RECORDING_BUCKET).remove(paths);
        // Keep the rows (and try again next save) rather than orphan the recordings.
        if (error) {
          console.error("retention: could not delete recordings", error.message);
          return 0;
        }
      }
      check(await admin.from("calls").delete().in("id", doomed.map((d) => d.id)).select("id"));
      return doomed.length;
    },
  };
}

/**
 * Deletes every call tied to these contacts (by contact id, or by caller hash for calls
 * from before they were on the list), recordings first. Throws if Storage refuses, so the
 * phone retries the removal instead of leaving recordings behind.
 */
export async function purgeCalls(admin: SupabaseClient, ownerId: string, contactIds: string[], hashes: string[]): Promise<void> {
  const rows: { id: string; recording_path: string | null }[] = [];
  if (contactIds.length) {
    rows.push(...check(
      await admin.from("calls").select("id, recording_path").eq("owner_id", ownerId).in("contact_id", contactIds),
    ) as { id: string; recording_path: string | null }[]);
  }
  if (hashes.length) {
    rows.push(...check(
      await admin.from("calls").select("id, recording_path").eq("owner_id", ownerId).in("caller_hash", hashes),
    ) as { id: string; recording_path: string | null }[]);
  }
  if (rows.length === 0) return;
  const paths = [...new Set(rows.map((r) => r.recording_path).filter((p): p is string => !!p))];
  for (let i = 0; i < paths.length; i += 500) {
    const { error } = await admin.storage.from(RECORDING_BUCKET).remove(paths.slice(i, i + 500));
    if (error) throw new Error(`could not delete call recordings: ${error.message}`);
  }
  check(await admin.from("calls").delete().eq("owner_id", ownerId).in("id", [...new Set(rows.map((r) => r.id))]));
}

export function supabaseCallReadStore(client: SupabaseClient): CallReadStore {
  return {
    async listCalls({ contactId, since, limit }) {
      let q = client.from("calls").select(CALL_COLUMNS).order("started_at", { ascending: false }).limit(Math.min(limit, 500));
      if (contactId) q = q.eq("contact_id", contactId);
      if (since) q = q.gte("started_at", since);
      return check(await q) as unknown as CallRow[];
    },
    async getCall(id) {
      const rows = check(await client.from("calls").select(CALL_COLUMNS).eq("id", id).limit(1)) as unknown as CallRow[];
      return rows[0] ?? null;
    },
  };
}
