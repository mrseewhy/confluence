-- ═════════════════════════════════════════════════════════════
-- NOTE BLOCKS: PUBLIC NOTES ARE READABLE WHEN SIGNED IN TOO
-- ═════════════════════════════════════════════════════════════
-- A signed-in user could open someone else's public note but saw
-- "This note has no content blocks": the public blocks policy was
-- granted to anon only, and the authenticated policy covered just
-- the owner and directly invited collaborators.
--
-- This grants signed-in users the same read access to public note
-- blocks that signed-out visitors already have. It deliberately does
-- not reuse has_access_to_note(): that function also returns true for
-- a PRIVATE note inside a public folder, which would expose its text.

drop policy if exists "Public note blocks are readable when signed in" on public.note_blocks;
create policy "Public note blocks are readable when signed in"
  on public.note_blocks for select to authenticated
  using (
    note_id in (select id from public.notes where visibility = 'public'::public.visibility_type)
  );
