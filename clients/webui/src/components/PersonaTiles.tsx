import type { Topic } from '../types'

// PersonaTiles: system topics as persona entry points — click into one
// to work within it (vibe-topics #32 persona-first IA).
export function PersonaTiles({ systemTopics, onEnter }: {
  systemTopics: Topic[]
  onEnter: (uri: string) => void
}) {
  return (
    <section className="personas" aria-label="personas">
      <h2>personas</h2>
      <p className="hint">choose a context to work within</p>
      <ul className="persona-tiles">
        {systemTopics.map((t) => (
          <li key={t.uri} className="persona-tile">
            <button type="button" onClick={() => onEnter(t.uri)}>
              <strong>{t.name}</strong>
              {t.description && <span>{t.description}</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
