import { currentDID } from '../api'
import type { Topic } from '../types'

// DiscoverySection: the undecided-user entry point — subtopics with
// posts in the last 14 days (GET /api/v1/topics/active), parent persona
// as a click-through.
export function DiscoverySection({ activeSubtopics, parentByUri, subscriptions, onEnterParent, onSubscribe, onUnsubscribe, onOpenSettings }: {
  activeSubtopics: Topic[]
  parentByUri: Map<string, Topic>
  subscriptions: string[]
  onEnterParent: (uri: string) => void
  onSubscribe: (t: Topic) => void
  onUnsubscribe: (t: Topic) => void
  onOpenSettings: (t: Topic) => void
}) {
  if (activeSubtopics.length === 0) return null
  return (
    <section className="discovery" aria-label="active subtopics">
      <h2>active now</h2>
      <p className="hint">subtopics with posts in the last 14 days</p>
      <ul className="topics">
        {activeSubtopics.map((t) => {
          const parent = t.parentUri ? parentByUri.get(t.parentUri) : undefined
          return (
            <li key={t.uri} className="topic">
              <div>
                <strong>{t.name}</strong>
                {parent && (
                  <button
                    type="button"
                    className="subtopic-link"
                    onClick={() => onEnterParent(parent.uri)}
                  >
                    in {parent.name}
                  </button>
                )}
                <span className="count">{t.subscriberCount} subscribers</span>
                {t.description && <p>{t.description}</p>}
              </div>
              {subscriptions.includes(t.uri) ? (
                // webui#113 R1 mi2: the creator cannot unsubscribe (the
                // server 409s) — same check as the topic list, routing to
                // the handover control in settings instead.
                t.creator && t.creator === currentDID() ? (
                  <button className="secondary" onClick={() => onOpenSettings(t)}>
                    hand over ownership to unsubscribe
                  </button>
                ) : (
                  <button className="secondary" onClick={() => onUnsubscribe(t)}>
                    unsubscribe
                  </button>
                )
              ) : (
                <button onClick={() => onSubscribe(t)}>subscribe</button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
