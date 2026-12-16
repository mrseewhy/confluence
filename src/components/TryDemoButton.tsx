import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '@/context/auth'
import { Button } from '@/components/ui'

/**
 * Starts a private demo workspace with sample notes (Supabase anonymous
 * sign-in). No account, no shared password; deleted after 24 hours.
 */
export function TryDemoButton({ size = 'lg', fullWidth = false, style }: {
  size?: 'sm' | 'md' | 'lg'
  fullWidth?: boolean
  style?: React.CSSProperties
}) {
  const { signInAsGuest } = useAuth()
  const navigate = useNavigate()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const start = async () => {
    setLoading(true)
    setError('')
    try {
      await signInAsGuest()
      navigate('/dashboard')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The demo could not start. Please try again.')
      setLoading(false)
    }
  }

  return (
    <div style={{ display: fullWidth ? 'block' : 'inline-block' }}>
      <Button type="button" variant="secondary" size={size} fullWidth={fullWidth} onClick={start} disabled={loading} style={style}>
        {loading ? 'Setting up your demo…' : 'Try the demo, no sign-up'}
      </Button>
      {error && (
        <p role="alert" style={{ margin: 'var(--space-2) 0 0', fontSize: 'var(--font-size-sm)', color: 'var(--color-danger, #dc2626)' }}>
          {error}
        </p>
      )}
    </div>
  )
}
