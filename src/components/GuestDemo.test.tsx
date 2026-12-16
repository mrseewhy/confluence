import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

// ── Mocks ─────────────────────────────────────────────────────
const signInAsGuest = vi.fn()
const signOut = vi.fn().mockResolvedValue(undefined)
const mockAuth = { isGuest: false, signInAsGuest, signOut, profile: { id: 'u1' } as { id: string } | null }
vi.mock('@/context/auth', () => ({ useAuth: () => mockAuth }))

import { TryDemoButton } from './TryDemoButton'
import { GuestBanner } from './GuestBanner'

function renderWithRouter(ui: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={ui} />
        <Route path="/dashboard" element={<p>dashboard page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  signInAsGuest.mockReset()
  mockAuth.isGuest = false
})

describe('TryDemoButton', () => {
  it('starts a guest session and opens the dashboard', async () => {
    signInAsGuest.mockResolvedValue({ id: 'g1' })
    renderWithRouter(<TryDemoButton />)
    fireEvent.click(screen.getByRole('button', { name: /try the demo/i }))
    expect(screen.getByRole('button', { name: /setting up/i })).toBeDisabled()
    await waitFor(() => expect(screen.getByText('dashboard page')).toBeInTheDocument())
    expect(signInAsGuest).toHaveBeenCalledOnce()
  })

  it('stays on the page and explains when the demo cannot start', async () => {
    signInAsGuest.mockRejectedValue(new Error('Anonymous sign-ins are disabled'))
    renderWithRouter(<TryDemoButton />)
    fireEvent.click(screen.getByRole('button', { name: /try the demo/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Anonymous sign-ins are disabled')
    expect(screen.getByRole('button', { name: /try the demo/i })).toBeEnabled()
    expect(screen.queryByText('dashboard page')).not.toBeInTheDocument()
  })
})

describe('GuestBanner', () => {
  it('is hidden for normal accounts', () => {
    renderWithRouter(<GuestBanner />)
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
  })

  it('tells guests what is turned off and links to sign-up', () => {
    mockAuth.isGuest = true
    renderWithRouter(<GuestBanner />)
    const banner = screen.getByRole('note')
    expect(banner).toHaveTextContent(/deleted after 24 hours/i)
    expect(banner).toHaveTextContent(/sharing, uploads and public notes are turned off/i)
    expect(screen.getByRole('link', { name: /create a free account/i })).toHaveAttribute('href', '/signup')
  })
})
