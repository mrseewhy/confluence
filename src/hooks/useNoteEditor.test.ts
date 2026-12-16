import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useNoteEditor } from './useNoteEditor'

// ── Mock supabase ─────────────────────────────────────────────

function createSupabaseMock(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const defaultSingle = vi.fn(() =>
    Promise.resolve({ data: { id: 'new-note-id', slug: 'test-slug' }, error: null }),
  )
  const defaultSelect = vi.fn(() => ({ single: overrides.single ?? defaultSingle }))
  const defaultInsert = vi.fn(() => ({ select: defaultSelect }))
  const defaultEq = vi.fn(() => Promise.resolve({ error: null }))
  const defaultUpdate = vi.fn(() => ({ eq: defaultEq }))
  const defaultRpc = vi.fn(() => Promise.resolve({ data: true, error: null }))
  const defaultFrom = vi.fn(() => ({
    insert: overrides.insert ?? defaultInsert,
    update: overrides.update ?? defaultUpdate,
    rpc: overrides.rpc ?? defaultRpc,
  }))

  return {
    from: defaultFrom,
    rpc: defaultRpc,
    requireSupabase: vi.fn(() => ({ from: defaultFrom, rpc: defaultRpc })),
  }
}

vi.mock('@/lib/supabase', () => ({
  requireSupabase: vi.fn(),
}))

// Re-import after mock
const { requireSupabase } = await import('@/lib/supabase')

// ── Helpers ───────────────────────────────────────────────────

function getUserId(index = 1) {
  return `00000000-0000-0000-0000-00000000000${index}`
}

// ── Tests ─────────────────────────────────────────────────────

