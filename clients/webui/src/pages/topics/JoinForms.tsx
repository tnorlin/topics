import type { Topic } from '../../types'
import { PanelModal } from '../../components/common'

// Join-by-code and hidden-topic preview/apply forms (vibe-topics #152:
// moved out of TopicsPage).
export function JoinForms({
  joinCode,
  setJoinCode,
  onJoinByCode,
  previewUuid,
  setPreviewUuid,
  previewCode,
  setPreviewCode,
  previewBusy,
  onPreviewByCode,
  previewTopic,
  applyNote,
  setApplyNote,
  applyBusy,
  onApplyToTopic,
  onClosePreview,
  hiddenTopicFormRef,
  previewCodeRef,
}: {
  // #54: refs so the uuid dead-end hint can scroll to the hidden-topic
  // form and focus its code field.
  hiddenTopicFormRef: React.MutableRefObject<HTMLFormElement | null>
  previewCodeRef: React.MutableRefObject<HTMLInputElement | null>
  joinCode: string
  setJoinCode: (v: string) => void
  onJoinByCode: (e: React.FormEvent) => void
  previewUuid: string
  setPreviewUuid: (v: string) => void
  previewCode: string
  setPreviewCode: (v: string) => void
  previewBusy: boolean
  onPreviewByCode: (e: React.FormEvent) => void
  previewTopic: Topic | null
  applyNote: string
  setApplyNote: (v: string) => void
  applyBusy: boolean
  onApplyToTopic: (e: React.FormEvent) => void
  onClosePreview: () => void
}) {
  return (
    <>
      <form className="create-form join-form" onSubmit={onJoinByCode}>
        <h2>join by invitation code</h2>
        <input
          placeholder="invitation code"
          value={joinCode}
          onChange={(e) => setJoinCode(e.target.value)}
        />
        <button type="submit">join</button>
      </form>
      <form className="create-form join-form" onSubmit={onPreviewByCode} ref={hiddenTopicFormRef}>
        <h2>hidden topic</h2>
        <p className="hint">preview by topic id + invitation code, then apply to join</p>
        <label htmlFor="preview-uuid">topic id (uuid)</label>
        <input
          id="preview-uuid"
          name="uuid"
          autoComplete="off"
          spellCheck={false}
          placeholder="topic id (uuid)"
          value={previewUuid}
          onChange={(e) => setPreviewUuid(e.target.value)}
        />
        <label htmlFor="preview-code">invitation code</label>
        <input
          id="preview-code"
          name="code"
          ref={previewCodeRef}
          type="password"
          autoComplete="off"
          placeholder="invitation code"
          value={previewCode}
          onChange={(e) => setPreviewCode(e.target.value)}
        />
        <button type="submit" disabled={previewBusy}>preview</button>
      </form>
      {previewTopic && (
        <PanelModal title={previewTopic.name} onClose={onClosePreview}>
          {previewTopic.description && <p>{previewTopic.description}</p>}
          <form className="create-form" onSubmit={onApplyToTopic}>
            <input
              placeholder="note to the administrator (optional)"
              value={applyNote}
              onChange={(e) => setApplyNote(e.target.value)}
            />
            <button type="submit" disabled={applyBusy}>apply to join</button>
          </form>
        </PanelModal>
      )}
    </>
  )
}
