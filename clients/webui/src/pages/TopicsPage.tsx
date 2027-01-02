import { useCallback, useEffect, useRef } from 'react'
import { useNavigate } from '../lib/router'
import { PersonaTiles } from '../components/PersonaTiles'
import { DiscoverySection } from '../components/DiscoverySection'
import { TopicList } from './topics/TopicList'
import { CreateTopicForm } from './topics/CreateTopicForm'
import { JoinForms } from './topics/JoinForms'
import { SettingsDialog } from './topics/SettingsDialog'
import { AdminRequestsDialog } from './topics/AdminRequestsDialog'
import { MessagesPanel } from './topics/MessagesPanel'
import { useTopicSearch } from './topics/useTopicSearch'
import { useSubscriptions } from './topics/useSubscriptions'
import { useTopicForms } from './topics/useTopicForms'
import { useAdminRequests } from './topics/useAdminRequests'
import { useInvites } from './topics/useInvites'
import { useSettingsDialog } from './topics/useSettingsDialog'
import { useMessagesPanel } from './topics/useMessagesPanel'
import type { Topic } from '../types'

// The topics page (vibe-topics #152): a thin orchestrator — the list,
// create form, join forms, settings dialog, admin dialog and messages
// panel live in ./topics/, and their state is grouped in the ./topics/
// use*.ts hooks. The props signature is unchanged so the page also renders
// standalone.
export function TopicsPage({
  setMessage,
  onSubscriptionsChanged,
  onOpenProfile,
  routeTopicName,
}: {
  setMessage: (m: string | null) => void
  onSubscriptionsChanged: () => void
  onOpenProfile: (did: string) => void
  // Set when rendered at /t/:name: the named topic's panel opens once it
  // is found in the listing.
  routeTopicName?: string
}) {
  const navigate = useNavigate()
  const listing = useTopicSearch()
  const subs = useSubscriptions(
    setMessage,
    onSubscriptionsChanged,
    listing.search,
    listing.parentUri,
    listing.runSearch,
  )
  const forms = useTopicForms(
    setMessage,
    listing.parentUri,
    listing.systemTopics,
    listing.parentByUri,
    listing.search,
    listing.runSearch,
    subs.refreshSubscribed,
    subs.markSubscribed,
  )
  const admin = useAdminRequests(setMessage)
  const invites = useInvites(setMessage)
  const settings = useSettingsDialog(setMessage)
  const panel = useMessagesPanel(setMessage)

  // #54: the uuid dead-end hint points at the hidden-topic form. The form
  // id is auto-filled from the search-time uuid suggestion (W42: never
  // over a manually typed value), and the hint button fills that same
  // search-time uuid (W44), scrolls to the form and focuses the code field
  // — only on click, so typing in the search box never loses focus.
  const hiddenTopicFormRef = useRef<HTMLFormElement | null>(null)
  const previewCodeRef = useRef<HTMLInputElement | null>(null)
  const { applyUuidSuggestion, fillPreviewUuid } = forms
  useEffect(() => {
    applyUuidSuggestion(listing.uuidSuggestion)
  }, [listing.uuidSuggestion, applyUuidSuggestion])
  const handleUuidHint = useCallback(() => {
    if (listing.uuidSuggestion) fillPreviewUuid(listing.uuidSuggestion)
    hiddenTopicFormRef.current?.scrollIntoView({ block: 'center' })
    previewCodeRef.current?.focus()
  }, [listing.uuidSuggestion, fillPreviewUuid])

  // /t/:name deep link: open the named topic's panel once it appears in
  // the listing (searching for it by name first if needed). Auto-opens
  // once per route param — closing the panel does not re-open it.
  const autoOpened = useRef<string | null>(null)
  const autoSearched = useRef<string | null>(null)
  useEffect(() => {
    if (!routeTopicName || autoOpened.current === routeTopicName || panel.openTopic) return
    const found = [...listing.results, ...listing.systemTopics].find((t) => t.name === routeTopicName)
    if (found) {
      autoOpened.current = routeTopicName
      void panel.openTopicMessages(found)
    } else if (autoSearched.current !== routeTopicName && listing.systemTopics.length > 0) {
      autoSearched.current = routeTopicName
      void listing.runSearch(routeTopicName, null)
    }
  }, [routeTopicName, listing, panel, listing.runSearch])

  // "view messages" opens the panel and puts the topic in the URL (/t/:name).
  function viewMessages(t: Topic) {
    void panel.openTopicMessages(t)
    navigate(`/t/${encodeURIComponent(t.name)}`)
  }

  return (
    <div>
      <div className="search">
        <input
          placeholder="search topics… (topic id for hidden topics)"
          value={listing.search}
          onChange={(e) => listing.setSearch(e.target.value)}
        />
        {listing.searching && <span>…</span>}
      </div>

      {!listing.parentUri && (
        <>
          <PersonaTiles systemTopics={listing.systemTopics} onEnter={listing.setParentUri} />
          <DiscoverySection
            activeSubtopics={listing.activeSubtopics}
            parentByUri={listing.parentByUri}
            subscriptions={subs.subscriptions}
            onEnterParent={listing.setParentUri}
            onSubscribe={(t) => void subs.handleSubscribe(t)}
            onUnsubscribe={(t) => void subs.handleUnsubscribe(t)}
            onOpenSettings={(t) => void settings.openSettings(t)}
          />
          <h2>all topics</h2>
        </>
      )}
      {listing.parentUri && (
        <div className="drilldown-bar">
          <button
            type="button"
            className="link-button"
            onClick={() => {
              listing.setParentUri(null)
              forms.setNewTopicParent('')
            }}
          >
            ← all topics
          </button>
          <strong aria-current="true">
            {listing.systemTopics.find((p) => p.uri === listing.parentUri)?.name || listing.parentUri}
          </strong>
        </div>
      )}
      <TopicList
        results={listing.results}
        searching={listing.searching}
        ranks={subs.ranks}
        subscriptions={subs.subscriptions}
        inviteInfo={invites.inviteInfo}
        focusOnMount={invites.focusOnMount}
        inviteFocusUri={invites.inviteFocusUri}
        parentByUri={listing.parentByUri}
        onDrillDown={listing.setParentUri}
        onOpenSettings={(t, e) => void settings.openSettings(t, e)}
        onSubscribe={(t) => void subs.handleSubscribe(t)}
        onUnsubscribe={(t) => void subs.handleUnsubscribe(t)}
        onAdminRequests={(t) => void admin.openAdminRequests(t)}
        onInviteLoad={(uri) => void invites.loadInviteInfo(uri)}
        onGenerateInvite={(t) => void invites.handleGenerateInvite(t)}
        onInvitePerson={(t, target) => void invites.handleInvitePerson(t, target)}
        invitePersonBusy={invites.invitePersonBusy}
        swapRanks={(from, to, fromPos, toPos) => void subs.swapRanks(from, to, fromPos, toPos)}
        searchError={listing.searchError}
        uuidSuggestion={listing.uuidSuggestion}
        onUuidHint={handleUuidHint}
      />

      <CreateTopicForm
        systemTopics={listing.systemTopics}
        newTopicParent={forms.newTopicParent}
        setNewTopicParent={forms.setNewTopicParent}
        newTopicName={forms.newTopicName}
        setNewTopicName={forms.setNewTopicName}
        newTopicDesc={forms.newTopicDesc}
        setNewTopicDesc={forms.setNewTopicDesc}
        visMode={forms.visMode}
        setVisMode={forms.setVisMode}
        visRoles={forms.visRoles}
        toggleVisRole={forms.toggleVisRole}
        selectedParent={forms.selectedParent}
        onCreate={(e) => void forms.handleCreateTopic(e)}
      />
      {admin.adminTopic && (
        <AdminRequestsDialog
          topic={admin.adminTopic}
          joinRequests={admin.joinRequests}
          decideBusy={admin.decideBusy}
          onDecide={(uri, approve) => void admin.handleDecideJoinRequest(uri, approve)}
          onClose={() => admin.setAdminTopic(null)}
        />
      )}
      {settings.settingsTopic && (
        <SettingsDialog
          topic={settings.settingsTopic}
          popupPos={settings.popupPos}
          settingsVis={settings.settingsVis}
          setSettingsVis={settings.setSettingsVis}
          settingsBusy={settings.settingsBusy}
          settingsError={settings.settingsError}
          settingsLoaded={settings.settingsLoaded}
          settingsDialog={settings.settingsDialog}
          subscribed={subs.subscriptions.includes(settings.settingsTopic.uri)}
          onClose={() => settings.setSettingsTopic(null)}
          onViewMessages={viewMessages}
          onSave={(e) => void settings.saveSettings(e)}
          onOwnershipChanged={() => {
            // webui#113 R2 n5: after an accepted handover the list and
            // subscriptions still show the old owner until the index
            // moves — refresh both, and re-search unconditionally (not
            // only when a route topic is set).
            void subs.refreshSubscribed()
            void listing.runSearch(listing.search, listing.parentUri)
          }}
          onArchiveChanged={() => {
            // #91 slice C: after an archive/unarchive/delete the list
            // still shows the old state until the index moves — refresh
            // both, same as the handover refresh. ArchiveSection polls
            // the topic until it is gone before calling this on delete.
            void subs.refreshSubscribed()
            void listing.runSearch(listing.search, listing.parentUri)
          }}
          onGuidanceChanged={() => {
            // #242 slice 3: after a guidance save the list snapshot
            // still shows the old fields until the index moves — refresh
            // the search so the NEXT panel open picks up the new values.
            // An already-open panel keeps its snapshot (panel.openTopic
            // is set only by openTopicMessages); the server remains the
            // authority on the saved values.
            void listing.runSearch(listing.search, listing.parentUri)
          }}
        />
      )}
      <JoinForms
        joinCode={forms.joinCode}
        setJoinCode={forms.setJoinCode}
        onJoinByCode={(e) => void forms.handleJoinByCode(e)}
        previewUuid={forms.previewUuid}
        setPreviewUuid={forms.setPreviewUuid}
        previewCode={forms.previewCode}
        setPreviewCode={forms.setPreviewCode}
        previewBusy={forms.previewBusy}
        onPreviewByCode={(e) => void forms.handlePreviewByCode(e)}
        previewTopic={forms.previewTopic}
        applyNote={forms.applyNote}
        setApplyNote={forms.setApplyNote}
        applyBusy={forms.applyBusy}
        onApplyToTopic={(e) => void forms.handleApplyToTopic(e)}
        onClosePreview={() => forms.setPreviewTopic(null)}
        hiddenTopicFormRef={hiddenTopicFormRef}
        previewCodeRef={previewCodeRef}
      />

      {panel.openTopic && (
        <MessagesPanel
          openTopic={panel.openTopic}
          onClose={() => {
            panel.setOpenTopic(null)
            if (routeTopicName) navigate('/topics')
          }}
          messagesHeading={panel.messagesHeading}
          postSubject={panel.postSubject}
          setPostSubject={panel.setPostSubject}
          postUrl={panel.postUrl}
          setPostUrl={panel.setPostUrl}
          postContent={panel.postContent}
          setPostContent={panel.setPostContent}
          postMedia={panel.postMedia}
          setPostMedia={panel.setPostMedia}
          hashtags={panel.hashtags}
          onPost={(e, topic) => void panel.handlePost(e, topic)}
          messages={panel.messages}
          setMessages={panel.setMessages}
          authorAvatars={panel.authorAvatars}
          onOpenProfile={onOpenProfile}
          deleteBusy={panel.deleteBusy}
          moderators={panel.moderators}
          onDeleteMessage={(m) => void panel.handleDeleteMessage(m)}
          onReload={(m, next) => {
            if (!panel.openTopic) return
            if (typeof next === 'object' && next !== null && 'voted' in next) {
              void panel.openTopicMessages(panel.openTopic, undefined, { uri: m.uri, voted: next.voted })
            } else {
              void panel.openTopicMessages(panel.openTopic, { uri: m.uri, emoji: (next as string) || '' })
            }
          }}
          nextCursor={panel.nextCursor}
          moreBusy={panel.moreBusy}
          onShowMore={() => void panel.showMoreMessages()}
          setMessage={setMessage}
        />
      )}
    </div>
  )
}
