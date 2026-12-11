-- Phone calls answered by call-twin (the AI on Wyatt's PC), same rules as texts:
-- nothing readable in the database. Caller number, transcript and summary are
-- AES-GCM encrypted by the `calls` Edge Function; the recording is encrypted
-- the same way before it goes into a private Storage bucket.
--
-- Writes: only the `calls` function (service role). Reads: the MCP function with
-- the owner's OAuth token (RLS). Recordings are never read straight from Storage
-- by a user token; playback goes through the `calls` function's short-lived links.

create table public.calls (
  id              uuid primary key default gen_random_uuid(),
  owner_id        uuid not null references auth.users (id) on delete cascade,
  -- Set when the caller is on the allow list. Turning sync off for someone
  -- deletes their calls too, same as their texts.
  contact_id      uuid references public.contacts (id) on delete cascade,
  caller_hash     text check (caller_hash ~ '^[0-9a-f]{64}$'),
  hash_version    smallint check (hash_version > 0),
  caller_enc      text,
  call_sid        text not null check (length(call_sid) between 1 and 64),
  handled_by      text not null check (handled_by in ('ai', 'voicemail')),
  started_at      timestamptz not null,
  duration_s      integer not null check (duration_s >= 0),
  urgent          boolean not null default false,
  summary_enc     text,
  transcript_enc  text,
  recording_path  text,
  recording_mime  text check (recording_mime is null or recording_mime in ('audio/ogg', 'audio/wav', 'audio/mpeg')),
  key_version     smallint not null check (key_version > 0),
  delete_after    timestamptz,
  stored_at       timestamptz not null default now(),
  unique (owner_id, call_sid)
);

create index calls_owner_started_idx on public.calls (owner_id, started_at desc);
create index calls_contact_started_idx on public.calls (contact_id, started_at desc);
create index calls_delete_after_idx on public.calls (delete_after) where delete_after is not null;

alter table public.calls enable row level security;
create policy calls_owner_read on public.calls
  for select to authenticated using (owner_id = (select auth.uid()));

revoke all on public.calls from anon;
revoke insert, update, delete, truncate on public.calls from authenticated;
grant select on public.calls to authenticated;

-- Private bucket for the encrypted recordings. No storage.objects policies are
-- added, so only the service role can touch it. Guarded so the migration also
-- runs on the plain-Postgres test database, which has no storage schema.
do $$
begin
  if exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('call-recordings', 'call-recordings', false, 52428800)
    on conflict (id) do nothing;
  end if;
end $$;
