#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Lock the @confluence.test seed accounts on the LINKED production
# Supabase project.
#
# Why: the local seed passwords (Alex123! and so on) are published in
# this public repository, and an earlier script set the same passwords
# on production, where alex@confluence.test is an admin. Anyone reading
# the repo could sign in to the live site as an administrator.
#
# What it does, only to addresses ending in @confluence.test:
#   1. Demotes every such account to a normal user.
#   2. Replaces each password with a long random one that is never
#      printed, stored or committed. Nobody, including you, will know it.
#   3. Signs those accounts out everywhere (deletes their sessions and
#      refresh tokens). Access tokens already issued stay valid until they
#      expire (one hour by default), but admin checks read the profile
#      row, so the demotion applies to them immediately.
# Then it prints, read-only, every remaining admin and the admin actions
# logged in the last 60 days, so you can check whether the hole was used.
#
# Real accounts are never modified: every write is guarded by
# email LIKE '%@confluence.test'.
#
# Usage: ./scripts/lock-prod-demo-accounts.sh [--dry-run]
# ─────────────────────────────────────────────────────────────
set -euo pipefail

PROD_REF="wiplvypadgnauwwpxcxi"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

# Writes are skipped in a dry run; reads always run so you can see the state.
run_write() {
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "  [dry-run] would run: $(echo "$1" | sed -E "s/crypt\('[^']*'/crypt('<random>'/" | tr -s ' \n' ' ' | cut -c1-160)"
    return 0
  fi
  supabase db query --linked "$1" 2>&1 | grep -vE "^WARN|new version|recommend|Initialising|^$" || true
}
run_read() {
  supabase db query --linked "$1" 2>&1 | grep -vE "^WARN|new version|recommend|Initialising|^$" || true
}

echo "═══════════════════════════════════════════════"
echo "  Lock @confluence.test accounts on production"
[[ $DRY_RUN -eq 1 ]] && echo "  (DRY RUN: nothing will change)"
echo "═══════════════════════════════════════════════"

LINKED_REF=$(supabase projects list 2>/dev/null \
  | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' \
  | grep -o "$PROD_REF" | head -1 || true)
if [[ "$LINKED_REF" != "$PROD_REF" ]]; then
  echo "  Refusing: the linked project could not be confirmed as $PROD_REF."
  echo "  Run 'supabase link --project-ref $PROD_REF' first."
  exit 1
fi

if [[ $DRY_RUN -eq 0 ]]; then
  read -r -p "  This changes production. Type LOCK to continue: " answer
  [[ "$answer" == "LOCK" ]] || { echo "  Cancelled."; exit 1; }
fi

echo ""
echo "  ── Accounts this will touch ──"
run_read "SELECT u.email, p.user_type
            FROM auth.users u LEFT JOIN public.profiles p ON p.id = u.id
           WHERE u.email LIKE '%@confluence.test'
           ORDER BY u.email;"

echo ""
echo "  ── 1. Demoting to normal users ──"
run_write "UPDATE public.profiles p
              SET user_type = 'user'
             FROM auth.users u
            WHERE p.id = u.id
              AND u.email LIKE '%@confluence.test'
              AND p.user_type <> 'user';"

echo ""
echo "  ── 2. Replacing passwords with random ones (never shown) ──"
run_write "CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;"
for email in $(run_read "SELECT email FROM auth.users WHERE email LIKE '%@confluence.test';" \
                 | grep -oE '[A-Za-z0-9._%+-]+@confluence\.test' | sort -u); do
  # 48 random bytes, base64 without characters that could break the SQL string.
  pw=$(openssl rand -base64 48 | tr -d "\n'\\\\")
  echo "  $email"
  run_write "UPDATE auth.users
                SET encrypted_password = extensions.crypt('${pw}', extensions.gen_salt('bf')),
                    updated_at = now()
              WHERE email = '${email}'
                AND email LIKE '%@confluence.test';"
  unset pw
done

echo ""
echo "  ── 3. Signing them out everywhere ──"
run_write "DELETE FROM auth.refresh_tokens
            WHERE user_id IN (SELECT id::text FROM auth.users WHERE email LIKE '%@confluence.test');"
run_write "DELETE FROM auth.sessions
            WHERE user_id IN (SELECT id FROM auth.users WHERE email LIKE '%@confluence.test');"

echo ""
echo "  ── Check: remaining admins (should be only accounts you recognise) ──"
run_read "SELECT u.email, u.last_sign_in_at
            FROM public.profiles p JOIN auth.users u ON u.id = p.id
           WHERE p.user_type = 'admin'
           ORDER BY u.email;"

echo ""
echo "  ── Check: admin actions in the last 60 days ──"
run_read "SELECT a.created_at, u.email AS by_account, a.action, a.item_title, a.details
            FROM public.activity_log a JOIN auth.users u ON u.id = a.inviter_id
           WHERE a.action IN ('user_banned','user_unbanned','tier_changed','user_promoted','user_deleted')
             AND a.created_at > now() - interval '60 days'
           ORDER BY a.created_at DESC
           LIMIT 50;"

echo ""
echo "  ── Check: last sign-ins of the locked accounts ──"
run_read "SELECT email, last_sign_in_at
            FROM auth.users
           WHERE email LIKE '%@confluence.test'
           ORDER BY last_sign_in_at DESC NULLS LAST;"

echo ""
[[ $DRY_RUN -eq 1 ]] && echo "  Dry run finished. Nothing was changed." \
                     || echo "  Done. The @confluence.test accounts are locked and no longer admins."
