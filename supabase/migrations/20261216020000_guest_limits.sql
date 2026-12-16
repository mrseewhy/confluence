-- Size limits for guest (anonymous) demo accounts, so a scripted visitor
-- cannot fill the database before the 24-hour cleanup runs.
--   - at most 50 notes and 50 folders per guest
--   - at most 200 blocks per note, 20,000 characters per block
-- Triggers rather than RLS policies, because note blocks are also written
-- by the security-definer replace_note_blocks* functions, which bypass RLS.

create or replace function public.owner_is_guest(p_owner uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select coalesce((select is_anonymous from auth.users where id = p_owner), false);
$$;
revoke all on function public.owner_is_guest(uuid) from public, anon, authenticated;

create or replace function public.enforce_guest_limits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
begin
  if tg_table_name = 'note_blocks' then
    select owner_id into v_owner from public.notes where id = new.note_id;
    if public.owner_is_guest(v_owner) then
      if length(new.content) > 20000 then
        raise exception 'Demo notes are limited to 20,000 characters per block' using errcode = '54000';
      end if;
      if tg_op = 'INSERT' and (select count(*) from public.note_blocks where note_id = new.note_id) >= 200 then
        raise exception 'Demo notes are limited to 200 blocks' using errcode = '54000';
      end if;
    end if;
  elsif tg_table_name = 'notes' then
    if public.owner_is_guest(new.owner_id)
       and (select count(*) from public.notes where owner_id = new.owner_id) >= 50 then
      raise exception 'Demo workspaces are limited to 50 notes' using errcode = '54000';
    end if;
  elsif tg_table_name = 'folders' then
    if public.owner_is_guest(new.owner_id)
       and (select count(*) from public.folders where owner_id = new.owner_id) >= 50 then
      raise exception 'Demo workspaces are limited to 50 folders' using errcode = '54000';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.enforce_guest_limits() from public, anon, authenticated;

drop trigger if exists enforce_guest_limits on public.note_blocks;
create trigger enforce_guest_limits before insert or update on public.note_blocks
  for each row execute function public.enforce_guest_limits();

drop trigger if exists enforce_guest_limits on public.notes;
create trigger enforce_guest_limits before insert on public.notes
  for each row execute function public.enforce_guest_limits();

drop trigger if exists enforce_guest_limits on public.folders;
create trigger enforce_guest_limits before insert on public.folders
  for each row execute function public.enforce_guest_limits();
