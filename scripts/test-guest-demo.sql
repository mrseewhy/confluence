-- Verify guest (anonymous) demo accounts: sample workspace, restrictions,
-- and cleanup. Run against a disposable local database:
--   docker exec -i supabase_db_confluence_2 psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < scripts/test-guest-demo.sql
-- Everything rolls back, even on success.
\set ON_ERROR_STOP on
begin;

insert into auth.users (id, email, raw_user_meta_data, is_anonymous)
values ('9a000000-0000-0000-0000-000000000001', 'host@guesttest.invalid', '{"full_name":"Host User"}', false),
       ('9a000000-0000-0000-0000-000000000002', null, '{}', true);

do $$ begin
  if (select count(*) from public.notes where owner_id = '9a000000-0000-0000-0000-000000000002' and visibility = 'private') <> 3 then
    raise exception 'guest should start with 3 private sample notes';
  end if;
  if (select visibility from public.folders where owner_id = '9a000000-0000-0000-0000-000000000002' and slug = 'general') <> 'private' then
    raise exception 'guest general folder should be private';
  end if;
  if (select visibility from public.folders where owner_id = '9a000000-0000-0000-0000-000000000001' and slug = 'general') <> 'public' then
    raise exception 'normal users keep a public general folder';
  end if;
end $$;

-- Host creates a public note for the guest to try commenting on.
insert into public.notes (folder_id, owner_id, title, slug, visibility)
select id, owner_id, 'Host public', 'host-public', 'public'
  from public.folders where owner_id = '9a000000-0000-0000-0000-000000000001' and slug = 'general';

set local role authenticated;
select set_config('request.jwt.claim.sub', '9a000000-0000-0000-0000-000000000002', true);
select set_config('request.jwt.claims', '{"sub":"9a000000-0000-0000-0000-000000000002","role":"authenticated","is_anonymous":true}', true);

-- Each statement below must be refused; a success fails the test.
create or replace function pg_temp.expect_denied(label text, stmt text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when insufficient_privilege then
    return;
  end;
  raise exception 'guest was allowed to: %', label;
end $$;

select pg_temp.expect_denied('create a public note',
  $q$insert into public.notes (folder_id, owner_id, title, slug, visibility)
     select id, auth.uid(), 'x', 'x-pub', 'public' from public.folders where owner_id = auth.uid() and slug = 'general'$q$);
select pg_temp.expect_denied('make a note public',
  $q$update public.notes set visibility = 'public' where owner_id = auth.uid() and slug = 'start-here'$q$);
select pg_temp.expect_denied('create a public folder',
  $q$insert into public.folders (owner_id, title, slug, visibility) values (auth.uid(), 'x', 'x-pub', 'public')$q$);
select pg_temp.expect_denied('share a note',
  $q$insert into public.collaborators (inviter_id, invitee_email, note_id, access_level)
     select auth.uid(), 'someone@example.com', id, 'editor' from public.notes where owner_id = auth.uid() limit 1$q$);
select pg_temp.expect_denied('comment on someone else''s note',
  $q$insert into public.note_comments (note_id, author_id, body)
     select id, auth.uid(), 'spam' from public.notes where slug = 'host-public'$q$);
select pg_temp.expect_denied('upload a file',
  $q$insert into storage.objects (bucket_id, name, owner) values ('note-media', auth.uid()::text || '/a.png', auth.uid())$q$);
select pg_temp.expect_denied('run the cleanup',
  $q$select public.purge_stale_guests()$q$);

-- Allowed: private notes and comments on their own notes.
insert into public.notes (folder_id, owner_id, title, slug, visibility)
select id, auth.uid(), 'Mine', 'mine', 'private' from public.folders where owner_id = auth.uid() and slug = 'general';
insert into public.note_comments (note_id, author_id, body)
select id, auth.uid(), 'note to self' from public.notes where owner_id = auth.uid() and slug = 'start-here';

reset role;

-- Cleanup removes guests older than 24 hours with everything they own.
update auth.users set created_at = now() - interval '25 hours' where id = '9a000000-0000-0000-0000-000000000002';
do $$ begin
  perform public.purge_stale_guests();
  if exists (select 1 from public.notes where owner_id = '9a000000-0000-0000-0000-000000000002') then
    raise exception 'stale guest notes were not removed';
  end if;
  if not exists (select 1 from auth.users where id = '9a000000-0000-0000-0000-000000000001') then
    raise exception 'cleanup removed a normal user';
  end if;
end $$;

\echo 'guest demo checks passed'
rollback;
