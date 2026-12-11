-- Run after stub_supabase.sql + both migrations (+ test_schema.sql, which leaves contact ...0002 behind).
-- Checks the auto-send guardrails in tb_queue_send(), the kill switch, and who can see what.
\set ON_ERROR_STOP on
\o /dev/null

set role service_role;

-- A fresh contact for these checks, with a text from them 5 minutes ago.
insert into public.contacts (id, owner_id, phone_hash, hash_version, phone_enc, key_version) values
  ('bbbbbbbb-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', repeat('d', 64), 1, 'enc', 1);
insert into public.messages (owner_id, contact_id, device_msg_id, direction, body_enc, key_version, sent_at) values
  ('11111111-1111-1111-1111-111111111111', 'bbbbbbbb-0000-0000-0000-000000000001', 'sms:100', 'in', 'x', 1, now() - interval '5 minutes');

create temp table results (n int, status text, auto boolean, reason text);
create or replace function pg_temp.q(n int, flagged boolean default false) returns void language sql as $$
  insert into results select n, * from public.tb_queue_send(
    gen_random_uuid(), '11111111-1111-1111-1111-111111111111', 'bbbbbbbb-0000-0000-0000-000000000001', 'enc', 1::smallint, 'test', flagged);
$$;

-- 1. Auto-send off (no settings row at all).
select pg_temp.q(1);
-- 2. On, but this person isn't on the auto-send list.
insert into public.send_settings (owner_id, auto_send_until) values ('11111111-1111-1111-1111-111111111111', now() + interval '1 hour');
select pg_temp.q(2);
-- 3. On the list, but Claude didn't read this conversation.
update public.contacts set auto_send = true where id = 'bbbbbbbb-0000-0000-0000-000000000001';
select pg_temp.q(3);
-- 4. Read a different conversation.
insert into public.read_context (owner_id, contact_id) values ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002');
select pg_temp.q(4);
-- 5-7. Reading this one: goes out on its own.
update public.read_context set contact_id = 'bbbbbbbb-0000-0000-0000-000000000001', read_at = now();
select pg_temp.q(5);
-- 6. Looks like a code: tap.
select pg_temp.q(6, true);
select pg_temp.q(7);
select pg_temp.q(8);
-- 9. Fourth auto send to the same person within the hour: tap.
select pg_temp.q(9);
-- 10. Stale read context.
update public.read_context set read_at = now() - interval '31 minutes';
select pg_temp.q(10);
-- 11. They haven't texted in a day.
update public.read_context set read_at = now();
update public.messages set sent_at = now() - interval '25 hours' where device_msg_id = 'sms:100';
select pg_temp.q(11);
-- 12. Expired auto-send.
update public.messages set sent_at = now() where device_msg_id = 'sms:100';
update public.send_settings set auto_send_until = now() - interval '1 second';
select pg_temp.q(12);

do $$
declare r record;
  expected text[] := array[
    'pending|auto-send is off',
    'pending|this person isn''t on your auto-send list',
    'pending|it isn''t a reply in the conversation Claude just read',
    'pending|it isn''t a reply in the conversation Claude just read',
    'approved|auto',
    'pending|it looks like it contains a code, link or number',
    'approved|auto',
    'approved|auto',
    'pending|auto-send limit for this person reached (3 an hour)',
    'pending|it isn''t a reply in the conversation Claude just read',
    'pending|they haven''t texted you in the last day',
    'pending|auto-send is off'];
begin
  for r in select * from results order by n loop
    if r.status || '|' || r.reason <> expected[r.n] then
      raise exception 'case %: got "%|%", expected "%"', r.n, r.status, r.reason, expected[r.n];
    end if;
    if r.auto <> (r.status = 'approved') then raise exception 'case %: auto flag wrong', r.n; end if;
  end loop;
  if (select count(*) from results) <> 12 then raise exception 'missing cases'; end if;
end $$;

-- 10 an hour overall, across people.
update public.send_settings set auto_send_until = now() + interval '1 hour';
insert into public.outbox (id, owner_id, contact_id, body_enc, key_version, status, auto, reason)
select gen_random_uuid(), '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002', 'enc', 1, 'sent', true, 'auto'
from generate_series(1, 7);
-- (3 earlier auto sends to bbbb... + 7 = 10)
delete from results;
select pg_temp.q(13);
do $$ begin
  if (select reason from results) <> 'auto-send limit reached (10 an hour)' then raise exception 'global rate limit not applied'; end if;
end $$;

-- Someone else's contact can't be used.
do $$ begin
  begin
    perform public.tb_queue_send(gen_random_uuid(), '22222222-2222-2222-2222-222222222222',
      'bbbbbbbb-0000-0000-0000-000000000001', 'enc', 1::smallint, 'x', false);
    raise exception 'queued a send to another owner''s contact';
  exception when sqlstate 'P0002' then null; end;
end $$;

-- Kill switch: auto off, everything pending/approved rejected, sent stays sent.
do $$ declare n int; begin
  n := public.tb_kill_switch('11111111-1111-1111-1111-111111111111');
  if n <> (select count(*) from public.outbox where reason = 'kill switch') then raise exception 'kill count wrong'; end if;
  if exists (select 1 from public.outbox where status in ('pending', 'approved')) then raise exception 'kill switch left sends open'; end if;
  if (select count(*) from public.outbox where status = 'sent') <> 7 then raise exception 'kill switch touched sent texts'; end if;
  if (select auto_send_until from public.send_settings) is not null then raise exception 'auto-send still on'; end if;
end $$;
reset role;

-- The owner can read the send log, but not the push token or the read context, and can't write any of it.
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
do $$ begin
  if (select count(*) from public.outbox) = 0 then raise exception 'owner should see the send log'; end if;
  begin
    perform 1 from public.send_settings;
    raise exception 'authenticated can read send_settings (push token)';
  exception when insufficient_privilege then null; end;
  begin
    update public.outbox set status = 'approved';
    raise exception 'authenticated can approve sends';
  exception when insufficient_privilege then null; end;
  begin
    perform public.tb_queue_send(gen_random_uuid(), '11111111-1111-1111-1111-111111111111',
      'bbbbbbbb-0000-0000-0000-000000000001', 'enc', 1::smallint, 'x', false);
    raise exception 'authenticated can call tb_queue_send';
  exception when insufficient_privilege then null; end;
  begin
    perform public.tb_kill_switch('11111111-1111-1111-1111-111111111111');
    raise exception 'authenticated can call tb_kill_switch';
  exception when insufficient_privilege then null; end;
end $$;
set request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';
do $$ begin
  if (select count(*) from public.outbox) <> 0 then raise exception 'RLS leak: outbox'; end if;
end $$;
reset role;

-- Turning sync off for a person deletes their send history too.
set role service_role;
delete from public.contacts where id = 'bbbbbbbb-0000-0000-0000-000000000001';
do $$ begin
  if exists (select 1 from public.outbox where contact_id = 'bbbbbbbb-0000-0000-0000-000000000001') then
    raise exception 'outbox survived contact delete';
  end if;
end $$;
reset role;

\o
\echo 'ALL SENDING CHECKS PASSED'
