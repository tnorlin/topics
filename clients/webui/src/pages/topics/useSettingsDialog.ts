import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError, api } from '../../api'
import type { MemberVisibility, Topic } from '../../types'
import { memberVisibilityFromWire, memberVisibilityToWire } from '../../lib/topics'

// Topic settings popup state (vibe-topics #152: grouped out of TopicsPage).
export function useSettingsDialog(setMessage: (m: string | null) => void) {
  const [settingsTopic, setSettingsTopic] = useState<Topic | null>(null)
  const [popupPos, setPopupPos] = useState<{ x: number; y: number } | null>(null)
  const [settingsVis, setSettingsVis] = useState<MemberVisibility>({ mode: 'everyone', roles: [] })
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const settingsSeq = useRef(0)
  const settingsAnchor = useRef<HTMLElement | null>(null)
  const settingsDialog = useRef<HTMLDivElement | null>(null)

  // clampPopup keeps the fixed-position popup inside the viewport: never
  // past the right edge (min-width 300px) and never below the fold when it
  // can be shifted up.
  const clampPopup = useCallback((anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect()
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - 320))
    const y = rect.bottom + 6 + 420 > window.innerHeight
      ? Math.max(8, rect.top - 6 - 420)
      : rect.bottom + 6
    setPopupPos({ x, y })
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsTopic(null)
    }
    const onReposition = () => {
      if (settingsAnchor.current && settingsTopic) clampPopup(settingsAnchor.current)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onReposition, true)
    window.addEventListener('resize', onReposition)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onReposition, true)
      window.removeEventListener('resize', onReposition)
    }
  }, [settingsTopic, clampPopup])

  // Move focus into the dialog when it opens so keyboard and screen-reader
  // users are not stranded in the underlying page.
  useEffect(() => {
    if (settingsTopic) settingsDialog.current?.focus()
  }, [settingsTopic])

  async function openSettings(topic: Topic, e?: React.MouseEvent<HTMLAnchorElement>) {
    setSettingsError(null)
    setSettingsLoaded(false)
    setSettingsTopic(topic)
    if (e) {
      settingsAnchor.current = e.currentTarget
      clampPopup(e.currentTarget)
    } else {
      settingsAnchor.current = null
      setPopupPos(null)
    }
    // Stale-response guard: only the latest open applies its fetch result,
    // so rapidly opening A then B can never leave A's visibility on B's
    // popup (which would save A's settings under B's topicUri).
    const seq = ++settingsSeq.current
    try {
      const res = await api<{ visibility: MemberVisibility }>(
        `/api/v1/settings/topics?topicUri=${encodeURIComponent(topic.uri)}`,
      )
      if (seq !== settingsSeq.current) return
      setSettingsVis(memberVisibilityFromWire(res.visibility))
      setSettingsLoaded(true)
    } catch (e2) {
      if (seq !== settingsSeq.current) return
      setSettingsError(e2 instanceof APIError ? e2.message : 'failed to load settings')
    }
  }

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault()
    if (!settingsTopic || settingsBusy) return
    setSettingsBusy(true)
    setSettingsError(null)
    try {
      await api('/api/v1/settings/topics', {
        method: 'PUT',
        body: JSON.stringify({
          topicUri: settingsTopic.uri,
          visibility: memberVisibilityToWire(settingsVis),
        }),
      })
      setMessage(`visibility for ${settingsTopic.name} saved`)
      setSettingsTopic(null)
    } catch (e2) {
      // Rendered inside the popup: the global banner may be scrolled out
      // of view behind the fixed-position dialog.
      setSettingsError(e2 instanceof APIError ? e2.message : 'settings failed')
    } finally {
      setSettingsBusy(false)
    }
  }

  return {
    settingsTopic,
    setSettingsTopic,
    popupPos,
    settingsVis,
    setSettingsVis,
    settingsBusy,
    settingsError,
    settingsLoaded,
    settingsDialog,
    openSettings,
    saveSettings,
  }
}
