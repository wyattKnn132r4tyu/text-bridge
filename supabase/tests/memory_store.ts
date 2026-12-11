// In-memory stand-in for the database, mirroring the constraints that matter:
// unique (owner, phone_hash), unique (owner, device_msg_id), cascade delete.
import {
  type ContactRow,
  type MessageRow,
  type OutboxRow,
  APPROVED_AUTO_TTL_MS,
  APPROVED_TAPPED_TTL_MS,
  PENDING_TTL_MS,
  type ReadStore,
  type SendSettings,
  type SendStore,
  type WriteStore,
} from "../functions/_shared/store.ts";

export class MemoryDb {
  contacts: (ContactRow & { owner_id: string; auto_send?: boolean })[] = [];
  outbox: (OutboxRow & { owner_id: string })[] = [];
  settings = new Map<string, SendSettings>();
  readContext = new Map<string, { contact_id: string; read_at: string }>();
  /** Lets tests move the clock for the guardrails. */
  now = () => Date.now();
  messages: (MessageRow & { id: number; owner_id: string })[] = [];
  heartbeats = new Map<string, { last_seen: string; app_version: string | null; pending: number | null }>();
  private nextId = 1;

  writeStore(): WriteStore {
    return {
      findContactsByHash: (owner, hashes) =>
        Promise.resolve(this.contacts.filter((c) => c.owner_id === owner && hashes.includes(c.phone_hash))),
      upsertContact: (owner, row) => {
        const existing = this.contacts.find((c) => c.owner_id === owner && c.phone_hash === row.phone_hash);
        if (existing) {
          Object.assign(existing, row);
          return Promise.resolve(existing.id);
        }
        const id = crypto.randomUUID();
        this.contacts.push({ ...row, id, owner_id: owner });
        return Promise.resolve(id);
      },
      deleteContactsByHash: (owner, hashes) => {
        const doomed = new Set(
          this.contacts.filter((c) => c.owner_id === owner && hashes.includes(c.phone_hash)).map((c) => c.id),
        );
        this.contacts = this.contacts.filter((c) => !doomed.has(c.id));
        this.messages = this.messages.filter((m) => !doomed.has(m.contact_id));
        this.outbox = this.outbox.filter((o) => !doomed.has(o.contact_id));
        return Promise.resolve(doomed.size);
      },
      insertMessages: (owner, rows) => {
        let n = 0;
        for (const r of rows) {
          if (this.messages.some((m) => m.owner_id === owner && m.device_msg_id === r.device_msg_id)) continue;
          this.messages.push({ sent_by_claude: false, ...r, id: this.nextId++, owner_id: owner });
          n++;
        }
        return Promise.resolve(n);
      },
      heartbeat: (owner, info) => {
        this.heartbeats.set(owner, {
          last_seen: new Date().toISOString(),
          app_version: info.app_version ?? null,
          pending: info.pending ?? null,
        });
        return Promise.resolve();
      },
    };
  }

  /** Simulates RLS: only rows whose owner_id matches the caller. */
  readStore(caller: string): ReadStore {
    return {
      listContacts: () =>
        Promise.resolve(
          this.contacts.filter((c) => c.owner_id === caller).map((c) => {
            const ms = this.messages.filter((m) => m.contact_id === c.id);
            return {
              ...c,
              message_count: ms.length,
              last_message_at: ms.map((m) => m.sent_at).sort().at(-1) ?? null,
            };
          }),
        ),
      listMessages: ({ contactId, direction, since, before, limit }) =>
        Promise.resolve(
          this.messages
            .filter((m) => m.owner_id === caller)
            .filter((m) => !contactId || m.contact_id === contactId)
            .filter((m) => !direction || m.direction === direction)
            .filter((m) => !since || m.sent_at >= since)
            .filter((m) => !before || m.sent_at < before)
            .sort((a, b) => b.sent_at.localeCompare(a.sent_at))
            .slice(0, limit),
        ),
      lastHeartbeat: () => Promise.resolve(this.heartbeats.get(caller) ?? null),
    };
  }

