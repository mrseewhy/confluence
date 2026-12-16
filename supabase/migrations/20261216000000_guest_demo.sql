-- Guest demo workspaces.
--
-- "Try the demo" signs a visitor in with Supabase anonymous sign-in. Each
-- visitor gets their own private workspace with sample notes, so nobody
-- shares a password and nobody sees anyone else's demo.
--
-- A guest is a real authenticated user, so every existing row-level rule
-- already applies. On top of those, guests may NOT:
--   - make a folder or note public (no spam on the public pages),
--   - share anything (collaborators rows feed the invite emails),
--   - comment on notes they do not own,
--   - upload files.
-- These are RESTRICTIVE policies: they are ANDed with the existing
-- permissive ones, so they can only take access away, never grant it.
--
-- Guest accounts and everything they own are deleted after 24 hours.

-- ── Who is a guest ───────────────────────────────────────────
-- Read from auth.users rather than trusting a JWT claim alone.
create or replace function public.is_guest()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select coalesce(
    (select u.is_anonymous from auth.users u where u.id = auth.uid()),
    false
  );
$$;

revoke all on function public.is_guest() from public;
grant execute on function public.is_guest() to anon, authenticated, service_role;

-- ── Sample workspace ─────────────────────────────────────────
create or replace function public.seed_guest_workspace(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  f_general uuid;
  n_start uuid;
  n_merge uuid;
  n_code uuid;
begin
  select id into f_general
    from public.folders
   where owner_id = p_user and parent_id is null and slug = 'general';

  insert into public.notes (folder_id, owner_id, title, description, slug, visibility, sort_order)
  values (f_general, p_user, 'Start here', 'What to try in this demo.', 'start-here', 'private', 0)
  returning id into n_start;

  insert into public.notes (folder_id, owner_id, title, description, slug, visibility, sort_order)
  values (f_general, p_user, 'Edit me in two tabs', 'See two edits to the same paragraph merge.', 'edit-me-in-two-tabs', 'private', 1)
  returning id into n_merge;

  insert into public.notes (folder_id, owner_id, title, description, slug, visibility, sort_order)
  values (f_general, p_user, 'Blocks, history and export', 'Code, headings, versions and export.', 'blocks-history-and-export', 'private', 2)
  returning id into n_code;

  insert into public.note_blocks (note_id, type, content, order_index, metadata) values
    (n_start, 'heading', 'This is your own demo workspace', 0, '{"level":"h2"}'),
    (n_start, 'text', E'Nobody else can see it, and it is deleted after 24 hours. Edit, move or delete anything.\n\nThings worth trying:\n\n- **Open "Edit me in two tabs"** in two browser tabs and change the same paragraph in both. The second save merges both edits instead of overwriting the first.\n- **Go offline** (turn off Wi-Fi or use your browser''s dev tools), keep typing and save. The change is queued and syncs when you are back online.\n- **Drag notes and folders** to reorder them, and nest folders inside each other.\n- **Search** across every note from the top bar.\n- **Look at the version history** of a note and compare two versions.', 1, '{}'),
    (n_start, 'text', E'Sharing, uploads and public notes are turned off for demo accounts. Create a free account to try them.', 2, '{}');

  insert into public.note_blocks (note_id, type, content, order_index, metadata) values
    (n_merge, 'heading', 'Two people, one paragraph', 0, '{"level":"h2"}'),
    (n_merge, 'text', 'The quick brown fox jumps over the lazy dog. The meeting moved to Thursday at 10.', 1, '{}'),
    (n_merge, 'text', E'Open this note in a second tab. In one tab, change "quick" to "very quick". In the other, change "10" to "11". Save both: you get both changes.\n\nNow change the same word differently in each tab. That is a real conflict, and the editor asks which version to keep instead of guessing.', 2, '{}');

  insert into public.note_blocks (note_id, type, content, order_index, metadata) values
    (n_code, 'heading', 'Blocks', 0, '{"level":"h2"}'),
    (n_code, 'text', 'Notes are made of blocks: text with Markdown, headings, code, images and video. Add one with the buttons under the last block.', 1, '{}'),
    (n_code, 'code', E'// The three-way merge behind "Edit me in two tabs"\nconst merged = mergeText(base, mine, theirs)\nif (merged.conflicts.length === 0) save(merged.text)\nelse askWhichToKeep(merged.conflicts)', 2, '{"language":"typescript"}'),
    (n_code, 'heading', 'History and export', 3, '{"level":"h2"}'),
    (n_code, 'text', 'Every save keeps a version you can compare or restore. Export any note as Markdown, HTML or JSON from its menu.', 4, '{}');
end;
$$;

revoke all on function public.seed_guest_workspace(uuid) from public, anon, authenticated;

-- ── Sign-up trigger: guests get a guest profile and the sample workspace ──
-- Same as 20261029070000 for normal users.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  new_profile_id uuid;
  base_username text;
  final_username text;
  suffix int := 0;
begin
  new_profile_id := new.id;

  if coalesce(new.is_anonymous, false) then
    insert into public.profiles (id, full_name, username, avatar_url, user_type)
    values (new_profile_id, 'Guest', 'guest-' || replace(new.id::text, '-', ''), null, 'user');

    insert into public.folders (owner_id, parent_id, title, description, slug, visibility)
    values (new_profile_id, null, 'general', 'Default folder for all notes and subfolders.', 'general', 'private');

    perform public.seed_guest_workspace(new_profile_id);
    return new;
  end if;

  base_username := regexp_replace(
    lower(coalesce(new.raw_user_meta_data->>'full_name', new.email, 'user')),
    '[^a-z0-9]+',
    '-',
    'g'
  );
  base_username := trim(both '-' from base_username);
  if base_username = '' then
    base_username := 'user';
  end if;

  final_username := base_username;
  while exists (select 1 from public.profiles where username = final_username) loop
    suffix := suffix + 1;
    final_username := base_username || '-' || suffix;
  end loop;

  insert into public.profiles (id, full_name, username, avatar_url, user_type)
  values (
    new_profile_id,
    coalesce(new.raw_user_meta_data->>'full_name', new.email, 'User'),
    final_username,
    new.raw_user_meta_data->>'avatar_url',
    'user'
  );

  insert into public.folders (owner_id, parent_id, title, description, slug, visibility)
  values (new_profile_id, null, 'general', 'Default folder for all notes and subfolders.', 'general', 'public');

  return new;
end;
$$;

-- ── What guests may not do ───────────────────────────────────
drop policy if exists "Guests keep folders private" on public.folders;
create policy "Guests keep folders private" on public.folders
  as restrictive for insert to authenticated
  with check (not public.is_guest() or visibility = 'private');

drop policy if exists "Guests keep folders private on update" on public.folders;
create policy "Guests keep folders private on update" on public.folders
  as restrictive for update to authenticated
  with check (not public.is_guest() or visibility = 'private');

drop policy if exists "Guests keep notes private" on public.notes;
create policy "Guests keep notes private" on public.notes
  as restrictive for insert to authenticated
  with check (not public.is_guest() or visibility = 'private');

drop policy if exists "Guests keep notes private on update" on public.notes;
create policy "Guests keep notes private on update" on public.notes
  as restrictive for update to authenticated
  with check (not public.is_guest() or visibility = 'private');

drop policy if exists "Guests cannot share" on public.collaborators;
create policy "Guests cannot share" on public.collaborators
  as restrictive for insert to authenticated
  with check (not public.is_guest());

drop policy if exists "Guests comment only on their own notes" on public.note_comments;
create policy "Guests comment only on their own notes" on public.note_comments
  as restrictive for insert to authenticated
  with check (
    not public.is_guest()
    or exists (select 1 from public.notes n where n.id = note_id and n.owner_id = auth.uid())
  );

drop policy if exists "Guests cannot upload" on storage.objects;
create policy "Guests cannot upload" on storage.objects
  as restrictive for insert to authenticated
  with check (not public.is_guest());

-- ── Cleanup ──────────────────────────────────────────────────
-- Deleting the auth user cascades to the profile and everything it owns.
create or replace function public.purge_stale_guests(p_older_than interval default interval '24 hours')
returns integer
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  n integer;
begin
  delete from auth.users
   where is_anonymous
     and created_at < now() - p_older_than;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.purge_stale_guests(interval) from public, anon, authenticated;
grant execute on function public.purge_stale_guests(interval) to service_role;

-- Run it hourly with pg_cron where available (it is on Supabase). Locally,
-- or if the extension cannot be created, say so instead of failing.
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname = 'purge-stale-guests';
  perform cron.schedule('purge-stale-guests', '17 * * * *', 'select public.purge_stale_guests()');
exception when others then
  raise notice 'pg_cron not available (%). Enable it in the Supabase dashboard, then run: select cron.schedule(''purge-stale-guests'', ''17 * * * *'', ''select public.purge_stale_guests()'');', sqlerrm;
end;
$$;
