import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { MarkdownPreview } from './MarkdownPreview'

// The public note page renders text blocks with this component. It used to
// print the raw markdown ("## Design Systems", "**Radix UI**").
describe('MarkdownPreview', () => {
  it('renders headings, bold and lists instead of raw markdown', () => {
    const { container } = render(
      <MarkdownPreview content={'## Design Systems\n- **Radix UI** primitives'} />,
    )
    expect(container.querySelector('h2')?.textContent).toBe('Design Systems')
    expect(container.querySelector('li strong')?.textContent).toBe('Radix UI')
    expect(container.textContent).not.toContain('##')
    expect(container.textContent).not.toContain('**')
  })

  it('strips scripts and event handlers from note content', () => {
    const { container } = render(
      <MarkdownPreview content={'hi <img src=x onerror="alert(1)"><script>alert(2)</script>'} />,
    )
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')?.getAttribute('onerror')).toBeNull()
  })
})
