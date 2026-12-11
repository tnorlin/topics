// PostHeader renders a post's header line (vibe-topics #216), shared by
// every card view (MessageBody, the topic panel) so the link-post rendering
// cannot drift: with a url, the header links to it and the URL shows as an
// italic small-font subheader underneath; a content-only post with a url
// renders the URL itself as the linked header. The anchor only renders for
// http(s) URLs — the server validates url (api v0.39.x NormalizePostURL),
// but the optimistic post uses the raw input and pre-validation records
// exist, and React does not block javascript: hrefs.
export function PostHeader({ subject, url }: { subject?: string; url?: string }) {
  const safe = url && /^https?:\/\//i.test(url) ? url : undefined
  if (!safe) {
    return subject ? <strong className="subject">{subject}</strong> : null
  }
  return (
    <>
      <a className="subject subject-link" href={safe} target="_blank" rel="noopener noreferrer">
        {subject || safe}
      </a>
      {subject && <div className="post-url">{safe}</div>}
    </>
  )
}
