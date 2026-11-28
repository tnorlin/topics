import type { Topic } from '../../types'
import { type AudienceMode } from '../../lib/audience'
import { AudiencePicker } from '../../components/AudiencePicker'

// The create-subtopic form (vibe-topics #152: moved out of TopicsPage).
export function CreateTopicForm({
  systemTopics,
  newTopicParent,
  setNewTopicParent,
  newTopicName,
  setNewTopicName,
  newTopicDesc,
  setNewTopicDesc,
  visMode,
  setVisMode,
  visRoles,
  toggleVisRole,
  selectedParent,
  onCreate,
}: {
  systemTopics: Topic[]
  newTopicParent: string
  setNewTopicParent: (v: string) => void
  newTopicName: string
  setNewTopicName: (v: string) => void
  newTopicDesc: string
  setNewTopicDesc: (v: string) => void
  visMode: AudienceMode
  setVisMode: (m: AudienceMode) => void
  visRoles: string[]
  toggleVisRole: (role: string) => void
  selectedParent: Topic | undefined
  onCreate: (e: React.FormEvent) => void
}) {
  return (
    <form className="create-form" onSubmit={onCreate}>
      <h2>create subtopic</h2>
      <label className="field-label">
        in system topic
        <select
          value={newTopicParent}
          onChange={(e) => setNewTopicParent(e.target.value)}
        >
          {systemTopics.map((p) => (
            <option key={p.uri} value={p.uri}>{p.name}</option>
          ))}
        </select>
      </label>
      <input
        placeholder="topic name"
        value={newTopicName}
        onChange={(e) => setNewTopicName(e.target.value)}
      />
      <input
        placeholder="description (optional)"
        value={newTopicDesc}
        onChange={(e) => setNewTopicDesc(e.target.value)}
      />
      <AudiencePicker
        mode={visMode}
        roles={visRoles}
        parentName={selectedParent?.name}
        parentAudience={selectedParent?.visibility}
        onModeChange={setVisMode}
        onToggleRole={toggleVisRole}
      />
      <button type="submit">create</button>
    </form>
  )
}
