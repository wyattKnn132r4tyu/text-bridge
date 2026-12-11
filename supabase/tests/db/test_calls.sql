-- Run after stub_supabase.sql, both migrations and test_schema.sql.
\set ON_ERROR_STOP on

set role service_role;
insert into public.calls (id, owner_id, contact_id, caller_hash, hash_version, caller_enc, call_sid, handled_by, started_at, duration_s, key_version)
values
  ('cccccccc-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002',
   repeat('b', 64), 1, 'enc', 'CA1', 'ai', now(), 60, 1),
  ('cccccccc-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', null,
   repeat('c', 64), 1, 'enc', 'CA2', 'voicemail', now(), 20, 1),
  ('cccccccc-0000-0000-0000-000000000003', '22222222-2222-2222-2222-222222222222', null,
   null, null, null, 'CA3', 'ai', now(), 5, 1);

-- Same Twilio call twice is refused.
do $$ begin
  begin
    insert into public.calls (owner_id, call_sid, handled_by, started_at, duration_s, key_version)
    values ('11111111-1111-1111-1111-111111111111', 'CA1', 'ai', now(), 1, 1);
    raise exception 'duplicate call_sid accepted';
  exception when unique_violation then null; end;
  begin
    insert into public.calls (owner_id, call_sid, handled_by, started_at, duration_s, key_version)
    values ('11111111-1111-1111-1111-111111111111', 'CA9', 'robot', now(), 1, 1);
    raise exception 'bad handled_by accepted';
  exception when check_violation then null; end;
end $$;
reset role;

-- RLS: owner sees only their own calls, and can't write.
set role authenticated;
do $$ begin perform set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false); end $$;
do $$ begin
  if (select count(*) from public.calls) <> 2 then raise exception 'owner should see exactly 2 calls'; end if;
  begin
    insert into public.calls (owner_id, call_sid, handled_by, started_at, duration_s, key_version)
    values ('11111111-1111-1111-1111-111111111111', 'CAx', 'ai', now(), 1, 1);
    raise exception 'authenticated insert allowed';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

set role anon;
do $$ begin
  begin
    perform 1 from public.calls;
    raise exception 'anon can read calls';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Turning sync off for a person deletes their calls too.
delete from public.contacts where id = 'aaaaaaaa-0000-0000-0000-000000000002';
do $$ begin
  if exists (select 1 from public.calls where id = 'cccccccc-0000-0000-0000-000000000001') then
    raise exception 'calls not cascade-deleted with the contact';
  end if;
  if not exists (select 1 from public.calls where id = 'cccccccc-0000-0000-0000-000000000002') then
    raise exception 'unrelated call was deleted';
  end if;
end $$;
