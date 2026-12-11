// In-memory stand-in for the database, mirroring the constraints that matter:
// unique (owner, phone_hash), unique (owner, device_msg_id), cascade delete.
import type { ContactRow, MessageRow, ReadStore, WriteStore } from "../functions/_shared/store.ts";

export class MemoryDb {
  contacts: (ContactRow & { owner_id: string })[] = [];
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
        return Promise.resolve(doomed.size);
      },
      insertMessages: (owner, rows) => {
        let n = 0;
        for (const r of rows) {
          if (this.messages.some((m) => m.owner_id === owner && m.device_msg_id === r.device_msg_id)) continue;
          this.messages.push({ ...r, id: this.nextId++, owner_id: owner });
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
}
