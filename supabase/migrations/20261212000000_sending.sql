-- Text bridge v2: Claude can send texts.
--
-- Default is approval mode: every send waits for a tap on the phone.
-- Auto-send mode is switched on from the phone, expires on its own, and even then
-- a send only goes out without a tap if it passes every guardrail in tb_queue_send().
-- The guardrails live here, in the database, so no prompt can talk its way past them,
-- and so two sends racing each other can't both squeeze under the rate limit.
--
-- Everything here is written only by the Edge Functions (service role). The owner can
-- read the send log through RLS; nobody but the service role sees the push token.

-- Per-contact opt-in: "Claude may text this person without asking me". Off by default.
alter table public.contacts add column auto_send boolean not null default false;

-- Texts Claude sent show up again in the phone's sent box and get synced back.
-- They're tagged so they never feed "how Wyatt writes".
alter table public.messages add column sent_by_claude boolean not null default false;

create table public.send_settings (
  owner_id         uuid primary key references auth.users (id) on delete cascade,
  -- Auto-send is on while this is in the future. Set from the phone only; there is no "forever".
  auto_send_until  timestamptz,
  -- Firebase push token for the phone. Service role only.
  fcm_token        text,
  updated_at       timestamptz not null default now()
);

-- What Claude last opened with get_conversation. Auto-send only replies inside that conversation.
create table public.read_context (
  owner_id    uuid primary key references auth.users (id) on delete cascade,
  contact_id  uuid not null references public.contacts (id) on delete cascade,
  read_at     timestamptz not null default now()
);

-- Every send request, ever. This is the send log.
--   pending   waiting for a tap on the phone
--   approved  ok to send (a tap, or auto-send) and not yet picked up by the phone
--   sending   the phone has claimed it and handed it to Android
--   sent / failed   what Android reported
--   rejected  tapped "Don't send", or wiped by the kill switch
--   expired   nobody tapped within a day
create table public.outbox (
  id             uuid primary key,
  owner_id       uuid not null references auth.users (id) on delete cascade,
  contact_id     uuid not null references public.contacts (id) on delete cascade,
  body_enc       text not null,
  key_version    smallint not null check (key_version > 0),
  status         text not null check (status in ('pending', 'approved', 'sending', 'sent', 'failed', 'rejected', 'expired')),
  auto           boolean not null default false,
  -- Why it needed a tap (or 'auto' when it didn't). Plain words, shown on the phone and to Claude.
  reason         text not null,
  requested_by   text,
  error          text check (length(error) <= 300),
  created_at     timestamptz not null default now(),
  decided_at     timestamptz,
  sent_at        timestamptz
);

create index outbox_owner_created_idx on public.outbox (owner_id, created_at desc);
create index outbox_open_idx on public.outbox (owner_id, status) where status in ('pending', 'approved', 'sending');

alter table public.send_settings enable row level security;
alter table public.read_context  enable row level security;
alter table public.outbox        enable row level security;

create policy outbox_owner_read on public.outbox
  for select to authenticated using (owner_id = (select auth.uid()));

revoke all on public.send_settings, public.read_context, public.outbox from anon, authenticated;
grant select on public.outbox to authenticated;

-- The guardrails. Decides, under a per-owner lock, whether a send can go out on its
-- own or needs a tap, and records it. Every "no" just means "ask Wyatt", never "drop it".
--
-- p_flagged: the Edge Function's content check (looks like a code, link or long number).
create or replace function public.tb_queue_send(
  p_id          uuid,
  p_owner       uuid,
  p_contact     uuid,
  p_body_enc    text,
  p_key_version smallint,
  p_requested_by text,
  p_flagged     boolean
) returns table (status text, auto boolean, reason text)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_now        timestamptz := now();
  v_until      timestamptz;
  v_contact_ok boolean;
  v_read       record;
  v_last_in    timestamptz;
  v_hour_all   int;
  v_hour_one   int;
  v_reason     text;
begin
  -- One send decision at a time per owner, so the rate limit can't be raced.
  perform pg_advisory_xact_lock(hashtextextended('tb_queue_send:' || p_owner::text, 0));

  select c.auto_send into v_contact_ok from contacts c where c.id = p_contact and c.owner_id = p_owner;
  if not found then
    raise exception 'contact % is not on the sync list', p_contact using errcode = 'P0002';
  end if;

  select s.auto_send_until into v_until from send_settings s where s.owner_id = p_owner;
  select r.contact_id, r.read_at into v_read from read_context r where r.owner_id = p_owner;
  select max(m.sent_at) into v_last_in from messages m
    where m.owner_id = p_owner and m.contact_id = p_contact and m.direction = 'in';
  select count(*), count(*) filter (where o.contact_id = p_contact)
    into v_hour_all, v_hour_one
    from outbox o
    where o.owner_id = p_owner and o.auto and o.created_at > v_now - interval '1 hour';

  v_reason := case
    when v_until is null or v_until <= v_now then 'auto-send is off'
    when not v_contact_ok then 'this person isn''t on your auto-send list'
    when v_read.contact_id is distinct from p_contact or v_read.read_at < v_now - interval '30 minutes'
      then 'it isn''t a reply in the conversation Claude just read'
    when v_last_in is null or v_last_in < v_now - interval '24 hours' then 'they haven''t texted you in the last day'
    when p_flagged then 'it looks like it contains a code, link or number'
    when v_hour_all >= 10 then 'auto-send limit reached (10 an hour)'
    when v_hour_one >= 3 then 'auto-send limit for this person reached (3 an hour)'
    else null
  end;

  insert into outbox (id, owner_id, contact_id, body_enc, key_version, status, auto, reason, requested_by, decided_at)
  values (
    p_id, p_owner, p_contact, p_body_enc, p_key_version,
    case when v_reason is null then 'approved' else 'pending' end,
    v_reason is null,
    coalesce(v_reason, 'auto'),
    left(p_requested_by, 200),
    case when v_reason is null then v_now end
  );

  return query select case when v_reason is null then 'approved' else 'pending' end, v_reason is null, coalesce(v_reason, 'auto');
end $$;

-- Kill switch: auto-send off, and nothing that hasn't reached Android yet goes out.
create or replace function public.tb_kill_switch(p_owner uuid) returns int
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('tb_queue_send:' || p_owner::text, 0));
  insert into send_settings (owner_id, auto_send_until, updated_at) values (p_owner, null, now())
    on conflict (owner_id) do update set auto_send_until = null, updated_at = now();
  update outbox set status = 'rejected', reason = 'kill switch', decided_at = now()
    where owner_id = p_owner and status in ('pending', 'approved');
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.tb_queue_send(uuid, uuid, uuid, text, smallint, text, boolean) from public, anon, authenticated;
revoke all on function public.tb_kill_switch(uuid) from public, anon, authenticated;
grant execute on function public.tb_queue_send(uuid, uuid, uuid, text, smallint, text, boolean) to service_role;
grant execute on function public.tb_kill_switch(uuid) to service_role;
