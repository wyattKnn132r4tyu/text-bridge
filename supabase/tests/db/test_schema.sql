-- Run after stub_supabase.sql + the migration. Any failed check raises and
-- psql (with ON_ERROR_STOP) exits non-zero.
\set ON_ERROR_STOP on

insert into auth.users values
  ('11111111-1111-1111-1111-111111111111'),
  ('22222222-2222-2222-2222-222222222222');

-- Service role writes (what the ingest function does).
set role service_role;
insert into public.contacts (id, owner_id, phone_hash, hash_version, phone_enc, name_enc, key_version) values
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', repeat('a', 64), 1, 'enc', 'enc', 1),
  ('aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', repeat('b', 64), 1, 'enc', null, 1);
insert into public.messages (owner_id, contact_id, device_msg_id, direction, body_enc, key_version, sent_at) values
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001', 'sms:1', 'in',  'x', 1, now()),
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001', 'sms:2', 'out', 'x', 1, now()),
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002', 'sms:3', 'in',  'x', 1, now());

-- Duplicate upload is ignored, not doubled.
insert into public.messages (owner_id, contact_id, device_msg_id, direction, body_enc, key_version, sent_at)
values ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001', 'sms:1', 'in', 'x', 1, now())
on conflict (owner_id, device_msg_id) do nothing;
do $$ begin
  if (select count(*) from public.messages) <> 3 then raise exception 'dedupe failed'; end if;
end $$;

-- Bad data is refused by constraints.
do $$ begin
  begin
    insert into public.contacts (owner_id, phone_hash, hash_version, phone_enc, key_version)
    values ('11111111-1111-1111-1111-111111111111', 'NOT-A-HASH', 1, 'x', 1);
    raise exception 'bad phone_hash accepted';
  exception when check_violation then null; end;
  begin
    insert into public.messages (owner_id, contact_id, device_msg_id, direction, body_enc, key_version, sent_at)
    values ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001', 'sms:9', 'sideways', 'x', 1, now());
    raise exception 'bad direction accepted';
  exception when check_violation then null; end;
end $$;
reset role;

-- Owner can read their rows through RLS, including the summary view.
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
do $$ begin
  if (select count(*) from public.messages) <> 3 then raise exception 'owner should see 3 messages'; end if;
  if (select message_count from public.contact_summary where id = 'aaaaaaaa-0000-0000-0000-000000000001') <> 2 then
    raise exception 'summary count wrong';
  end if;
end $$;

-- ...but cannot write anything, even their own rows.
do $$ begin
  begin
    delete from public.messages;
    raise exception 'authenticated user was able to delete';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.contacts (owner_id, phone_hash, hash_version, phone_enc, key_version)
    values ('11111111-1111-1111-1111-111111111111', repeat('c', 64), 1, 'x', 1);
    raise exception 'authenticated user was able to insert';
  exception when insufficient_privilege then null; end;
end $$;

-- A different signed-in account sees nothing.
set request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';
do $$ begin
  if (select count(*) from public.messages) <> 0 then raise exception 'RLS leak: messages'; end if;
  if (select count(*) from public.contacts) <> 0 then raise exception 'RLS leak: contacts'; end if;
  if (select count(*) from public.contact_summary) <> 0 then raise exception 'RLS leak: summary view'; end if;
end $$;
reset role;

-- Anonymous gets nothing at all.
set role anon;
do $$ begin
  begin
    perform 1 from public.messages;
    raise exception 'anon can read messages';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Turning sync off: one DELETE of the contact takes their messages with it,
-- atomically, and leaves everyone else alone.
set role service_role;
delete from public.contacts where phone_hash = repeat('a', 64);
do $$ begin
  if exists (select 1 from public.messages where contact_id = 'aaaaaaaa-0000-0000-0000-000000000001') then
    raise exception 'messages survived contact delete';
  end if;
  if (select count(*) from public.messages) <> 1 then raise exception 'wrong contact''s messages deleted'; end if;
end $$;
reset role;

\echo 'ALL DATABASE CHECKS PASSED'
