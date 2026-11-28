import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import type { Topic } from '../../types'
import { TOPIC_UUID_RE, topicFromWire } from '../../lib/topics'

// Topics-page listing state (vibe-topics #152): search box, results,
// drill-down parent, system topics and discovery. Grouped out of
// TopicsPage.
export function useTopicSearch() {
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<Topic[]>([])
  // TOPICS_PAGE_LIMIT: one shared page size for the topics-page fetches
  // (system topics, discovery, search) so the sections agree.
  const TOPICS_PAGE_LIMIT = 25
  // Discovery: active subtopics (recent message activity) — the entry
  // point for undecided users before they choose a persona.
  const [activeSubtopics, setActiveSubtopics] = useState<Topic[]>([])
  // Subtopic drill-down: when set, the search lists the children of this
  // system topic (parentUri filter from the topics-api contract) instead
  // of the default listing. Stored by URI for stable effect deps; the
  // full object is resolved from systemTopics.
  const [parentUri, setParentUri] = useState<string | null>(null)
  // System topics are fetched once per session (they are seed-defined
  // roots), independently of the visible listing — deriving them from
  // `results` broke inside drill-downs where results are children only.
  const [systemTopics, setSystemTopics] = useState<Topic[]>([])
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await api<{ topics: Topic[] }>(`/api/v1/topics?limit=${TOPICS_PAGE_LIMIT}`)
        if (!cancelled) {
          const sys = (res.topics || []).map(topicFromWire).filter((t) => t.isSystem)
          setSystemTopics(sys)
        }
      } catch {
        // system topics are seed-defined; a transient failure keeps the
        // previous list
      }
    })()
    return () => { cancelled = true }
  }, [])
  const [searching, setSearching] = useState(false)
  // #54: a failed search surfaces an error instead of keeping the previous
  // query's results; uuidSuggestion is the (lowercased) topic uuid from the
  // last completed root uuid search that found nothing — stored at search
  // time so the hint cannot pick up a half-edited search box (W44).
  const [searchError, setSearchError] = useState(false)
  const [uuidSuggestion, setUuidSuggestion] = useState<string | null>(null)
  // Lookup map for a subtopic's parent persona; built once per
  // systemTopics change instead of an O(n*m) find per render.
  const parentByUri = useMemo(
    () => new Map(systemTopics.map((p) => [p.uri, p])),
    [systemTopics],
  )
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await api<{ topics: Topic[] }>(`/api/v1/topics/active?limit=${TOPICS_PAGE_LIMIT}`)
        if (!cancelled) setActiveSubtopics((res.topics || []).map(topicFromWire))
      } catch (e) {
        // Discovery is best-effort, but distinguish "no active topics"
        // from "endpoint not deployed yet" in the console.
        console.warn('active-subtopics discovery unavailable', e)
      }
    })()
    return () => { cancelled = true }
  }, [])
  const debounceRef = useRef<number | undefined>(undefined)

  // At root, a query that looks like a topic UUID searches by identifier;
  // otherwise a name search (inside a drill-down only the child listing is
  // fetched). The uuid lookup finds an invited/hidden topic only for its
  // creator and members, and is empty for anyone else — see topics-api
  // docs/api.md, "Hidden topics: unlisted, not confidential". Outsiders use
  // the "hidden topic" form: preview by uuid + invitation code, then apply.
  const searchSeq = useRef(0)
  const runSearch = useCallback(async (raw: string, parent?: string | null) => {
    const seq = ++searchSeq.current
    setSearching(true)
    try {
      const q = raw.trim()
      const params = new URLSearchParams({ limit: '25' })
      // Precedence per the contract: uuid > parentUri > q — within a
      // drill-down only the child listing is fetched; name search and
      // uuid lookup are root-level operations.
      if (!parent && TOPIC_UUID_RE.test(q)) {
        params.set('uuid', q.toLowerCase())
      } else if (parent) {
        params.set('parentUri', parent)
      } else {
        params.set('q', q)
      }
      const res = await api<{ topics: Topic[] }>(`/api/v1/topics?${params.toString()}`)
      if (seq !== searchSeq.current) return
      const found = (res.topics || []).map(topicFromWire)
      setResults(found)
      setSearchError(false)
      // #54: root-level uuid lookup that found nothing — remember the uuid
      // (same copy is shown for unknown and hidden; the server keeps them
      // indistinguishable) so the empty state can offer the invitation
      // code path.
      const uuidQuery = !parent && TOPIC_UUID_RE.test(q)
      setUuidSuggestion(uuidQuery && found.length === 0 ? q.toLowerCase() : null)
    } catch {
      if (seq === searchSeq.current) {
        // #54: a rejected query must not show the previous query's results.
        setResults([])
        setUuidSuggestion(null)
        setSearchError(true)
      }
    } finally {
      if (seq === searchSeq.current) setSearching(false)
    }
  }, [])

  useEffect(() => {
    window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => void runSearch(search, parentUri), 250)
    return () => window.clearTimeout(debounceRef.current)
  }, [search, parentUri, runSearch])

  return {
    search,
    setSearch,
    results,
    searching,
    searchError,
    uuidSuggestion,
    parentUri,
    setParentUri,
    systemTopics,
    activeSubtopics,
    parentByUri,
    runSearch,
    TOPICS_PAGE_LIMIT,
  }
}
