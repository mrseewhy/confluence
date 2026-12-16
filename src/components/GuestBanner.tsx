import { Link } from 'react-router-dom'
import { useAuth } from '@/context/auth'

/** Shown inside the dashboard for demo (anonymous) accounts. */
export function GuestBanner() {
  const { isGuest, signOut } = useAuth()
  if (!isGuest) return null

  return (
    <div
      role="note"
      style={{
        marginBottom: 'var(--space-6)',
        padding: 'var(--space-4) var(--space-5)',
        borderRadius: 'var(--radius-lg)',
        border: '1px solid var(--color-accent-muted)',
        background: 'var(--color-accent-subtle)',
        fontSize: 'var(--font-size-sm)',
        lineHeight: 1.5,
      }}
    >
      <strong>This is a private demo workspace.</strong>{' '}
      Only you can see it, and it is deleted after 24 hours. Sharing, uploads and public notes are turned off.{' '}
      <Link to="/signup" onClick={() => { void signOut() }}>Create a free account</Link> to use everything.
    </div>
  )
}
