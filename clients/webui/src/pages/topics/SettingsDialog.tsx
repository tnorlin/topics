import type { MemberVisibility, Topic } from '../../types'
import { ROLES } from '../../lib/topics'
import { ModeratorsSection } from './ModeratorsSection'
import { ModerationSection } from './ModerationSection'
import { ReportsSection } from './ReportsSection'
import { OwnershipSection } from './OwnershipSection'
import { HandoverHistorySection } from './HandoverHistorySection'
import { ArchiveSection } from './ArchiveSection'
import { GuidanceSection } from './GuidanceSection'

// The topic settings popup (member visibility), moved out of TopicsPage
// (vibe-topics #152).
export function SettingsDialog({
  topic,
  popupPos,
  settingsVis,
  setSettingsVis,
  settingsBusy,
  settingsError,
  settingsLoaded,
  settingsDialog,
  subscribed,
  onClose,
  onViewMessages,
  onSave,
  onOwnershipChanged,
  onArchiveChanged,
  onGuidanceChanged,
}: {
  topic: Topic
  popupPos: { x: number; y: number } | null
  settingsVis: MemberVisibility
  setSettingsVis: React.Dispatch<React.SetStateAction<MemberVisibility>>
  settingsBusy: boolean
  settingsError: string | null
  settingsLoaded: boolean
  settingsDialog: React.RefObject<HTMLDivElement>
  subscribed: boolean
  onClose: () => void
  onViewMessages: (t: Topic) => void
  onSave: (e: React.FormEvent) => void
  onOwnershipChanged?: () => void
  onArchiveChanged?: () => void
  onGuidanceChanged?: () => void
}) {
  return (
    <div
      ref={settingsDialog}
      tabIndex={-1}
      className="topic-settings-popup"
      style={popupPos ? { left: popupPos.x, top: popupPos.y } : undefined}
      role="dialog"
      aria-modal={false}
      aria-label={`settings for ${topic.name}`}
    >
      <div className="panel-header">
        <h2>topic settings — {topic.name}</h2>
        <button className="secondary" onClick={onClose}>
          close
        </button>
      </div>
      {settingsError && <div className="message">{settingsError}</div>}
      {!subscribed && (
        <p className="hint">you are not subscribed to this topic</p>
      )}
      <button
        type="button"
        className="secondary"
        onClick={() => {
          onClose()
          onViewMessages(topic)
        }}
      >
        view messages
      </button>
      <ModeratorsSection topic={topic} />
      <ModerationSection topic={topic} />
      <ReportsSection topic={topic} />
      {/* key={topic.uri} (webui#113 R1 m1): the popup is not modal, so
          without the remount a topic switch would keep the previous
          topic's handover target and shown state. */}
      <OwnershipSection key={topic.uri} topic={topic} onOwnershipChanged={onOwnershipChanged} />
      <HandoverHistorySection topic={topic} />
      {/* UNKEYED (webui#114 worklog gotcha): a second key={topic.uri}
          would collide with OwnershipSection's key and make React
          duplicate both components; ArchiveSection resets on topic.uri
          in its effect instead. */}
      <ArchiveSection topic={topic} subscribed={subscribed} onArchiveChanged={onArchiveChanged} />
      {/* UNKEYED, same reasoning as ArchiveSection above; GuidanceSection
          resets on topic.uri in its effect (vibe-topics #242 slice 3). */}
      <GuidanceSection topic={topic} onGuidanceChanged={onGuidanceChanged} />
      <form className="settings-form" onSubmit={onSave}>
        <h3>visibility</h3>
        <p className="hint">choose who can see you as a member of this topic</p>
        <div className="visibility">
          <label>
            <input
              type="radio"
              name="membervis"
              checked={settingsVis.mode === 'everyone'}
              onChange={() => setSettingsVis({ mode: 'everyone', roles: [] })}
            />{' '}
            everyone
          </label>
          <label>
            <input
              type="radio"
              name="membervis"
              checked={settingsVis.mode === 'include'}
              onChange={() => setSettingsVis({ mode: 'include', roles: settingsVis.roles.length ? settingsVis.roles : ['user'] })}
            />{' '}
            only visible to
          </label>
          <label>
            <input
              type="radio"
              name="membervis"
              checked={settingsVis.mode === 'exclude'}
              onChange={() => setSettingsVis({ mode: 'exclude', roles: settingsVis.roles.length ? settingsVis.roles : ['user'] })}
            />{' '}
            hidden from
          </label>
          {settingsVis.mode !== 'everyone' && (
            <div className="roles">
              {ROLES.map((r) => (
                <label key={r}>
                  <input
                    type="checkbox"
                    checked={settingsVis.roles.includes(r)}
                    onChange={() =>
                      setSettingsVis((v) => ({
                        ...v,
                        roles: v.roles.includes(r)
                          ? v.roles.filter((x) => x !== r)
                          : [...v.roles, r],
                      }))
                    }
                  />{' '}
                  {r}
                </label>
              ))}
            </div>
          )}
        </div>
        <button type="submit" disabled={settingsBusy || !settingsLoaded}>
          {settingsBusy ? 'saving…' : 'save'}
        </button>
      </form>
    </div>
  )
}
