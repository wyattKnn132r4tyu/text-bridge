-- Text bridge v1 (read-only) schema.
--
-- Nothing in here is plaintext except timestamps and direction.
--   * phone_hash   = hex(HMAC-SHA256(pepper_v<hash_version>, E.164 number))
--   * *_enc        = base64(12-byte IV || AES-256-GCM ciphertext+tag), key from key_version
-- The Edge Functions hold the keys (function secrets). The database never sees them.
--
-- Writes happen only through the ingest Edge Function (service role, bypasses RLS).
-- Reads happen through the MCP Edge Function with the caller's OAuth token, so RLS applies.

create table public.contacts (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references auth.users (id) on delete cascade,
  phone_hash    text not null check (phone_hash ~ '^[0-9a-f]{64}$'),
  hash_version  smallint not null check (hash_version > 0),
  phone_enc     text not null,
  name_enc      text,
  key_version   smallint not null check (key_version > 0),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (owner_id, phone_hash)
);

comment on table public.contacts is
  'Allow list. A row here means "sync this person". Deleting the row deletes their messages (ON DELETE CASCADE, same statement, same transaction).';

create table public.messages (
  id             bigint generated always as identity primary key,
  owner_id       uuid not null references auth.users (id) on delete cascade,
  contact_id     uuid not null references public.contacts (id) on delete cascade,
  device_msg_id  text not null check (length(device_msg_id) between 1 and 128),
  direction      text not null check (direction in ('in', 'out')),
  body_enc       text not null,
  key_version    smallint not null check (key_version > 0),
  sent_at        timestamptz not null,
  stored_at      timestamptz not null default now(),
  unique (owner_id, device_msg_id)
);

create index messages_contact_sent_idx on public.messages (contact_id, sent_at desc);
create index messages_owner_sent_idx on public.messages (owner_id, sent_at desc);

-- One row per owner. The phone pings daily so the free-tier project doesn't pause,
-- and so we can tell when the phone has gone quiet.
create table public.heartbeats (
  owner_id     uuid primary key references auth.users (id) on delete cascade,
  last_seen    timestamptz not null default now(),
  app_version  text,
  pending      integer
);

-- Per-contact summary for the MCP list_contacts tool. security_invoker so RLS on
-- the underlying tables applies to whoever queries the view.
create view public.contact_summary
with (security_invoker = true) as
select
  c.id,
  c.owner_id,
  c.phone_hash,
  c.phone_enc,
  c.name_enc,
  c.key_version,
  count(m.id)::int  as message_count,
  max(m.sent_at)    as last_message_at
from public.contacts c
left join public.messages m on m.contact_id = c.id
group by c.id;

-- RLS: owners can read their own rows. No insert/update/delete policies at all,
-- so the only writer is the service role inside the ingest function.
alter table public.contacts   enable row level security;
alter table public.messages   enable row level security;
alter table public.heartbeats enable row level security;

create policy contacts_owner_read on public.contacts
  for select to authenticated using (owner_id = (select auth.uid()));
create policy messages_owner_read on public.messages
  for select to authenticated using (owner_id = (select auth.uid()));
create policy heartbeats_owner_read on public.heartbeats
  for select to authenticated using (owner_id = (select auth.uid()));

revoke all on public.contacts, public.messages, public.heartbeats, public.contact_summary from anon;
revoke insert, update, delete, truncate on public.contacts, public.messages, public.heartbeats from authenticated;
grant select on public.contacts, public.messages, public.heartbeats, public.contact_summary to authenticated;
