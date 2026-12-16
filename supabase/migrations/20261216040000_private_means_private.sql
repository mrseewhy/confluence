-- ═════════════════════════════════════════════════════════════
-- A PUBLIC FOLDER NO LONGER EXPOSES WHAT IS PRIVATE INSIDE IT
-- ═════════════════════════════════════════════════════════════
-- has_access_to_note() fell back to has_access_to_folder() for the
-- note's folder, and has_access_to_folder() returned true for any
-- PUBLIC folder (or any folder with a public ancestor). So a private
-- note in a public folder, or a private subfolder of a public one,
-- was readable by every signed-in user: the note row (title,
-- description), its comments (read and post), its private images,
-- search results and the version/recent RPCs, all of which call
-- has_access_to_note(). Signed-out visitors were correctly kept out,
-- because the anon policies check the item's own visibility.
--
-- Now an item's own visibility decides public access. The folder
-- hierarchy only passes down INVITATIONS: being invited to a folder
-- still grants access to everything inside it, as before.

-- True if the user is invited to this folder or any folder above it.
create or replace function public.is_invited_to_folder_tree(folder_uuid uuid, user_uuid uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  user_email text;
  current_id uuid := folder_uuid;
  depth int := 0;
begin
  if folder_uuid is null or user_uuid is null then
    return false;
  end if;

  select email into user_email from auth.users where id = user_uuid;
  if user_email is null then
    return false;
  end if;

  -- Walk up the tree. The depth cap guards against a parent_id cycle.
  while current_id is not null and depth < 64 loop
    if exists (
      select 1 from public.collaborators
      where folder_id = current_id and invitee_email = user_email
    ) then
      return true;
    end if;
    select parent_id into current_id from public.folders where id = current_id;
    depth := depth + 1;
  end loop;

  return false;
end;
$$;

revoke all on function public.is_invited_to_folder_tree(uuid, uuid) from public, anon;
grant execute on function public.is_invited_to_folder_tree(uuid, uuid) to authenticated, service_role;

create or replace function public.has_access_to_folder(folder_uuid uuid, user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  folder_owner_id uuid;
  folder_visibility public.visibility_type;
begin
  -- 1. Admin access
  if exists (select 1 from public.profiles where id = user_uuid and user_type = 'admin') then
    return true;
  end if;

  select owner_id, visibility into folder_owner_id, folder_visibility
  from public.folders where id = folder_uuid;

  -- 2. Owner access
  if folder_owner_id = user_uuid then
    return true;
  end if;

  -- 3. This folder is itself public (a public PARENT is not enough)
  if folder_visibility = 'public' then
    return true;
  end if;

  -- 4. Invited to this folder or one above it
  return public.is_invited_to_folder_tree(folder_uuid, user_uuid);
end;
$$;

create or replace function public.has_access_to_note(note_uuid uuid, user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  note_owner_id uuid;
  note_visibility public.visibility_type;
  note_folder_id uuid;
  user_email text;
begin
  -- 1. Admin access
  if exists (select 1 from public.profiles where id = user_uuid and user_type = 'admin') then
    return true;
  end if;

  select owner_id, visibility, folder_id into note_owner_id, note_visibility, note_folder_id
  from public.notes where id = note_uuid;

  -- 2. Owner access
  if note_owner_id = user_uuid then
    return true;
  end if;

  -- 3. The note itself is public (a public folder is not enough)
  if note_visibility = 'public' then
    return true;
  end if;

  -- 4. Invited to the note directly
  select email into user_email from auth.users where id = user_uuid;
  if user_email is not null and exists (
    select 1 from public.collaborators
    where note_id = note_uuid and invitee_email = user_email
  ) then
    return true;
  end if;

  -- 5. Invited to its folder or one above it
  return public.is_invited_to_folder_tree(note_folder_id, user_uuid);
end;
$$;

-- Blocks: now that has_access_to_note() respects private notes, read
-- access to blocks can follow it exactly. This also lets people invited
-- to a FOLDER read the notes in it (the old policy only knew direct note
-- invites, so a shared folder showed its notes with no content).
drop policy if exists "Blocks are readable when the note is" on public.note_blocks;
create policy "Blocks are readable when the note is"
  on public.note_blocks for select to authenticated
  using (public.has_access_to_note(note_id, auth.uid()));
