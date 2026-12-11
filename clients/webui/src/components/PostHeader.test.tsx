import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { PostHeader } from './PostHeader'

// vibe-topics #216 (webui#98 R1 M2/m2): the link header is shared by every
// card view. A url makes the header a link with the URL as an italic small
// subheader; without a subject the URL itself is the linked header; a
// non-http(s) url never becomes an href (the optimistic post uses the raw
// input — the server validates, React does not block javascript:).

afterEach(cleanup)

describe('PostHeader', () => {
  it('links the subject to the url and shows the url as a subheader', () => {
    render(<PostHeader subject="A headline" url="https://example.com/x" />)
    const link = screen.getByRole('link', { name: 'A headline' }) as HTMLAnchorElement
    expect(link.href).toBe('https://example.com/x')
    expect(link.target).toBe('_blank')
    expect(link.rel).toContain('noopener')
    expect(screen.getByText('https://example.com/x').className).toBe('post-url')
  })

  it('renders the url itself as the linked header when there is no subject (M2)', () => {
    render(<PostHeader subject="" url="https://example.com/x" />)
    const link = screen.getByRole('link', { name: 'https://example.com/x' }) as HTMLAnchorElement
    expect(link.href).toBe('https://example.com/x')
    // No duplicated subheader: the header already is the URL.
    expect(document.querySelectorAll('.post-url')).toHaveLength(0)
  })

  it('never anchors a non-http(s) url (m2)', () => {
    render(<PostHeader subject="click me" url="javascript:alert(1)" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('click me').tagName).toBe('STRONG')
  })

  it('renders a plain subject when there is no url', () => {
    render(<PostHeader subject="plain" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('plain').className).toBe('subject')
  })
})
