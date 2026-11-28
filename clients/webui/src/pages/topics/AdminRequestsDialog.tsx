import { PanelModal } from '../../components/common'
import type { Topic } from '../../types'

// The join-applications admin dialog (vibe-topics #152: moved out of
// TopicsPage).
export function AdminRequestsDialog({
  topic,
  joinRequests,
  decideBusy,
  onDecide,
  onClose,
}: {
  topic: Topic
  joinRequests: { uri: string; applicantHandle: string; note: string }[]
  decideBusy: boolean
  onDecide: (uri: string, approve: boolean) => void
  onClose: () => void
}) {
  return (
    <PanelModal
      title={`join applications — ${topic.name}`}
      onClose={onClose}
      className="settings-panel"
    >
      <ul className="messages">
        {joinRequests.map((jr) => (
          <li key={jr.uri} className="msg">
            <span className="author">@{jr.applicantHandle}</span>
            {jr.note && <p>{jr.note}</p>}
            <button disabled={decideBusy} onClick={() => void onDecide(jr.uri, true)}>approve</button>{' '}
            <button className="secondary" disabled={decideBusy} onClick={() => void onDecide(jr.uri, false)}>
              reject
            </button>
          </li>
        ))}
        {joinRequests.length === 0 && <li className="empty">no pending applications</li>}
      </ul>
    </PanelModal>
  )
}
