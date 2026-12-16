-- SECURITY FIX: users could make themselves admins.
--
-- "Users can update their own profile" allows any change to the caller's own
-- row, and nothing restricted the columns. Any signed-in user could call
--   update profiles set user_type = 'admin' where id = auth.uid()
-- through the public API, and likewise unban themselves or change their
-- subscription tier.
--
-- The app only ever lets users change their own full_name and avatar_url;
-- role, ban status and tier are changed by admins (admin/Users.tsx). This
-- trigger enforces that in the database: those columns can only be changed
-- by an admin, or by server-side code with no end-user session (migrations,
-- the service role, SQL run from the dashboard), where auth.uid() is null.

create or replace function public.protect_profile_privileges()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  caller uuid := auth.uid();
begin
  if caller is null then
    return new;
  end if;

  if new.user_type is distinct from old.user_type
     or new.is_banned is distinct from old.is_banned
     or new.subscription_tier is distinct from old.subscription_tier
     or new.id is distinct from old.id then
    if not exists (
      select 1 from public.profiles p
       where p.id = caller and p.user_type = 'admin' and not p.is_banned
    ) then
      raise exception 'Only an administrator can change role, ban status or plan'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.protect_profile_privileges() from public, anon, authenticated;

drop trigger if exists protect_profile_privileges on public.profiles;
create trigger protect_profile_privileges
  before update on public.profiles
  for each row execute function public.protect_profile_privileges();

-- Guests (anonymous demo accounts) may not push notes or folders into
-- someone else's account with "transfer ownership".
drop policy if exists "Guests cannot transfer notes" on public.notes;
create policy "Guests cannot transfer notes" on public.notes
  as restrictive for update to authenticated
  with check (not public.is_guest() or owner_id = auth.uid());

drop policy if exists "Guests cannot transfer folders" on public.folders;
create policy "Guests cannot transfer folders" on public.folders
  as restrictive for update to authenticated
  with check (not public.is_guest() or owner_id = auth.uid());