describe('useNoteEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('save() — race condition on INSERT', () => {
    it('sets noteId synchronously via stateRef after INSERT', async () => {
      const mock = createSupabaseMock()
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      // Set up the editor with some content
      act(() => {
        result.current.setTitle('Test Note')
        result.current.setSlug('test-slug')
        result.current.setFolderId('folder-1')
      })

      // Initially, noteId should be null (new note)
      expect(result.current.state.noteId).toBeNull()

      // Call save (INSERT flow since noteId is null)
      let savedSlug: string | undefined
      await act(async () => {
        savedSlug = await result.current.save(getUserId(1))
      })

      // After save, noteId should be set to the returned ID
      expect(result.current.state.noteId).toBe('new-note-id')
      expect(savedSlug).toBe('test-slug')
    })

    it('prevents duplicate INSERT by using UPDATE on subsequent saves', async () => {
      const mock = createSupabaseMock()
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test Note')
        result.current.setSlug('test-slug')
        result.current.setFolderId('folder-1')
      })

      // First save — INSERT
      await act(async () => {
        await result.current.save(getUserId(1))
      })

      // Verify INSERT was called
      expect(mock.from).toHaveBeenCalledWith('notes')

      // Reset mock call counts
      vi.clearAllMocks()

      // Second save — should be UPDATE (noteId is now set)
      // Set up mock for UPDATE this time
      const updateMock = {
        from: vi.fn(() => ({
          insert: vi.fn(),
          update: vi.fn(() => ({
            eq: vi.fn(() => Promise.resolve({ error: null })),
          })),
          rpc: vi.fn(() => Promise.resolve({ error: null, data: null })),
        })),
        rpc: vi.fn(() => Promise.resolve({ error: null, data: null })),
      }
      vi.mocked(requireSupabase).mockReturnValue(
        updateMock as unknown as ReturnType<typeof requireSupabase>,
      )

      // An edit since the first save (a save with no changes writes nothing).
      act(() => { result.current.setTitle('Test Note, edited') })
      await act(async () => {
        await result.current.save(getUserId(1))
      })

      // Should have called update (not insert)
      expect(updateMock.from).toHaveBeenCalledWith('notes')
    })
  })

  describe('save() — conflict detection', () => {
    it('reports a conflict instead of overwriting when the note moved on', async () => {
      const conflictRpc = vi.fn(() =>
        Promise.resolve({ data: null, error: { message: 'version_conflict', code: 'P0001' } }),
      );
      const mock = {
        from: vi.fn(() => ({
          insert: vi.fn(() => ({
            select: vi.fn(() => ({
              single: vi.fn(() => Promise.resolve({ data: { id: 'n1', slug: 's' }, error: null })),
            })),
          })),
          update: vi.fn(() => ({ eq: vi.fn(() => Promise.resolve({ error: null })) })),
        })),
        rpc: conflictRpc,
      };
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      );

      const { result } = renderHook(() => useNoteEditor());
      act(() => {
        result.current.setTitle('Mine');
        result.current.setSlug('mine');
        result.current.setFolderId('f1');
      });

      // First save creates the note.
      await act(async () => {
        await result.current.save(getUserId(1));
      });

      // Second save, after an edit, hits a version conflict from the server.
      act(() => { result.current.setTitle('Mine, edited') });
      await act(async () => {
        await result.current.save(getUserId(1));
      });

      await waitFor(() => expect(result.current.saveStatus).toBe('conflict'));
      expect(result.current.saveError).toMatch(/someone else (saved|edited)/i);
    });

    it('retries successfully after a conflict instead of staying stuck', async () => {
      // First RPC call conflicts, the second succeeds. The hook must adopt the
      // server's fresh timestamp after the conflict so the retry can pass the
      // compare-and-swap instead of conflicting forever.
      let call = 0;
      const rpc = vi.fn(() => {
        call += 1;
        // call 1: note creation succeeds. call 2: the concurrent edit is
        // detected. call 3: the user deliberately retries and succeeds.
        return call === 2
          ? Promise.resolve({ data: null, error: { message: 'version_conflict', code: 'P0001' } })
          : Promise.resolve({ data: null, error: null });
      });
      const mock = {
        from: vi.fn(() => ({
          insert: vi.fn(() => ({
            select: vi.fn(() => ({
              single: vi.fn(() =>
                Promise.resolve({
                  data: { id: 'n1', slug: 's', updated_at: '2020-01-01T00:00:00Z' },
                  error: null,
                }),
              ),
            })),
          })),
          update: vi.fn(() => ({ eq: vi.fn(() => Promise.resolve({ error: null })) })),
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(() =>
                Promise.resolve({ data: { updated_at: '2020-01-02T00:00:00Z' }, error: null }),
              ),
            })),
          })),
        })),
        rpc,
      };
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      );

      const { result } = renderHook(() => useNoteEditor());
      act(() => {
        result.current.setTitle('Mine');
        result.current.setSlug('mine');
        result.current.setFolderId('f1');
      });

      await act(async () => {
        await result.current.save(getUserId(1)); // creates the note
      });
      act(() => { result.current.setTitle('Mine, edited') });
      await act(async () => {
        await result.current.save(getUserId(1)); // conflicts
      });
      await waitFor(() => expect(result.current.saveStatus).toBe('conflict'));

      // The retry must clear the conflict and report success.
      await act(async () => {
        await result.current.save(getUserId(1));
      });
      await waitFor(() => expect(result.current.saveStatus).toBe('saved'));

      // And the value sent on the retry must not be the stale one.
      const sentTimestamps = rpc.mock.calls
        .map((c: unknown[]) => (c[1] as { p_expected_updated_at?: string } | undefined)?.p_expected_updated_at)
        .filter(Boolean);
      expect(sentTimestamps[sentTimestamps.length - 1]).toBe('2020-01-02T00:00:00Z');
    });
  });

  describe('save() — after a merge', () => {
    it('does not conflict again on the next save, or schedule an extra autosave', async () => {
      // Server stamps move on with every write. The checked save rejects a
      // stale expected stamp, as replace_note_blocks_checked does.
      let serverStamp = 1
      let serverBlocks = [{ type: 'text', content: 'The quick fox.', order_index: 0 }]
      const rpc = vi.fn((name: string, args: { p_expected_updated_at: string | null; p_blocks: typeof serverBlocks }) => {
        if (name !== 'replace_note_blocks_checked') return Promise.resolve({ data: null, error: null })
        if (args.p_expected_updated_at !== null && args.p_expected_updated_at !== String(serverStamp)) {
          return Promise.resolve({ data: null, error: { message: 'version_conflict', code: 'P0001' } })
        }
        serverStamp += 1
        serverBlocks = args.p_blocks
        return Promise.resolve({ data: null, error: null })
      })
      const from = vi.fn((table: string) => ({
        update: vi.fn(() => ({ eq: vi.fn(() => Promise.resolve({ error: null })) })),
        select: vi.fn(() => ({
          eq: vi.fn(() => (table === 'note_blocks'
            ? { order: vi.fn(() => Promise.resolve({ data: serverBlocks, error: null })) }
            : { maybeSingle: vi.fn(() => Promise.resolve({ data: { updated_at: String(serverStamp) }, error: null })) })),
        })),
      }))
      vi.mocked(requireSupabase).mockReturnValue({ from, rpc } as unknown as ReturnType<typeof requireSupabase>)

      const { result } = renderHook(() => useNoteEditor())
      act(() => {
        result.current.loadFromExisting(
          { id: 'n1', title: 'T', description: '', slug: 't', folder_id: 'f1', visibility: 'private', updated_at: '1' },
          [{ id: 'b1', type: 'text', content: 'The quick fox.', metadata: {} }],
        )
      })
      // Someone else saves first.
      serverBlocks = [{ type: 'text', content: 'The very quick fox.', order_index: 0 }]
      serverStamp = 2

      const id = result.current.state.blocks[0].id
      act(() => { result.current.updateBlock(id, 'The quick red fox.') })
      const versionBefore = result.current.contentVersion
      await act(async () => { await result.current.save(getUserId(1)) })

      expect(result.current.state.blocks[0].content).toBe('The very quick red fox.')
      expect(serverBlocks[0].content).toBe('The very quick red fox.')
      expect(result.current.contentVersion).toBe(versionBefore)
      expect(result.current.getLatestState().blocks[0].content).toBe('The very quick red fox.')

      // The next ordinary save must pass the check first time.
      const checkedSaves = () => rpc.mock.calls.filter((c) => c[0] === 'replace_note_blocks_checked').length
      const before = checkedSaves()
      act(() => { result.current.updateBlock(id, 'The very quick red fox!') })
      await act(async () => { await result.current.save(getUserId(1)) })
      expect(checkedSaves()).toBe(before + 1)
      expect(serverBlocks[0].content).toBe('The very quick red fox!')
      expect(result.current.saveStatus).toBe('saved')
    })
  })

  describe('mergeRemoteBlocks() — a collaborator saves while you type', () => {
    const note = { id: 'n1', title: 'T', description: '', slug: 't', folder_id: 'f1', visibility: 'private', updated_at: '2020-01-01T00:00:00Z' }
    const loaded = [{ id: 'b1', type: 'text', content: 'The quick brown fox jumps over the lazy dog.', metadata: {} }]
    const remote = (content: string) => ({
      title: 'T', description: '',
      blocks: [{ id: 'other-browser-id', type: 'text' as const, content, metadata: {}, order_index: 0 }],
    })

    function loadedEditor() {
      vi.mocked(requireSupabase).mockReturnValue(createSupabaseMock() as unknown as ReturnType<typeof requireSupabase>)
      const hook = renderHook(() => useNoteEditor())
      act(() => { hook.result.current.loadFromExisting(note, loaded) })
      return hook
    }

    it('keeps unsaved local typing and adds their change (it used to be overwritten)', () => {
      const { result } = loadedEditor()
      const id = result.current.state.blocks[0].id
      act(() => { result.current.updateBlock(id, 'The quick brown fox jumps over the sleepy dog.') })

      act(() => { result.current.mergeRemoteBlocks(remote('The very quick brown fox jumps over the lazy dog.')) })

      expect(result.current.state.blocks[0].content).toBe('The very quick brown fox jumps over the sleepy dog.')
      expect(result.current.saveError).toBeNull()
    })

    it('takes their version when nothing was typed here', () => {
      const { result } = loadedEditor()
      act(() => { result.current.mergeRemoteBlocks(remote('The very quick brown fox jumps over the lazy dog.')) })
      expect(result.current.state.blocks[0].content).toBe('The very quick brown fox jumps over the lazy dog.')
    })

    it('keeps local text and warns when both changed the same words', () => {
      const { result } = loadedEditor()
      const id = result.current.state.blocks[0].id
      act(() => { result.current.updateBlock(id, 'The quick red fox jumps over the lazy dog.') })
      act(() => { result.current.mergeRemoteBlocks(remote('The quick grey fox jumps over the lazy dog.')) })
      expect(result.current.state.blocks[0].content).toBe('The quick red fox jumps over the lazy dog.')
      expect(result.current.saveError).toMatch(/same part of this note/i)
    })

    it('does not apply a change twice once it has arrived (no "very very")', () => {
      const { result } = loadedEditor()
      const id = result.current.state.blocks[0].id
      act(() => { result.current.mergeRemoteBlocks(remote('The very quick brown fox jumps over the lazy dog.')) })
      act(() => { result.current.updateBlock(id, 'The very quick brown fox jumps over the sleepy dog.') })
      // The same broadcast arriving again must not insert "very" a second time.
      act(() => { result.current.mergeRemoteBlocks(remote('The very quick brown fox jumps over the lazy dog.')) })
      expect(result.current.state.blocks[0].content).toBe('The very quick brown fox jumps over the sleepy dog.')
    })
  })

  describe('save() — slug suggestion on 23505', () => {
    it('suggests an alternative slug on unique constraint violation', async () => {
      // Mock supabase to throw a 23505 error on INSERT
      const insertMock = vi.fn(() => ({
        select: vi.fn(() => ({
          single: vi.fn(() =>
            Promise.reject({
              code: '23505',
              message: 'duplicate key value violates unique constraint "notes_slug_key"',
              details: 'Key (slug)=(test-slug) already exists.',
            }),
          ),
        })),
      }))

      const mock = createSupabaseMock({ insert: insertMock })
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test Note')
        result.current.setSlug('test-slug')
        result.current.setFolderId('folder-1')
      })

      // Original slug
      expect(result.current.state.slug).toBe('test-slug')

      // Save should throw
      await act(async () => {
        try {
          await result.current.save(getUserId(1))
        } catch {
          // Expected error
        }
      })

      // Slug should now be a suggestion (test-slug-<suffix>)
      expect(result.current.state.slug).toMatch(/^test-slug-[a-z0-9]+$/)
      // saveError should mention the suggestion
      expect(result.current.saveError).toContain('test-slug')
      expect(result.current.saveStatus).toBe('error')
    })

    it('preserves user slug on non-23505 errors', async () => {
      // Mock supabase to throw a generic error
      const insertMock = vi.fn(() => ({
        select: vi.fn(() => ({
          single: vi.fn(() =>
            Promise.reject(new Error('Network error')),
          ),
        })),
      }))

      const mock = createSupabaseMock({ insert: insertMock })
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test Note')
        result.current.setSlug('my-custom-slug')
        result.current.setFolderId('folder-1')
      })

      await act(async () => {
        try {
          await result.current.save(getUserId(1))
        } catch {
          // Expected error
        }
      })

      // Slug should remain unchanged
      expect(result.current.state.slug).toBe('my-custom-slug')
      expect(result.current.saveStatus).toBe('error')
    })
  })

  describe('draft save/load/restore', () => {
    it('restores draft for new notes on mount', () => {
      const draftData = {
        title: 'Draft Title',
        description: 'Draft desc',
        slug: 'draft-slug',
        folder_id: 'folder-1',
        visibility: 'private' as const,
        blocks: [{ type: 'text' as const, content: 'Draft content', metadata: {} }],
        savedAt: Date.now(),
      }
      localStorage.setItem('confluence-draft-new', JSON.stringify(draftData))

      const { result } = renderHook(() => useNoteEditor())

      expect(result.current.state.title).toBe('Draft Title')
      expect(result.current.state.description).toBe('Draft desc')
      expect(result.current.state.slug).toBe('draft-slug')
      expect(result.current.state.folder_id).toBe('folder-1')
      expect(result.current.state.visibility).toBe('private')
      expect(result.current.state.blocks).toHaveLength(1)
      expect(result.current.state.blocks[0].content).toBe('Draft content')
      expect(result.current.state.blocks[0].type).toBe('text')
    })

    it('restores draft in loadFromExisting when draft exists', async () => {
      const note = {
        id: 'note-1',
        title: 'DB Title',
        description: 'DB desc',
        slug: 'db-slug',
        folder_id: 'folder-db',
        visibility: 'public',
      }
      const blocks: { id: string; type: string; content: string; metadata: Record<string, unknown> | null }[] = []

      // Save a draft that should take precedence
      const draftData = {
        title: 'Draft Title Override',
        description: 'Draft desc',
        slug: 'draft-slug',
        folder_id: 'folder-draft',
        visibility: 'private' as const,
        blocks: [{ type: 'text' as const, content: 'Draft overrides DB', metadata: {} }],
        savedAt: Date.now(),
      }
      localStorage.setItem('confluence-draft-note-1', JSON.stringify(draftData))

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.loadFromExisting(note, blocks)
      })

      // Draft should take precedence
      expect(result.current.state.title).toBe('Draft Title Override')
      expect(result.current.state.folder_id).toBe('folder-draft')
      expect(result.current.state.blocks[0].content).toBe('Draft overrides DB')
      expect(result.current.state.noteId).toBe('note-1')
    })

    it('clears draft on successful save', async () => {
      const mock = createSupabaseMock()
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      )

      localStorage.setItem('confluence-draft-new', JSON.stringify({
        title: 'Draft',
        description: '',
        slug: 'draft',
        folder_id: 'folder-1',
        visibility: 'public',
        blocks: [],
        savedAt: Date.now(),
      }))

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Clean Save')
      })

      await act(async () => {
        await result.current.save(getUserId(1))
      })

      // Draft should be cleared after successful save
      expect(localStorage.getItem('confluence-draft-new')).toBeNull()
    })

    it('resetEditor restores draft for new notes', () => {
      localStorage.setItem('confluence-draft-new', JSON.stringify({
        title: 'Draft After Reset',
        description: '',
        slug: 'draft-reset',
        folder_id: 'folder-2',
        visibility: 'public',
        blocks: [{ type: 'text' as const, content: 'Reset content', metadata: {} }],
        savedAt: Date.now(),
      }))

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.resetEditor()
      })

      // resetEditor should restore the draft
      expect(result.current.state.title).toBe('Draft After Reset')
      expect(result.current.state.blocks[0].content).toBe('Reset content')
    })

    it('bumpVersion is called after resetEditor', () => {
      const { result } = renderHook(() => useNoteEditor())

      const initialVersion = result.current.contentVersion

      act(() => {
        result.current.resetEditor()
      })

      // contentVersion should increase (bumpVersion was called)
      expect(result.current.contentVersion).toBeGreaterThan(initialVersion)
    })
  })

  describe('drafts never overwrite newer saved text', () => {
    const note = (updated_at: string) => ({ id: 'n1', title: 'T', description: '', slug: 't', folder_id: 'f1', visibility: 'private', updated_at })
    const block = (content: string) => [{ id: 'b1', type: 'text', content, metadata: {} }]
    const draftOf = (content: string, baseUpdatedAt: string, baseContent: string) =>
      localStorage.setItem('confluence-draft-n1', JSON.stringify({
        title: 'T', description: '', slug: 't', folder_id: 'f1', visibility: 'private',
        blocks: [{ type: 'text', content, metadata: {} }], savedAt: Date.now(),
        baseUpdatedAt, baseBlocks: [{ type: 'text', content: baseContent }],
      }))

    beforeEach(() => {
      vi.mocked(requireSupabase).mockReturnValue(createSupabaseMock() as unknown as ReturnType<typeof requireSupabase>)
    })

    it('opening and leaving a note without editing leaves no draft and writes nothing', async () => {
      const mock = createSupabaseMock()
      vi.mocked(requireSupabase).mockReturnValue(mock as unknown as ReturnType<typeof requireSupabase>)
      const { result, unmount } = renderHook(() => useNoteEditor())
      act(() => { result.current.loadFromExisting(note('1'), block('Saved text.')) })
      await act(async () => { await result.current.save(getUserId(1)) })
      expect(mock.rpc).not.toHaveBeenCalledWith('replace_note_blocks_checked', expect.anything())
      unmount()
      expect(localStorage.getItem('confluence-draft-n1')).toBeNull()
    })

    it('restores a draft as-is when the saved note has not changed since', () => {
      draftOf('Saved text, plus my edit.', '1', 'Saved text.')
      const { result } = renderHook(() => useNoteEditor())
      act(() => { result.current.loadFromExisting(note('1'), block('Saved text.')) })
      expect(result.current.state.blocks[0].content).toBe('Saved text, plus my edit.')
    })

    it('merges an old draft into text saved since, instead of overwriting it', () => {
      // Found live: a draft written before another tab saved "very" brought
      // back the old text and the next save erased "very".
      draftOf('The quick fox, at 11.', '1', 'The quick fox, at 10.')
      const { result } = renderHook(() => useNoteEditor())
      act(() => { result.current.loadFromExisting(note('2'), block('The very quick fox, at 10.')) })
      expect(result.current.state.blocks[0].content).toBe('The very quick fox, at 11.')
    })

    it('shows the saved version and warns when an old draft clashes with it', () => {
      draftOf('The red fox.', '1', 'The fox.')
      const { result } = renderHook(() => useNoteEditor())
      act(() => { result.current.loadFromExisting(note('2'), block('The grey fox.')) })
      expect(result.current.state.blocks[0].content).toBe('The grey fox.')
      expect(result.current.saveError).toMatch(/clashed with a newer saved version/i)
    })

    it('drops an old-format draft that is older than the saved note', () => {
      localStorage.setItem('confluence-draft-n1', JSON.stringify({
        title: 'T', description: '', slug: 't', folder_id: 'f1', visibility: 'private',
        blocks: [{ type: 'text', content: 'Stale text.', metadata: {} }], savedAt: Date.parse('2026-01-01T00:00:00Z'),
      }))
      const { result } = renderHook(() => useNoteEditor())
      act(() => { result.current.loadFromExisting(note('2026-06-01T00:00:00Z'), block('Newer saved text.')) })
      expect(result.current.state.blocks[0].content).toBe('Newer saved text.')
      expect(localStorage.getItem('confluence-draft-n1')).toBeNull()
    })
  })

  describe('draft auto-save debounce', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      localStorage.clear()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('does not save draft on initial mount (contentVersion=0)', () => {
      renderHook(() => useNoteEditor())

      // Advance well past the debounce — no save should occur
      vi.advanceTimersByTime(10000)

      expect(localStorage.getItem('confluence-draft-new')).toBeNull()
    })

    it('saves draft to localStorage after 2s debounce following content change', async () => {
      const { result } = renderHook(() => useNoteEditor())

      // Make a content change — bumps contentVersion, starts debounce timer
      act(() => {
        result.current.setTitle('Draft Title')
      })

      // Advance 1s — draft should NOT be saved yet
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(localStorage.getItem('confluence-draft-new')).toBeNull()

      // Advance another 1.5s — total 2.5s, past the 2s debounce
      await act(async () => {
        vi.advanceTimersByTime(1500)
      })

      const saved = localStorage.getItem('confluence-draft-new')
      expect(saved).not.toBeNull()

      if (saved) {
        const data = JSON.parse(saved)
        expect(data.title).toBe('Draft Title')
      }
    })

    it('resets debounce timer when another content change occurs', async () => {
      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('First')
      })

      // Advance 1s — timer is partially through
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(localStorage.getItem('confluence-draft-new')).toBeNull()

      // Make another change — effect cleanup saves "First" immediately,
      // and a new 2s timer starts for "Second"
      act(() => {
        result.current.setTitle('Second')
      })

      // After the second change, the cleanup saved "First" immediately
      const firstSave = localStorage.getItem('confluence-draft-new')
      expect(firstSave).not.toBeNull()
      if (firstSave) {
        const data = JSON.parse(firstSave)
        expect(data.title).toBe('First')
      }

      // Advance 1s from the reset — 1 < 2, "Second" not saved yet
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })

      const secondSave = JSON.parse(localStorage.getItem('confluence-draft-new')!)
      expect(secondSave.title).toBe('First') // still the "First" cleanup save

      // Advance another 1.5s — total 2.5s from reset, past 2s debounce
      await act(async () => {
        vi.advanceTimersByTime(1500)
      })

      const saved = JSON.parse(localStorage.getItem('confluence-draft-new')!)
      expect(saved.title).toBe('Second')
    })

    it('saves draft to localStorage on beforeunload event', async () => {
      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Beforeunload Draft')
      })

      // Simulate beforeunload event — should save the draft immediately
      const event = new Event('beforeunload')
      act(() => {
        window.dispatchEvent(event)
      })

      const saved = localStorage.getItem('confluence-draft-new')
      expect(saved).not.toBeNull()

      if (saved) {
        const data = JSON.parse(saved)
        expect(data.title).toBe('Beforeunload Draft')
      }
    })

    it('saves draft immediately on unmount (cleanup function)', async () => {
      const { result, unmount } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Unmount Save')
      })

      // Don't advance time — unmount before debounce fires
      unmount()

      // Draft should be saved by the cleanup function
      const saved = localStorage.getItem('confluence-draft-new')
      expect(saved).not.toBeNull()

      if (saved) {
        const data = JSON.parse(saved)
        expect(data.title).toBe('Unmount Save')
      }
    })
  })

  describe('checkSlugAvailability — editing an existing note', () => {
    it('excludes the note itself even when the check starts before the note id arrives', async () => {
      vi.useFakeTimers()
      const rpc = vi.fn(() => Promise.resolve({ data: true, error: null }))
      vi.mocked(requireSupabase).mockReturnValue({ from: vi.fn(), rpc } as unknown as ReturnType<typeof requireSupabase>)
      const { result } = renderHook(() => useNoteEditor())

      // The editor fires the check from a child effect, before the parent hook
      // has the loaded note (found on the live demo as "Already taken" on the
      // note's own address).
      act(() => { result.current.checkSlugAvailability(getUserId(1), 'start-here') })
      act(() => {
        result.current.loadFromExisting(
          { id: 'n1', title: 'Start here', description: '', slug: 'start-here', folder_id: 'f1', visibility: 'private' },
          [],
        )
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })

      expect(rpc).toHaveBeenCalledWith('is_slug_available', expect.objectContaining({ p_exclude_note_id: 'n1' }))
      vi.useRealTimers()
    })
  })

  describe('checkSlugAvailability — debounce, cancellation, race conditions', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('debounces slug checks: only calls RPC once after rapid calls', async () => {
      const mockRpc = vi.fn().mockResolvedValue({ data: true, error: null })
      const mockSupabase = {
        from: vi.fn(),
        rpc: mockRpc,
      }
      vi.mocked(requireSupabase).mockReturnValue(
        mockSupabase as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test Note')
      })

      // Call checkSlugAvailability multiple times rapidly
      act(() => {
        result.current.checkSlugAvailability(getUserId(1))
        result.current.checkSlugAvailability(getUserId(1))
        result.current.checkSlugAvailability(getUserId(1))
      })

      // Before the debounce timer fires, RPC should not have been called
      expect(mockRpc).not.toHaveBeenCalled()

      // Advance time past the 400ms debounce
      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // RPC should have been called exactly once (debounced)
      expect(mockRpc).toHaveBeenCalledTimes(1)
      expect(mockRpc).toHaveBeenCalledWith('is_slug_available', {
        p_slug: 'test-note',
        p_owner_id: getUserId(1),
        p_exclude_note_id: null,
      })

      expect(result.current.slugAvailable).toBe(true)
      expect(result.current.slugChecking).toBe(false)
    })

    it('cancels previous slug check when slug changes', async () => {
      const mockRpc = vi.fn().mockResolvedValue({ data: true, error: null })
      const mockSupabase = {
        from: vi.fn(),
        rpc: mockRpc,
      }
      vi.mocked(requireSupabase).mockReturnValue(
        mockSupabase as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      // Set title to generate initial slug
      act(() => {
        result.current.setTitle('First Title')
      })

      // Start a slug check for the first slug (pass slug explicitly to
      // avoid relying on stateRef timing)
      act(() => {
        result.current.checkSlugAvailability(getUserId(1), 'first-slug')
      })

      // Before debounce fires, start a second check with different slug
      act(() => {
        result.current.checkSlugAvailability(getUserId(1), 'different-slug')
      })

      // Advance time — only the second check should fire (first was cancelled)
      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // RPC should have been called exactly once (first was cancelled by second)
      expect(mockRpc).toHaveBeenCalledTimes(1)
      // Should check the latest slug, not the first
      expect(mockRpc).toHaveBeenCalledWith('is_slug_available', expect.objectContaining({
        p_slug: 'different-slug',
      }))
    })

    it('handles race condition: latest slug check wins', async () => {
      // Simulate a race where the first check returns AFTER the second
      // (e.g., network reordering). The latest check result should win.
      const slowRpc = vi.fn()
        .mockResolvedValueOnce({ data: false, error: null })  // first response (slow)
        .mockResolvedValueOnce({ data: true, error: null })   // second response (fast)

      const mockSupabase = {
        from: vi.fn(),
        rpc: slowRpc,
      }
      vi.mocked(requireSupabase).mockReturnValue(
        mockSupabase as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      // Set up with an initial slug
      act(() => {
        result.current.setTitle('Test')
      })

      // First check
      act(() => {
        result.current.checkSlugAvailability(getUserId(1), 'slug-one')
      })

      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // First check resolved — slug is NOT available
      expect(slowRpc).toHaveBeenCalledTimes(1)

      // Second check with a different slug
      act(() => {
        result.current.checkSlugAvailability(getUserId(1), 'slug-two')
      })

      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // Both RPCs were called
      expect(slowRpc).toHaveBeenCalledTimes(2)

      // The latest result should be the one that matters:
      // Since both resolved, the last setSlugAvailable call wins
      expect(result.current.slugAvailable).toBe(true)  // slug-two is available
    })

    it('sets slugChecking to true during check and false after', async () => {
      const mockRpc = vi.fn().mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({ data: true, error: null }), 100)),
      )
      const mockSupabase = {
        from: vi.fn(),
        rpc: mockRpc,
      }
      vi.mocked(requireSupabase).mockReturnValue(
        mockSupabase as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test')
      })

      // Start checking
      act(() => {
        result.current.checkSlugAvailability(getUserId(1))
      })

      // Should not be checking yet (debounce hasn't fired)
      expect(result.current.slugChecking).toBe(false)

      // Advance past debounce — should start checking
      await act(async () => {
        vi.advanceTimersByTime(450)
      })

      // Now the async check is in flight
      expect(result.current.slugChecking).toBe(true)

      // Complete the async check
      await act(async () => {
        vi.advanceTimersByTime(200)
      })

      // Check completed
      expect(result.current.slugChecking).toBe(false)
    })

    it('falls back to available=true on network error', async () => {
      const mockRpc = vi.fn().mockRejectedValue(new Error('Network failure'))
      const mockSupabase = {
        from: vi.fn(),
        rpc: mockRpc,
      }
      vi.mocked(requireSupabase).mockReturnValue(
        mockSupabase as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test')
      })

      act(() => {
        result.current.checkSlugAvailability(getUserId(1))
      })

      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // Should default to available on error
      expect(result.current.slugAvailable).toBe(true)
      expect(result.current.slugChecking).toBe(false)
    })

    it('returns early for empty slug without calling RPC', () => {
      const mockRpc = vi.fn()
      const mockSupabase = {
        from: vi.fn(),
        rpc: mockRpc,
      }
      vi.mocked(requireSupabase).mockReturnValue(
        mockSupabase as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.checkSlugAvailability(getUserId(1), '')
      })

      // RPC should not have been called
      expect(mockRpc).not.toHaveBeenCalled()
      // slugAvailable should remain true
      expect(result.current.slugAvailable).toBe(true)
      expect(result.current.slugChecking).toBe(false)
    })
  })

  describe('save() — general behavior', () => {
    it('transitions through saving and saved states on success', async () => {
      const mock = createSupabaseMock()
      vi.mocked(requireSupabase).mockReturnValue(
        mock as unknown as ReturnType<typeof requireSupabase>,
      )

      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test Note')
        result.current.setSlug('test-slug')
        result.current.setFolderId('folder-1')
      })

      // Start saving (fire-and-forget, React will batch the state update)
      act(() => {
        result.current.save(getUserId(1))
      })

      // Should enter saving state before resolving
      await waitFor(() => {
        expect(result.current.saveStatus).toBe('saving')
      })

      // Wait for save to complete
      await waitFor(() => {
        expect(result.current.saveStatus).toBe('saved')
      })

      expect(result.current.saveError).toBeNull()
    })

    it('returns error on missing userId', async () => {
      const { result } = renderHook(() => useNoteEditor())

      act(() => {
        result.current.setTitle('Test Note')
        result.current.setSlug('test-slug')
        result.current.setFolderId('folder-1')
      })

      await act(async () => {
        await result.current.save('')
      })

      expect(result.current.saveStatus).toBe('error')
    })
  })
})