  /** Same rules, same order, same wording as tb_queue_send() in the migration. tests/db/test_sending.sql checks the SQL. */
  sendStore(owner: string): SendStore {
    const iso = (ms: number) => new Date(ms).toISOString();
    const mine = () => this.outbox.filter((o) => o.owner_id === owner);
    const settings = () => this.settings.get(owner) ?? { auto_send_until: null, fcm_token: null };
    return {
      noteRead: (contactId) => {
        this.readContext.set(owner, { contact_id: contactId, read_at: iso(this.now()) });
        return Promise.resolve();
      },
      queueSend: (r) => {
        const now = this.now();
        const c = this.contacts.find((x) => x.id === r.contactId && x.owner_id === owner);
        if (!c) return Promise.reject(new Error("contact is not on the sync list"));
        const until = settings().auto_send_until;
        const read = this.readContext.get(owner);
        const lastIn = this.messages.filter((m) => m.owner_id === owner && m.contact_id === r.contactId && m.direction === "in")
          .map((m) => Date.parse(m.sent_at)).sort((a, b) => b - a)[0];
        const hour = mine().filter((o) => o.auto && Date.parse(o.created_at) > now - 3600_000);
        const reason = !until || Date.parse(until) <= now
          ? "auto-send is off"
          : !c.auto_send
          ? "this person isn't on your auto-send list"
          : read?.contact_id !== r.contactId || Date.parse(read.read_at) < now - 30 * 60_000
          ? "it isn't a reply in the conversation Claude just read"
          : lastIn === undefined || lastIn < now - 24 * 3600_000
          ? "they haven't texted you in the last day"
          : r.flagged
          ? "it looks like it contains a code, link or number"
          : hour.length >= 10
          ? "auto-send limit reached (10 an hour)"
          : hour.filter((o) => o.contact_id === r.contactId).length >= 3
          ? "auto-send limit for this person reached (3 an hour)"
          : null;
        const auto = reason === null;
        this.outbox.push({
          id: r.id,
          owner_id: owner,
          contact_id: r.contactId,
          body_enc: r.bodyEnc,
          key_version: r.keyVersion,
          status: auto ? "approved" : "pending",
          auto,
          reason: reason ?? "auto",
          requested_by: r.requestedBy,
          error: null,
          created_at: iso(now),
          decided_at: auto ? iso(now) : null,
          sent_at: null,
        });
        return Promise.resolve({ status: auto ? "approved" : "pending", auto, reason: reason ?? "auto" });
      },
      expireStale: () => {
        for (const o of mine()) {
          if (o.status === "pending" && Date.parse(o.created_at) < this.now() - PENDING_TTL_MS) {
            o.status = "expired";
            o.decided_at = iso(this.now());
          }
          const ttl = o.auto ? APPROVED_AUTO_TTL_MS : APPROVED_TAPPED_TTL_MS;
          if (o.status === "approved" && o.decided_at && Date.parse(o.decided_at) < this.now() - ttl) {
            o.status = "expired";
            o.reason = "the phone didn't pick it up in time";
          }
        }
        return Promise.resolve();
      },
      listOutbox: ({ open, ids, limit }) =>
        Promise.resolve(
          mine()
            .filter((o) => !open || o.status === "pending" || o.status === "approved")
            .filter((o) => !ids || ids.includes(o.id))
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .slice(0, limit),
        ),
      contactsByIds: (ids) => Promise.resolve(this.contacts.filter((c) => c.owner_id === owner && ids.includes(c.id))),
      getSettings: () => Promise.resolve({ ...settings() }),
      setSettings: (patch) => {
        const next = { ...settings(), ...patch };
        this.settings.set(owner, next);
        return Promise.resolve({ ...next });
      },
      decide: (id, approve) => {
        const o = mine().find((x) =>
          x.id === id && x.status === "pending" && Date.parse(x.created_at) >= this.now() - PENDING_TTL_MS
        );
        if (!o) return Promise.resolve(false);
        o.status = approve ? "approved" : "rejected";
        o.decided_at = iso(this.now());
        if (!approve) o.reason = "you said no";
        return Promise.resolve(true);
      },
      claim: (id) => {
        const o = mine().find((x) => x.id === id && x.status === "approved");
        if (!o) return Promise.resolve(null);
        o.status = "sending";
        return Promise.resolve({ ...o });
      },
      report: (id, status, error) => {
        const o = mine().find((x) => x.id === id && x.status === "sending");
        if (!o) return Promise.resolve(false);
        o.status = status;
        o.error = error;
        o.sent_at = status === "sent" ? iso(this.now()) : null;
        return Promise.resolve(true);
      },
      kill: () => {
        this.settings.set(owner, { ...settings(), auto_send_until: null });
        let n = 0;
        for (const o of mine()) {
          if (o.status === "pending" || o.status === "approved") {
            o.status = "rejected";
            o.reason = "kill switch";
            n++;
          }
        }
        return Promise.resolve(n);
      },
      setContactAuto: (hashes, auto) => {
        const hit = this.contacts.filter((c) => c.owner_id === owner && hashes.includes(c.phone_hash));
        hit.forEach((c) => (c.auto_send = auto));
        return Promise.resolve(hit.length);
      },
    };
  }
}
