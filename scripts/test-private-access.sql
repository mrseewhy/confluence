-- Verify that a public folder does not expose the private notes and
-- subfolders inside it, while folder invitations still cover their
-- contents. Run against a disposable local database:
--   docker exec -i supabase_db_confluence_2 psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < scripts/test-private-access.sql
-- Everything rolls back, even on success.
\set ON_ERROR_STOP on
begin;

-- owner, an unrelated signed-in reader, and someone invited to the folder
insert into auth.users (id, email, raw_user_meta_data) values
  ('9b000000-0000-0000-0000-000000000001', 'owner@privtest.invalid',   '{"full_name":"Owner"}'),
  ('9b000000-0000-0000-0000-000000000002', 'reader@privtest.invalid',  '{"full_name":"Reader"}'),
  ('9b000000-0000-0000-0000-000000000003', 'invitee@privtest.invalid', '{"full_name":"Invitee"}');

insert into public.folders (id, owner_id, title, slug, visibility) values
  ('9b100000-0000-0000-0000-000000000001', '9b000000-0000-0000-0000-000000000001', 'Public folder', 'pf', 'public');
insert into public.folders (id, owner_id, parent_id, title, slug, visibility) values
  ('9b100000-0000-0000-0000-000000000002', '9b000000-0000-0000-0000-000000000001', '9b100000-0000-0000-0000-000000000001', 'Private sub', 'sf', 'private');

insert into public.notes (id, owner_id, folder_id, title, slug, visibility) values
  ('9b200000-0000-0000-0000-000000000001', '9b000000-0000-0000-0000-000000000001', '9b100000-0000-0000-0000-000000000001', 'Private in public', 'priv', 'private'),
  ('9b200000-0000-0000-0000-000000000002', '9b000000-0000-0000-0000-000000000001', '9b100000-0000-0000-0000-000000000001', 'Public in public',  'pub',  'public'),
  ('9b200000-0000-0000-0000-000000000003', '9b000000-0000-0000-0000-000000000001', '9b100000-0000-0000-0000-000000000002', 'Private in sub',    'sub',  'private');

insert into public.note_blocks (note_id, type, content, order_index)
select id, 'text', 'text of ' || slug, 0 from public.notes where id::text like '9b2%';

insert into public.collaborators (inviter_id, invitee_email, folder_id) values
  ('9b000000-0000-0000-0000-000000000001', 'invitee@privtest.invalid', '9b100000-0000-0000-0000-000000000001');

-- ── An unrelated signed-in reader ────────────────────────────
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"9b000000-0000-0000-0000-000000000002","role":"authenticated"}', true);

do $$ begin
  if not exists (select 1 from public.notes where slug = 'pub' and owner_id = '9b000000-0000-0000-0000-000000000001') then
    raise exception 'reader should see the public note';
  end if;
  if not exists (select 1 from public.note_blocks where note_id = '9b200000-0000-0000-0000-000000000002') then
    raise exception 'reader should read the public note''s text';
  end if;
  if exists (select 1 from public.notes where id in ('9b200000-0000-0000-0000-000000000001', '9b200000-0000-0000-0000-000000000003')) then
    raise exception 'LEAK: reader can see a private note inside a public folder';
  end if;
  if exists (select 1 from public.note_blocks where note_id in ('9b200000-0000-0000-0000-000000000001', '9b200000-0000-0000-0000-000000000003')) then
    raise exception 'LEAK: reader can read a private note''s text';
  end if;
  if not exists (select 1 from public.folders where id = '9b100000-0000-0000-0000-000000000001') then
    raise exception 'reader should see the public folder';
  end if;
  if exists (select 1 from public.folders where id = '9b100000-0000-0000-0000-000000000002') then
    raise exception 'LEAK: reader can see a private subfolder of a public folder';
  end if;
  begin
    insert into public.note_comments (note_id, author_id, body)
    values ('9b200000-0000-0000-0000-000000000001', '9b000000-0000-0000-0000-000000000002', 'hi');
    raise exception 'LEAK: reader can comment on a private note';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ── Someone invited to the public folder ─────────────────────
select set_config('request.jwt.claims', '{"sub":"9b000000-0000-0000-0000-000000000003","role":"authenticated"}', true);

do $$ begin
  if (select count(*) from public.notes where id::text like '9b2%') <> 3 then
    raise exception 'folder invitee should see every note in the folder tree';
  end if;
  if (select count(*) from public.note_blocks where note_id::text like '9b2%') <> 3 then
    raise exception 'folder invitee should read every note''s text in the folder tree';
  end if;
  if not exists (select 1 from public.folders where id = '9b100000-0000-0000-0000-000000000002') then
    raise exception 'folder invitee should see the subfolder';
  end if;
end $$;

-- ── Signed out ───────────────────────────────────────────────
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);

do $$ begin
  if (select count(*) from public.notes where id::text like '9b2%') <> 1 then
    raise exception 'signed-out visitors should see only the public note';
  end if;
end $$;

reset role;
do $$ begin raise notice 'private access checks passed'; end $$;
rollback;