// ── Three-way merge on conflict ───────────────────────────────
describe('useNoteEditor — merges concurrent edits when it safely can', () => {
  const note = {
    id: 'note-m',
    title: 'Merge',
    description: '',
    slug: 'merge-note',
    folder_id: 'f1',
    visibility: 'private',
    updated_at: '2020-01-01T00:00:00Z',
  }

  function mergeMock(opts: { mergedRpcError?: boolean } = {}) {
    let rpcCall = 0
    const rpc = vi.fn((name: string) => {
      if (name !== 'replace_note_blocks_checked') return Promise.resolve({ data: null, error: null })
      rpcCall += 1
      // 1st write: conflict. 2nd write (the merged retry): succeed.
      return rpcCall === 1
        ? Promise.resolve({ data: null, error: { message: 'version_conflict', code: 'P0001' } })
        : Promise.resolve({ data: null, error: opts.mergedRpcError ? { message: 'boom' } : null })
    })

    const from = vi.fn((table: string) => {
      if (table === 'note_blocks') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn(() =>
                Promise.resolve({
                  data: [
                    { type: 'paragraph', content: 'one', order_index: 0 },
                    { type: 'paragraph', content: 'two THEIRS', order_index: 1 },
                    { type: 'paragraph', content: 'three', order_index: 2 },
                  ],
                  error: null,
                }),
              ),
            })),
          })),
        }
      }
      // notes
      return {
        update: vi.fn(() => ({ eq: vi.fn(() => Promise.resolve({ error: null })) })),
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(() =>
              Promise.resolve({ data: { updated_at: '2020-02-02T00:00:00Z' }, error: null }),
            ),
          })),
        })),
      }
    })

    const client = { from, rpc }
    vi.mocked(requireSupabase).mockReturnValue(
      client as unknown as ReturnType<typeof requireSupabase>,
    )
    return { rpc, client }
  }

  it('persists the merged blocks instead of showing a conflict', async () => {
    const { rpc } = mergeMock()
    const { result } = renderHook(() => useNoteEditor())

    act(() => {
      result.current.loadFromExisting(note, [
        { id: 'a', type: 'paragraph', content: 'one', metadata: null },
        { id: 'b', type: 'paragraph', content: 'two', metadata: null },
        { id: 'c', type: 'paragraph', content: 'three', metadata: null },
      ])
    })

    // Must be a separate act: editing in the same act as load would be
    // overwritten by the load's setState.
    act(() => {
      // I change block 0 only; the server changed block 1 -> mergeable.
      result.current.updateBlock('existing-a', 'one MINE')
    })

    await act(async () => {
      await result.current.save('u1').catch(() => {})
    })

    await waitFor(() => expect(result.current.saveStatus).toBe('saved'))

    const writes = rpc.mock.calls.filter((c) => c[0] === 'replace_note_blocks_checked')
    expect(writes.length).toBeGreaterThanOrEqual(2)
    const mergedPayload = (writes[writes.length - 1] as unknown[])[1] as {
      p_blocks: { content: string }[]
    }
    expect(mergedPayload.p_blocks.map((b) => b.content)).toEqual([
      'one MINE',
      'two THEIRS',
      'three',
    ])
  })

  it('falls back to a conflict when the merged write itself fails', async () => {
    mergeMock({ mergedRpcError: true })
    const { result } = renderHook(() => useNoteEditor())

    act(() => {
      result.current.loadFromExisting(note, [
        { id: 'a', type: 'paragraph', content: 'one', metadata: null },
        { id: 'b', type: 'paragraph', content: 'two', metadata: null },
        { id: 'c', type: 'paragraph', content: 'three', metadata: null },
      ])
    })

    act(() => {
      result.current.updateBlock('existing-a', 'one MINE')
    })

    await act(async () => {
      await result.current.save('u1').catch(() => {})
    })

    await waitFor(() => expect(result.current.saveStatus).toBe('conflict'))
  })
})
