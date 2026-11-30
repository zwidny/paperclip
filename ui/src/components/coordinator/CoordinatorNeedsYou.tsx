import { InboxLimitCards, InboxProviderLimit } from "./InboxProviderLimit";
import { InboxRunHistory } from "./InboxRunHistory";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, ChevronDown, FileText, Image as ImageIcon, Loader2, X } from "lucide-react";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { attentionCardType, type AttentionCloseMode, type AttentionItem, type AttentionPersonalView } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { attentionApi } from "@/api/attention";
import { agentsApi } from "@/api/agents";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { usePanel } from "@/context/PanelContext";
import { useSidebar } from "@/context/SidebarContext";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useAttentionCloseActions, useAttentionEveryoneAccess, useAttentionViewFeed, useClaimAttentionItem, useDismissAttentionReceipt } from "@/hooks/useAttentionViews";
import { useNavigate, useSearchParams } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { COORDINATOR_ASSIGNEE_PARAM, COORDINATOR_RECENT_DECISION_MS, DEFAULT_DECISION_HISTORY_SCOPE, coordinatorAssignee, coordinatorAssigneeNeedsEveryone, coordinatorAssigneeTarget, coordinatorAudienceKey, coordinatorCardDetail, coordinatorCardTitle, loadNeedsYouToolbar, needsYouToolbarStorageKey, openingCoordinatorAssignee, recentDecisionReceipts, saveNeedsYouToolbar, type CoordinatorAssignee, type NeedsYouGroup, type NeedsYouToolbar } from "@/lib/coordinator-attention";
import { attentionDetailLine, isInlineResolvable } from "@/lib/attention";
import { ATTENTION_VIEW_PARAM, EMPTY_ATTENTION_VIEW_COUNTS, attentionAudienceLineNamesResponders, parseAttentionView } from "@/lib/attention-views";
import { splitArchivedAttentionItems, splitStaleAttentionItems } from "@/lib/attention-close";
import { attentionObligationEvidence, foldAttentionObligations, inboxCardMatchesFilters, inboxProjectOptions } from "@/lib/attention-obligations";
import { buildCompanyUserLabelMap } from "@/lib/company-members";
import { AttentionCloseMenu, AttentionForOtherGate, AttentionHiddenChip, AttentionSnoozedGroup, AttentionStaleChip, AttentionStaleGroup } from "@/components/AttentionCloseMenu";
import { BudgetAlertActions, FailedRunActions } from "@/components/AttentionInlineVerbs";
import { AttentionInteractionResolver } from "@/components/AttentionInteractionResolver";
import { ApprovalResolver, JoinRequestResolver } from "@/components/AttentionQueueRow";
import { AttentionObligationEvidence } from "@/components/AttentionObligationEvidence";
import { DecisionHistoryPanel } from "@/components/DecisionHistoryPanel";
import { DecisionResolver } from "@/components/DecisionResolver";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { useSidePanelTabs } from "@/components/side-panel";
import { EmptyState } from "@/components/EmptyState";
import { InboxFilter } from "@/components/InboxFilter";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { parseCssTimeMs } from "@/components/task-chat/motion-tokens";
import { i18n, useTranslation } from "../../i18n";
import { timeAgo } from "@/lib/timeAgo";
import { CoordinatorDecisionReceipt as Receipt } from "./CoordinatorDecisionReceipt";
import { CoordinatorTaskMotion } from "./CoordinatorTaskCommitment";
import { CoordinatorReviewPanel, needsYouArtifact, needsYouArtifactLabel, needsYouMentionedArtifact, type NeedsYouArtifact } from "./CoordinatorReviewPanel";
import { BlockedTaskCardBody, RecoveryCardBody, ReviewTaskCardBody } from "./NeedsYouCardBodies";
import { NEEDS_YOU_SECTIONS, NeedsYouPanelRow, needsYouSection, type NeedsYouSection } from "./NeedsYouCardKit";
import { NeedsYouAudience, NeedsYouReceiptCard, NeedsYouRequester, NeedsYouTaskLink, NeedsYouTypeLabel, needsYouTaskRef } from "./NeedsYouCardParts";
import { CoordinatorNeedsYouSidePanel, needsYouReviewTab, needsYouReviewTabId, needsYouTabArtifact, type NeedsYouReviewPayload } from "./CoordinatorNeedsYouSidePanel";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { attentionVerbLabel } from "@/lib/attention-verb-label";

const inboxFolders = [
  { value: "needs", label: "Needs you", labelKey: "coordinator.needsYou.folder.needs", description: "Review open requests and decide what happens next.", descriptionKey: "coordinator.needsYou.folder.needsDescription" },
  { value: "waiting", label: "Waiting", labelKey: "coordinator.needsYou.folder.waiting", description: "See what you’ve snoozed and which tasks are waiting for an automatic retry.", descriptionKey: "coordinator.needsYou.folder.waitingDescription" },
  { value: "history", label: "History", labelKey: "coordinator.needsYou.folder.history", description: "Look back at past decisions and see what happened to failed runs.", descriptionKey: "coordinator.needsYou.folder.historyDescription" },
] as const;

/** Rule 7: a card that cannot answer inline links to the exact control, named by its verb. */
function openLabel(item: AttentionItem) {
  const verb = (item.decisionVerbs ?? []).find((candidate) => candidate.id === "open_recovery" || candidate.id === "inspect");
  return verb
    ? attentionVerbLabel(verb.id, verb.label)
    : i18n.t("coordinator.needsYou.openToReview", { defaultValue: "Open to review" });
}

/** Say each thing once (IA4): a quoted excerpt of the title is not a second line. */
function sameText(left: string, right: string) {
  const plain = (text: string) => text.trim().replace(/^[“"']+|[”"']+$/g, "").replace(/[.\s]+$/, "").trim().toLocaleLowerCase();
  const a = plain(left);
  const b = plain(right);
  return a === b || b.includes(`“${a}”`.toLocaleLowerCase()) || b.endsWith(a);
}

/** A document key as a name ("email-draft" → "Email draft") until its title loads. */
function documentKeyLabel(key: string) {
  const words = key.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

const EMPTY_VIEW_TEXT: Record<AttentionPersonalView, { key: string; defaultValue: string }> = {
  mine: { key: "coordinator.needsYou.caughtUp", defaultValue: "You're caught up." },
  unassigned: { key: "coordinator.needsYou.noCardsNeedOwner", defaultValue: "No cards need an owner." },
  company: { key: "coordinator.needsYou.noCompanyAlerts", defaultValue: "No company alerts right now." },
  archived: { key: "coordinator.needsYou.nothingArchived", defaultValue: "Nothing archived. Cards you archive or snooze for yourself show here." },
  all: { key: "coordinator.needsYou.noOpenCards", defaultValue: "No open cards for anyone." },
};

export function CoordinatorNeedsYou() {
  const { t } = useTranslation();
  const { selectedCompanyId } = useCompany();
  const { userId } = useCoordinatorWorkspaceEnabled();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { openPanel, closePanel, panelVisible, setPanelVisible } = usePanel();
  const { isMobile } = useSidebar();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkDecisionId = searchParams.get("decisionId");
  const toolbarKey = needsYouToolbarStorageKey(selectedCompanyId, userId);
  const [toolbarState, setToolbarState] = useState(() => ({ key: toolbarKey, toolbar: loadNeedsYouToolbar(toolbarKey) }));
  const toolbar = toolbarState.key === toolbarKey ? toolbarState.toolbar : loadNeedsYouToolbar(toolbarKey);
  useEffect(() => {
    setToolbarState(current => current.key === toolbarKey ? current : { key: toolbarKey, toolbar: loadNeedsYouToolbar(toolbarKey) });
  }, [toolbarKey]);
  const keepToolbar = (patch: Partial<NeedsYouToolbar>) => {
    setToolbarState({ key: toolbarKey, toolbar: { ...toolbar, ...patch } });
    saveNeedsYouToolbar(toolbarKey, { ...loadNeedsYouToolbar(toolbarKey), ...patch });
  };
  const clearToolbarFilters = useCallback(() => setToolbarState(current => ({ key: toolbarKey,
    toolbar: { ...(current.key === toolbarKey ? current.toolbar : loadNeedsYouToolbar(toolbarKey)), agentId: "", project: null } })), [toolbarKey]);
  const folder = searchParams.get("folder");
  const historyOpen = folder === "history";
  const waitingOpen = folder === "waiting";
  const { everyone, settled: everyoneSettled } = useAttentionEveryoneAccess(selectedCompanyId);
  const requestedView = searchParams.get(ATTENTION_VIEW_PARAM) || null;
  const awaitingEveryone = !waitingOpen && !everyoneSettled
    && (requestedView ? requestedView === "all" : coordinatorAssigneeNeedsEveryone(openingCoordinatorAssignee(toolbar.assignee, true)));
  const mayOpenEveryone = everyone || awaitingEveryone;
  const opening = coordinatorAssigneeTarget(openingCoordinatorAssignee(toolbar.assignee, mayOpenEveryone), userId);
  const view = requestedView ? parseAttentionView(requestedView, { everyone: mayOpenEveryone }) : opening.view;
  // Everyone can be narrowed to one person (PAP-775); the person lives in the URL too.
  const forUserId = waitingOpen || view !== "all" ? null : requestedView ? searchParams.get(COORDINATOR_ASSIGNEE_PARAM) : opening.forUserId;
  const setView = useCallback((next: typeof view | null, person: string | null = null) => setSearchParams(current => {
    const params = new URLSearchParams(current);
    params.delete("folder");
    if (next) params.set(ATTENTION_VIEW_PARAM, next); else params.delete(ATTENTION_VIEW_PARAM);
    if (person) params.set(COORDINATOR_ASSIGNEE_PARAM, person); else params.delete(COORDINATOR_ASSIGNEE_PARAM);
    return params;
  }, { replace: true }), [setSearchParams]);
  const assignee = coordinatorAssignee(view, forUserId);
  const reducedMotion = useReducedMotion();
  const [query, setQuery] = useState("");
  const [waitingFilters, setWaitingFilters] = useState({ agentId: "", projectId: "" });
  const changeFolder = (next: "needs" | "waiting" | "history") => {
    setQuery("");
    setWaitingFilters({ agentId: "", projectId: "" });
    setSearchParams(current => {
      const params = new URLSearchParams(current);
      params.delete(ATTENTION_VIEW_PARAM); params.delete(COORDINATOR_ASSIGNEE_PARAM);
      if (next === "needs") params.delete("folder"); else params.set("folder", next);
      return params;
    });
  };
  // Focus (PAP-770): documents a card asks about open as side-panel tabs, the
  // same chrome as task detail. Decision history is a main-pane view instead.
  const reviewTabs = useSidePanelTabs<NeedsYouReviewPayload>({ initialState: { tabs: [], activeTabId: null } });
  const [reviewPanelOpen, setReviewPanelOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [settling, setSettling] = useState<AttentionItem[]>([]);
  const [savedIds, setSavedIds] = useState<Map<string, { version: number; fingerprint: string; closed: boolean }>>(() => new Map());
  // The Stale (N) group starts collapsed in each view; the Archived view's
  // Snoozed group starts open (PAP-749 plan §3).
  const [staleOpen, setStaleOpen] = useState(false);
  const [snoozedOpen, setSnoozedOpen] = useState(true);
  useEffect(() => { setSettling([]); setSavedIds(new Map()); setStaleOpen(false); setSnoozedOpen(true); }, [selectedCompanyId, userId, view, folder]);
  useEffect(() => { setWaitingFilters({ agentId: "", projectId: "" }); }, [selectedCompanyId, userId, folder]);
  const archivedView = view === "archived";
  const [renderLimit, setRenderLimit] = useState(40);
  // Keyed by person and view; the For you key is the one the badge reads.
  const feed = useAttentionViewFeed(selectedCompanyId, waitingOpen ? "waiting" : view, { enabled: waitingOpen || !awaitingEveryone });
  useEffect(() => {
    setSavedIds(current => {
      const pending = new Map([...current].filter(([, hidden]) => hidden.closed || hidden.version === feed.dataUpdatedAt));
      return pending.size === current.size ? current : pending;
    });
  }, [feed.dataUpdatedAt]);
  const feedView = useQueryView(feed);
  const feedWaiting = feedView.kind === "loading" || feedView.kind === "reconnecting";
  const viewCounts = feed.data?.viewCounts ?? EMPTY_ATTENTION_VIEW_COUNTS;
  const claim = useClaimAttentionItem(selectedCompanyId);
  const receiptActions = useDismissAttentionReceipt(selectedCompanyId);
  const directory = useQuery({ queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId!), queryFn: () => accessApi.listUserDirectory(selectedCompanyId!), enabled: !!selectedCompanyId });
  const userLabelMap = useMemo(() => buildCompanyUserLabelMap(directory.data?.users), [directory.data?.users]);
  // A closed card leaves the list at once; a withdrawn one comes back as a
  // receipt in Recent Decisions after the history refetch. In the Archived
  // view a new snooze time keeps the card (it only changes group), and a
  // restored card leaves it; elsewhere an Undo brings the card straight back.
  const hideCard = useCallback((item: AttentionItem, closed = false) => {
    setSavedIds(current => new Map(current).set(`${item.sourceKind}:${item.subject.id}`, { version: feed.dataUpdatedAt, fingerprint: item.changeFingerprint, closed }));
  }, [feed.dataUpdatedAt]);
  const showCard = useCallback((item: AttentionItem) => {
    setSavedIds(current => { const next = new Map(current); next.delete(`${item.sourceKind}:${item.subject.id}`); return next; });
  }, []);
  const onCardClosed = useCallback((item: AttentionItem, mode: AttentionCloseMode) => {
    if (archivedView && mode !== "withdraw") return;
    hideCard(item, mode === "withdraw");
  }, [archivedView, hideCard]);
  const onCardRestored = useCallback((item: AttentionItem) => (archivedView ? hideCard : showCard)(item), [archivedView, hideCard, showCard]);
  const closeActions = useAttentionCloseActions(selectedCompanyId, { userLabelMap, onClosed: onCardClosed, onRestored: onCardRestored });
  const agentQuery = useQuery({ queryKey: queryKeys.agents.list(selectedCompanyId!), queryFn: () => agentsApi.list(selectedCompanyId!), enabled: !!selectedCompanyId });
  // History has one home, the main-pane Decision history view (PAP-775, IA3/IA4).
  // The newest page is read here only so an answered card can turn into its
  // receipt in place before it leaves, and so a card already answered elsewhere
  // never shows twice.
  const recent = useQuery({ queryKey: [...queryKeys.attention(selectedCompanyId!), "history", "recent", DEFAULT_DECISION_HISTORY_SCOPE],
    queryFn: () => attentionApi.history(selectedCompanyId!, { limit: 100, scope: DEFAULT_DECISION_HISTORY_SCOPE, since: new Date(Date.now() - COORDINATOR_RECENT_DECISION_MS).toISOString() }), enabled: !!selectedCompanyId, refetchOnWindowFocus: true });
  const agentMap = useMemo(() => new Map((agentQuery.data ?? []).map((agent) => [agent.id, agent])), [agentQuery.data]);
  const activeAgentId = waitingOpen ? waitingFilters.agentId : toolbar.agentId;
  const agentFilter = agentMap.has(activeAgentId) ? activeAgentId : "";
  const projectFilter = waitingOpen ? waitingFilters.projectId : toolbar.project?.id ?? "";
  const groupBy = toolbar.groupBy;
  const recentItems = useMemo(() => recentDecisionReceipts(recent.data?.items ?? [], now), [recent.data, now]);
  const settlingIds = useMemo(() => new Set(settling.map(item => `${item.sourceKind}:${item.subject.id}`)), [settling]);
  // One card for each obligation (PAP-749 Rule 11): evidence folds into its
  // lead before the page hides, splits or groups anything.
  const obligations = useMemo(() => foldAttentionObligations(feed.data?.items ?? []), [feed.data]);
  const pendingItems = useMemo(() => {
    const receipts = new Set(recentItems.map((item) => item.id));
    const items = new Map(obligations.cards.map((item) => [`${item.sourceKind}:${item.subject.id}`, item]));
    for (const item of settling) if (!items.has(`${item.sourceKind}:${item.subject.id}`)) items.set(`${item.sourceKind}:${item.subject.id}`, item);
    return [...items].filter(([key, item]) => {
      const hidden = savedIds.get(key);
      const locallyHidden = hidden && (hidden.closed ? hidden.fingerprint === item.changeFingerprint : hidden.version === feed.dataUpdatedAt);
      return settlingIds.has(key) || (!receipts.has(key) && !locallyHidden);
    }).map(([, item]) => item);
  }, [obligations, settling, settlingIds, recentItems, savedIds, feed.dataUpdatedAt]);
  const filtered = useMemo(() => pendingItems.filter((item) => {
    if (forUserId && coordinatorAudienceKey(item) !== `user:${forUserId}`) return false;
    return inboxCardMatchesFilters(obligations, item, { query, agentId: agentFilter, agentName: agentMap.get(agentFilter)?.name, projectId: projectFilter });
  }).sort((a, b) => Date.parse(b.activityAt) - Date.parse(a.activityAt)), [pendingItems, obligations, agentFilter, projectFilter, forUserId, query, agentMap]);
  // Stale cards go to the collapsed group at the bottom of each view (Rule 10).
  // The Archived view keeps stale cards in place with their chip, and puts
  // snoozed cards in their own group (plan §3).
  const { current: currentItems, stale: staleItems, snoozed: snoozedItems } = useMemo(() => {
    if (archivedView) {
      const { archived, snoozed } = splitArchivedAttentionItems(filtered);
      return { current: archived, stale: [] as AttentionItem[], snoozed };
    }
    return { ...splitStaleAttentionItems(filtered), snoozed: [] as AttentionItem[] };
  }, [archivedView, filtered]);
  const groups = useMemo(() => {
    const result = new Map<string, AttentionItem[]>();
    for (const item of currentItems.slice(0, renderLimit)) {
      const label = groupBy === "type" ? needsYouSection(item) : groupBy === "task" ? item.relatedIssue?.identifier ?? item.relatedIssue?.title ?? t("coordinator.needsYou.otherDecisions", { defaultValue: "Other decisions" })
        : groupBy === "agent" ? item.originAgentName ?? t("coordinator.needsYou.otherAgents", { defaultValue: "Other agents" }) : groupBy === "project" ? item.project?.name ?? t("properties.noProject", { defaultValue: "No project" }) : "";
      result.set(label, [...(result.get(label) ?? []), item]);
    }
    // By type, decisions come before problems (Paper "A · Compact cards").
    return groupBy === "type" ? [...result].sort(([a], [b]) => (a === "decisions" ? 0 : 1) - (b === "decisions" ? 0 : 1)) : [...result];
  }, [currentItems, groupBy, renderLimit, t]);
  useEffect(() => {
    if (!deepLinkDecisionId || !selectedCompanyId) return;
    if (!pendingItems.some(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId)) {
      if (!feedWaiting && everyone && view !== "all") setView("all");
      return;
    }
    // A saved decision link takes precedence over local toolbar filters and the
    // rendering window. Consume it only after its actual card has mounted.
    if (query || toolbar.agentId || projectFilter) { setQuery(""); clearToolbarFilters(); return; }
    if (forUserId) { setView("all"); return; }
    if (staleItems.some(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId)) setStaleOpen(true);
    const index = currentItems.findIndex(item => item.sourceKind === "decision" && item.subject.id === deepLinkDecisionId);
    if (index >= renderLimit) { setRenderLimit(Math.ceil((index + 1) / 40) * 40); return; }
    const card = document.getElementById(`coordinator-decision-${deepLinkDecisionId}`);
    if (!card) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
    setSearchParams(current => { const next = new URLSearchParams(current); next.delete("decisionId"); return next; }, { replace: true });
  }, [deepLinkDecisionId, selectedCompanyId, pendingItems, currentItems, staleItems, feedWaiting, everyone, view, query, toolbar.agentId, projectFilter, forUserId, setView, clearToolbarFilters, renderLimit, reducedMotion, setSearchParams]);
  const keptProjectId = waitingOpen ? undefined : toolbar.project?.id;
  const keptProjectName = waitingOpen ? undefined : toolbar.project?.name;
  const projects = useMemo(() => {
    const entries = inboxProjectOptions(obligations, pendingItems, recentItems);
    if (keptProjectId && !entries.some(([id]) => id === keptProjectId)) {
      return [...entries, [keptProjectId, keptProjectName || t("coordinator.needsYou.unnamedProject", { defaultValue: "Unnamed project" })] as const];
    }
    return entries;
  }, [obligations, pendingItems, recentItems, keptProjectId, keptProjectName, t]);
  const chooseAgent = (agentId: string) => waitingOpen
    ? setWaitingFilters(current => ({ ...current, agentId }))
    : keepToolbar({ agentId });
  const chooseProject = (id: string) => waitingOpen
    ? setWaitingFilters(current => ({ ...current, projectId: id }))
    : keepToolbar({ project: id ? { id, name: projects.find(([projectId]) => projectId === id)?.[1] ?? t("coordinator.needsYou.unnamedProject", { defaultValue: "Unnamed project" }) } : null });
  // Assigned to you, everyone the viewer may see, one person, no owner yet, or company alerts.
  const assigneeOptions = useMemo(() => {
    const people = [...userLabelMap].filter(([id]) => id !== userId).sort(([, a], [, b]) => a.localeCompare(b));
    return [
      { value: "me" as CoordinatorAssignee, label: t("coordinator.needsYou.assigneeMine", { defaultValue: "Assigned to you" }) },
      ...(mayOpenEveryone ? [{ value: "all" as CoordinatorAssignee, label: t("coordinator.needsYou.assigneeAll", { defaultValue: "All assignees" }) }, ...people.map(([id, name]) => ({ value: `user:${id}` as CoordinatorAssignee, label: name }))] : []),
      { value: "unassigned" as CoordinatorAssignee, label: t("coordinator.needsYou.assigneeUnassigned", { defaultValue: "No owner yet" }) },
      { value: "company" as CoordinatorAssignee, label: t("coordinator.needsYou.assigneeCompany", { defaultValue: "Company alerts" }) },
    ];
  }, [userLabelMap, userId, mayOpenEveryone, t]);
  const chooseAssignee = (value: CoordinatorAssignee) => {
    const target = coordinatorAssigneeTarget(value, userId);
    keepToolbar({ assignee: value });
    setView(target.view, target.forUserId);
  };
  const showHistory = () => changeFolder("history");
  // Cards whose artifact can open beside them: the + launcher lists these.
  const reviewable = useMemo(() => pendingItems.filter(item => !!needsYouArtifact(item)), [pendingItems]);
  const { openTab: openReviewTab, closeTab: closeReviewTab, selectTab: selectReviewTab, reorderTabs: reorderReviewTabs, resetTabs: resetReviewTabs } = reviewTabs;
  const showReview = useCallback((item: AttentionItem, artifact?: NeedsYouArtifact | null) => {
    openReviewTab(needsYouReviewTab(item, artifact));
    setReviewPanelOpen(true);
    if (!isMobile) setPanelVisible(true);
  }, [isMobile, openReviewTab, setPanelVisible]);
  // The frame's close control hides the panel; its tabs come back with the next Review.
  useEffect(() => { if (!isMobile && !panelVisible) setReviewPanelOpen(false); }, [isMobile, panelVisible]);
  // A resolved or closed card's tabs close with it.
  useEffect(() => {
    const open = new Set(pendingItems.map(item => item.id));
    for (const tab of reviewTabs.tabs) if (!open.has(tab.payload.itemId)) closeReviewTab(tab.id);
  }, [pendingItems, reviewTabs.tabs, closeReviewTab]);
  useEffect(() => { setBreadcrumbs([{ label: t("nav.inbox", { defaultValue: "Inbox" }) }]); }, [setBreadcrumbs, t]);
  useEffect(() => {
    if (isMobile && reviewPanelOpen && reviewTabs.tabs.length === 0) setReviewPanelOpen(false);
  }, [isMobile, reviewPanelOpen, reviewTabs.tabs.length]);
  useEffect(() => { setBreadcrumbs([{ label: t("nav.inbox", { defaultValue: "Inbox" }) }]); }, [setBreadcrumbs, t]);
  useEffect(() => {
    setSettling([]); setReviewPanelOpen(false); resetReviewTabs({ tabs: [], activeTabId: null }); setNow(Date.now()); closePanel();
    return closePanel;
  }, [selectedCompanyId, closePanel, resetReviewTabs]);
  useEffect(() => {
    if (!selectedCompanyId || isMobile || !reviewPanelOpen) { closePanel(); return; }
    openPanel(<CoordinatorNeedsYouSidePanel tabs={reviewTabs.tabs} activeTabId={reviewTabs.activeTabId} items={pendingItems} reviewable={reviewable}
      onSelectTab={selectReviewTab} onCloseTab={closeReviewTab} onReorderTabs={reorderReviewTabs} onOpenItem={item => showReview(item)}
      renderReview={(item, tab) => { const artifact = needsYouTabArtifact(item, tab.payload); return artifact ? <CoordinatorReviewPanel key={tab.id} companyId={selectedCompanyId} item={item} artifact={artifact}
        agentMap={agentMap} currentUserId={userId} userLabelMap={userLabelMap} onOpenTask={navigate} onResolved={() => closeReviewTab(tab.id)} /> : null; }} />);
  }, [reviewPanelOpen, reviewTabs.tabs, reviewTabs.activeTabId, pendingItems, reviewable, selectedCompanyId, isMobile, agentMap, userId, userLabelMap, navigate, openPanel, closePanel, selectReviewTab, closeReviewTab, reorderReviewTabs, showReview]);
  useEffect(() => {
    const next = recentItems.reduce((earliest, item) => Math.min(earliest, Date.parse(item.resolvedAt) + COORDINATOR_RECENT_DECISION_MS), Infinity);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [recentItems]);
  const onResolved = (item: AttentionItem) => {
    const id = `${item.sourceKind}:${item.subject.id}`;
    hideCard(item, true);
    setSettling(current => current.some(entry => entry.id === item.id) ? current : [...current, item]);
    void recent.refetch().then(result => {
      if (result.isError) setSettling(current => current.filter(entry => `${entry.sourceKind}:${entry.subject.id}` !== id));
    });
    void feed.refetch();
  };
  const duration = typeof document === "undefined" ? 0 : parseCssTimeMs(getComputedStyle(document.documentElement).getPropertyValue("--motion-duration-base")) / 1_000;
  const renderCard = (item: AttentionItem) => {
    const issueId = item.relatedIssue?.id ?? String(item.subject.metadata?.issueId ?? "");
    const interaction = item.sourceKind === "issue_thread_interaction" && isInlineResolvable(item) && issueId;
    const decision = item.sourceKind === "decision" && isInlineResolvable(item);
    const stalledReview = item.sourceKind === "review" && item.subject.kind === "issue" && isInlineResolvable(item) && item.subject.metadata?.reviewAttentionState === "stalled";
    const failedRun = item.sourceKind === "failed_run" && isInlineResolvable(item);
    const budget = item.sourceKind === "budget_alert" && isInlineResolvable(item);
    // PAP-775 (UX1): approvals and join requests are answered on the card.
    const approval = item.sourceKind === "approval" && isInlineResolvable(item);
    const joinRequest = item.sourceKind === "join_request" && isInlineResolvable(item);
    const taskRef = needsYouTaskRef(item);
    // null when there is no task, so the footer keeps its actions on the right (UI4).
    const taskLink = taskRef?.href ? <NeedsYouTaskLink task={taskRef} onOpen={navigate} /> : null;
    const id = `${item.sourceKind}:${item.subject.id}`;
    const receipt = settlingIds.has(id) ? recentItems.find(entry => entry.id === id) : undefined;
    const phase = !receipt ? "pending" : ["cancelled", "expired"].includes(receipt.outcome) ? "closed" : "resolved";
    const refetchAll = () => { void feed.refetch(); void recent.refetch(); };
    // Focus (PAP-770, PAP-775 IA5): a card about an artifact opens it beside the card.
    const artifact = needsYouArtifact(item);
    // The card stays highlighted while any of its artifacts is open beside it (UI9).
    const panelOpen = reviewPanelOpen && (isMobile || panelVisible);
    const activeTab = panelOpen ? reviewTabs.tabs.find(tab => tab.id === reviewTabs.activeTabId) : undefined;
    const reviewing = !!activeTab && activeTab.payload.itemId === item.id;
    const reviewingOwn = !!artifact && panelOpen && reviewTabs.activeTabId === needsYouReviewTabId(item);
    // The artifact opens beside the card from the first row of its context panel (IA5).
    const artifactRow = artifact && artifact.kind !== "approval" ? <NeedsYouPanelRow
      icon={artifact.kind === "images" ? <ImageIcon /> : <FileText />}
      title={artifact.kind === "document" && !artifact.title ? (artifact.key === "plan" ? t("coordinator.needsYou.planLabel", { defaultValue: "Plan" }) : documentKeyLabel(artifact.key)) : needsYouArtifactLabel(artifact)}
      meta={isMobile
        ? reviewingOwn ? t("coordinator.needsYou.showingDetails", { defaultValue: "Showing details" }) : t("coordinator.needsYou.viewDetails", { defaultValue: "View details" })
        : reviewingOwn ? t("coordinator.needsYou.openInSidebarShowing", { defaultValue: "Open in sidebar · Showing" }) : t("coordinator.needsYou.openInSidebar", { defaultValue: "Open in sidebar" })}
      label={isMobile
        ? reviewingOwn
          ? t("coordinator.needsYou.closeArtifact", { defaultValue: "Close {{artifact}}", artifact: needsYouArtifactLabel(artifact) })
          : t("coordinator.needsYou.openArtifact", { defaultValue: "Open {{artifact}}", artifact: needsYouArtifactLabel(artifact) })
        : reviewingOwn
          ? t("coordinator.needsYou.closeArtifactInSidebar", { defaultValue: "Close {{artifact}} in the sidebar", artifact: needsYouArtifactLabel(artifact) })
          : t("coordinator.needsYou.openArtifactInSidebar", { defaultValue: "Open {{artifact}} in the sidebar", artifact: needsYouArtifactLabel(artifact) })}
      onOpen={() => reviewingOwn ? closeReviewTab(needsYouReviewTabId(item)) : showReview(item)} /> : null;
    // A plan, document, approval or attachment the card links to opens as a
    // side-panel tab beside the card, not a page change (PAP-775, IA5).
    // A modified click still opens the link itself.
    const openMentionedDocument = (event: ReactMouseEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
      const mentioned = link ? needsYouMentionedArtifact(link.getAttribute("href")!, link.textContent) : null;
      if (!mentioned) return;
      event.preventDefault();
      showReview(item, mentioned);
    };
    const title = coordinatorCardTitle(item);
    const detail = coordinatorCardDetail(item, attentionDetailLine(item));
    // The ask, with one plain line under it (UI1).
    const heading = <div className={cn("space-y-1.5", ANALYTICS_MASK_CLASS)}><h2>{title}</h2>{detail && !sameText(detail, title) ? <p className="text-sm text-muted-foreground">{detail}</p> : null}</div>;
    const footerContext = <AttentionObligationEvidence item={item} evidence={attentionObligationEvidence(obligations, item)} />;
    const type = attentionCardType(item);
    return <motion.div id={item.sourceKind === "decision" ? `coordinator-decision-${item.subject.id}` : undefined} tabIndex={item.sourceKind === "decision" ? -1 : undefined} layout={reducedMotion ? false : "position"} layoutId={reducedMotion ? undefined : id} transition={{ duration }} key={id}>
    <CoordinatorTaskMotion eventId={`decision:${selectedCompanyId}:${userId}:${id}`} phase={phase} createdAt={item.activityAt} className="coordinator-decision-motion"
      onSettled={() => setSettling(current => current.filter(entry => `${entry.sourceKind}:${entry.subject.id}` !== id))}>
    {receipt ? <Receipt item={receipt} onOpen={navigate} userLabelMap={userLabelMap} /> : <article onClickCapture={openMentionedDocument}
      className="coordinator-decision-card space-y-3"
      data-attention-card={item.id} data-card-type={type} data-card-kind={needsYouSection(item) === "problems" ? "problem" : "decision"} data-reviewing={reviewing || undefined}>
      {/* What to do (with whose card it is) on the left; who asked, when, and ⋯ on the right (Paper "A · Compact cards"). */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          {item.providerLimit ? <span className="text-sm font-medium">Provider usage limit</span> : <NeedsYouTypeLabel item={item} currentUserId={userId} userLabelMap={userLabelMap} />}
          <AttentionHiddenChip item={item} />
          <AttentionStaleChip item={item} />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-3" data-attention-context>
          <NeedsYouAudience item={item} currentUserId={userId} userLabelMap={userLabelMap} onClaim={entry => claim.mutate(entry)} claiming={claim.isPending && claim.variables?.id === item.id} />
          <NeedsYouRequester item={item} agentMap={agentMap} userLabelMap={userLabelMap} currentUserId={userId} />
          <time dateTime={item.activityAt} title={new Date(item.activityAt).toLocaleString()} className="shrink-0 text-xs leading-4.5 text-muted-foreground">{timeAgo(item.activityAt)}</time>
          <AttentionCloseMenu item={item} currentUserId={userId} userLabelMap={userLabelMap}
          busy={closeActions.closingItemId === item.id || closeActions.transferringItemId === item.id}
          onWithdraw={(entry, reason) => closeActions.close({ item: entry, mode: "withdraw", reason })}
          onArchive={entry => closeActions.close({ item: entry, mode: "archive" })}
          onSnooze={(entry, until) => closeActions.close({ item: entry, mode: "snooze", until })}
          onTransfer={(entry, target) => closeActions.transfer({ item: entry, userId: target })}
          onRestore={archivedView || item.dismissal?.isActive ? entry => void closeActions.restore(entry) : undefined} />
        </div>
      </div>
      <AttentionForOtherGate item={item} currentUserId={userId} userLabelMap={userLabelMap}>
      {item.providerLimit ? <InboxProviderLimit item={item} evidence={attentionObligationEvidence(obligations, item)} />
        : interaction ? <AttentionInteractionResolver footerSlot={taskLink} artifactRow={artifactRow} presentation="coordinator-decision" audienceStated={attentionAudienceLineNamesResponders(item, userId)} companyId={selectedCompanyId!} issueId={issueId} interactionId={item.subject.id} shareReviseDraft agentMap={agentMap} currentUserId={userId} onResolved={resolved => {
        if (!resolved || resolved.status === "pending") { refetchAll(); return; }
        onResolved(item);
      }} />
        : decision ? <DecisionResolver companyId={selectedCompanyId!} decisionId={item.subject.id} originIssue={item.relatedIssue} agentMap={agentMap} leading={taskLink} onResolved={() => onResolved(item)} />
        : stalledReview ? <><div className="space-y-1.5"><h2>{t("coordinator.needsYou.stalledTitle", { defaultValue: "Choose how this task continues" })}</h2><p className="text-sm text-muted-foreground">{t("coordinator.needsYou.stalledBody", { defaultValue: "This task is still in review with no active reviewer or continuation. Return it to work, request changes, or mark the task done." })}</p></div><BlockedTaskCardBody item={item} companyId={selectedCompanyId!} agentMap={agentMap} userLabelMap={userLabelMap} leading={taskLink} footerContext={footerContext} onOpen={navigate} onResolved={refetchAll} /></>
        : failedRun ? <>{heading}<FailedRunActions item={item} companyId={selectedCompanyId!} leading={taskLink} footerContext={footerContext} presentation="card" onResolved={refetchAll} /></>
        : budget ? <>{heading}<BudgetAlertActions item={item} companyId={selectedCompanyId!} leading={taskLink} footerContext={footerContext} presentation="card" onResolved={refetchAll} /></>
        : approval ? <>{heading}<ApprovalResolver item={item} companyId={selectedCompanyId!} toggle={taskLink} footerContext={footerContext} presentation="card" onViewDetails={() => showReview(item)} shareDraft onResolved={() => onResolved(item)} /></>
        : joinRequest ? <>{heading}<JoinRequestResolver item={item} companyId={selectedCompanyId!} toggle={taskLink} presentation="card" onResolved={() => onResolved(item)} /></>
        : type === "review_task" ? <>{heading}<ReviewTaskCardBody item={item} companyId={selectedCompanyId!} agentMap={agentMap} userLabelMap={userLabelMap} leading={taskLink} footerContext={footerContext} onOpen={navigate} onResolved={refetchAll} /></>
        : type === "blocked_task" ? <>{heading}<BlockedTaskCardBody item={item} companyId={selectedCompanyId!} agentMap={agentMap} userLabelMap={userLabelMap} leading={taskLink} footerContext={footerContext} onOpen={navigate} onResolved={refetchAll} /></>
        : type === "recovery" ? <>{heading}<RecoveryCardBody item={item} companyId={selectedCompanyId!} leading={taskLink} footerContext={footerContext} onOpen={navigate} onResolved={refetchAll} /></>
        : <>{heading}{footerContext}<DecisionCardFooter leading={taskLink}><Button disabled={!item.subject.href} onClick={() => { if (item.subject.href) navigate(item.subject.href); }}>{openLabel(item)}<ArrowUpRight className="size-4" /></Button></DecisionCardFooter></>}
      </AttentionForOtherGate>
    </article>}
    </CoordinatorTaskMotion>
    </motion.div>;
  };
  if (!selectedCompanyId) return <p className="text-sm text-muted-foreground">{t("coordinator.needsYou.chooseCompany", { defaultValue: "Choose a company to see its decisions." })}</p>;
  // Decision history is a view of the main pane (PAP-770), not a side panel
  // that repeats Recent Decisions beside them.
  const activeFolder = inboxFolders.find(({ value }) =>
    value === "needs" ? !waitingOpen && !historyOpen && !archivedView : value === folder);
  const folders = <div className="space-y-2" data-inbox-folders>
    <nav className="flex gap-1" aria-label={t("coordinator.needsYou.inboxViews", { defaultValue: "Inbox views" })}>{inboxFolders.map(({ value, label, labelKey }) => {
      const selected = value === activeFolder?.value;
      const waitingCount = feed.data?.waitingCount;
      return <Button key={value} size="sm" variant={selected ? "secondary" : "ghost"} aria-current={selected ? "page" : undefined}
        onClick={() => changeFolder(value)}>{t(labelKey, { defaultValue: label })}{value === "waiting" && waitingCount ? ` · ${waitingCount}` : ""}</Button>;
    })}</nav>
    {activeFolder && <p className="text-sm text-muted-foreground">{t(activeFolder.descriptionKey, { defaultValue: activeFolder.description })}</p>}
  </div>;
  const receipts = feed.data?.receipts ?? [];
  if (historyOpen) return <section className="coordinator-needs-you w-full space-y-6" aria-label={t("coordinator.needsYou.decisionHistory", { defaultValue: "Decision history" })} data-coordinator-decision-history>
    <DecisionHistoryPanel companyId={selectedCompanyId} agents={agentQuery.data ?? []} userLabelMap={userLabelMap} afterControls={<>
      {folders}
      {receipts.length > 0 && <section className="space-y-3"><h2>{t("coordinator.needsYou.updates", { defaultValue: "Updates" })}</h2>{receipts.map(entry => <NeedsYouReceiptCard key={entry.id} receipt={entry} userLabelMap={userLabelMap} onOpen={navigate}
          onDismiss={receiptActions.dismiss} dismissing={receiptActions.dismissingId === entry.id} />)}</section>}
      <h1 className="text-2xl font-medium">{t("coordinator.needsYou.decisionHistory", { defaultValue: "Decision history" })}</h1>
    </>} />
    <InboxRunHistory companyId={selectedCompanyId} userId={userId} />
  </section>;
  const counts = { decisions: 0, problems: 0, updates: 0 };
  for (const item of currentItems) counts[needsYouSection(item)]++;
  const summarySections = (Object.keys(counts) as NeedsYouSection[]).filter(section => counts[section] > 0);

  const sectionHeading = (section: NeedsYouSection) => <h2 className="text-base font-medium" data-needs-you-section={section}>
    {NEEDS_YOU_SECTIONS[section].title}
  </h2>;
  const mobileActiveTab = isMobile && reviewPanelOpen
    ? reviewTabs.tabs.find(tab => tab.id === reviewTabs.activeTabId) ?? reviewTabs.tabs[0] ?? null
    : null;
  const mobileActiveItem = mobileActiveTab
    ? pendingItems.find(entry => entry.id === mobileActiveTab.payload.itemId) ?? null
    : null;
  const mobileActiveArtifact = mobileActiveTab && mobileActiveItem
    ? needsYouTabArtifact(mobileActiveItem, mobileActiveTab.payload)
    : null;

  return <LayoutGroup id="coordinator-decisions"><section className="coordinator-needs-you w-full space-y-6" aria-label={t("nav.inbox", { defaultValue: "Inbox" })}>
    {archivedView ? <div className="flex items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label={t("coordinator.needsYou.backToNeedsYou", { defaultValue: "Back to Needs You" })} onClick={() => setView(null)}><ArrowLeft className="size-4" /></Button><h1 className="text-2xl font-medium">{t("coordinator.needsYou.archived", { defaultValue: "Archived" })}</h1></div> : null}
    {/* Assigned to you by default (PAP-775); the assignee filter widens to all
        assignees, one person, no owner yet or company alerts. Archived and
        Decision history sit in View. */}
    <div data-canonical-toolbar="inbox" className="design-page-toolbar" role="toolbar" aria-label={t("decisionsToolbar.controls", { defaultValue: "Decisions controls" })}>
      <ToolbarSearch query={query} onQueryChange={setQuery} label={t("decisionsToolbar.searchLabel", { defaultValue: "Search decisions" })} placeholder={t("coordinator.needsYou.searchPlaceholderShort", { defaultValue: "Search…" })} />
      <div className="design-toolbar-actions">
        <InboxFilter label={t("coordinator.needsYou.filterByAgent", { defaultValue: "Filter decisions by agent" })} heading={t("coordinator.needsYou.headingAgents", { defaultValue: "Agents" })} value={agentFilter} onChange={chooseAgent}
          defaultLabel={agentFilter ? undefined : t("coordinator.needsYou.byAgents", { defaultValue: "By agents" })}
          options={[{ value: "", label: t("coordinator.needsYou.allAgents", { defaultValue: "All agents" }) }, ...(agentQuery.data ?? []).map(agent => ({ value: agent.id, label: agent.name }))]} />
        <InboxFilter label={t("coordinator.needsYou.filterByProject", { defaultValue: "Filter decisions by project" })} heading={t("coordinator.needsYou.headingProjects", { defaultValue: "Projects" })} value={projectFilter} onChange={chooseProject}
          defaultLabel={projectFilter ? undefined : t("coordinator.needsYou.byProjects", { defaultValue: "By projects" })}
          options={[{ value: "", label: t("coordinator.needsYou.allProjects", { defaultValue: "All projects" }) }, ...projects.map(([value, label]) => ({ value, label }))]} />
        {!waitingOpen && assignee && <InboxFilter label={t("coordinator.needsYou.filterByAssignee", { defaultValue: "Filter decisions by assignee" })} heading={t("coordinator.needsYou.headingAssignedTo", { defaultValue: "Assigned to" })} value={assignee} onChange={chooseAssignee}
          disabled={awaitingEveryone}
          options={assignee.startsWith("user:") && !assigneeOptions.some(option => option.value === assignee)
            ? [...assigneeOptions, { value: assignee, label: t("coordinator.needsYou.someoneElse", { defaultValue: "Someone else" }) }] : assigneeOptions} />}
        <InboxFilter<NeedsYouGroup> label={t("coordinator.needsYou.groupDecisions", { defaultValue: "Group decisions" })} heading={t("coordinator.needsYou.headingGroupBy", { defaultValue: "Group by" })} value={groupBy} onChange={next => keepToolbar({ groupBy: next })}
          options={[{ value: "type", label: t("coordinator.needsYou.byType", { defaultValue: "By type" }) }, { value: "task", label: t("coordinator.needsYou.byTask", { defaultValue: "By task" }) }, { value: "agent", label: t("coordinator.needsYou.byAgent", { defaultValue: "By agent" }) },
            { value: "project", label: t("coordinator.needsYou.byProject", { defaultValue: "By project" }) }, { value: "none", label: t("coordinator.needsYou.noGrouping", { defaultValue: "No grouping" })}]} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" data-attention-view-menu>{t("coordinator.needsYou.viewMenu", { defaultValue: "View" })}<ChevronDown className="size-4" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" collisionPadding={8} className="w-(--sz-260px)">
            <DropdownMenuLabel>{t("coordinator.needsYou.viewMenu", { defaultValue: "View" })}</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => setView("archived")}>{t("coordinator.needsYou.archived", { defaultValue: "Archived" })}{viewCounts.archived ? ` · ${viewCounts.archived}` : ""}</DropdownMenuItem>
            <DropdownMenuItem onSelect={showHistory}>{t("coordinator.needsYou.decisionHistory", { defaultValue: "Decision history" })}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
    {folders}
    {feed.data && !waitingOpen && summarySections.length > 0 ? <p className="text-sm text-muted-foreground" data-needs-you-summary>
      {summarySections.map((section, index) => <span key={section}>
        {index ? " · " : ""}
        {t(`coordinator.needsYou.summary.${section}`, {
          count: counts[section],
          defaultValue: counts[section] === 1
            ? section === "problems" ? "{{count}} problem" : section === "updates" ? "{{count}} update" : "{{count}} decision"
            : section === "problems" ? "{{count}} problems" : section === "updates" ? "{{count}} updates" : "{{count}} decisions",
        })}
      </span>)}
    </p> : null}
    {feedWaiting ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t("coordinator.needsYou.loadingDecisions", { defaultValue: "Loading decisions…" })}</p> : null}
    {feedView.kind === "error" ? <QueryErrorState error={feedView.error} onRetry={feedView.retry} /> : null}
    {!feedWaiting && feedView.kind !== "error" && currentItems.length === 0 && (
      staleItems.length || snoozedItems.length
        ? <p className="py-8 text-center text-sm text-muted-foreground">{staleItems.length ? t("coordinator.needsYou.noCurrentCards", { defaultValue: "No current cards. Stale cards are below." }) : t("coordinator.needsYou.noArchivedCards", { defaultValue: "No archived cards. Snoozed cards are below." })}</p>
        : <EmptyState placement="upper" message={pendingItems.length ? t("coordinator.needsYou.noOpenMatches", { defaultValue: "No open decisions match these filters." }) : waitingOpen ? t("coordinator.needsYou.nothingWaiting", { defaultValue: "Nothing is waiting." }) : view === "mine" && feed.data?.waitingCount
          ? t(feed.data.waitingCount === 1 ? "coordinator.needsYou.caughtUpWaitingOne" : "coordinator.needsYou.caughtUpWaitingMany", { count: feed.data.waitingCount, defaultValue: feed.data.waitingCount === 1 ? "You’re caught up. {{count}} item is waiting." : "You’re caught up. {{count}} items are waiting." })
          : t(EMPTY_VIEW_TEXT[view].key, { defaultValue: EMPTY_VIEW_TEXT[view].defaultValue })} />
    )}
    {groups.map(([label, items], index) => <div key={label} className="space-y-3" role={groupBy === "type" ? "group" : undefined} aria-label={groupBy === "type" ? NEEDS_YOU_SECTIONS[label as NeedsYouSection].title : undefined}>
      {groupBy === "type" ? index > 0 ? sectionHeading(label as NeedsYouSection) : null : label ? <h2 className="text-sm font-medium text-muted-foreground">{label}</h2> : null}
      <InboxLimitCards items={items} renderCard={renderCard} />
    </div>)}
    {currentItems.length > renderLimit ? <Button variant="outline" onClick={() => setRenderLimit((value) => value + 40)}>{t("coordinator.needsYou.showMoreDecisions", { defaultValue: "Show more decisions" })}</Button> : null}
    <AttentionStaleGroup items={staleItems} open={staleOpen} onToggle={() => setStaleOpen(open => !open)} onWithdrawAll={closeActions.withdrawAll}
      busy={closeActions.bulkPending} currentUserId={userId} userLabelMap={userLabelMap} titleOf={coordinatorCardTitle}>
      <InboxLimitCards items={staleItems} renderCard={renderCard} />
    </AttentionStaleGroup>
    {/* Snoozed by you: each card says when it comes back (PAP-749 plan §3). */}
    <AttentionSnoozedGroup count={snoozedItems.length} open={snoozedOpen} onToggle={() => setSnoozedOpen(open => !open)}>
      <InboxLimitCards items={snoozedItems} renderCard={renderCard} />
    </AttentionSnoozedGroup>
    <Sheet open={isMobile && reviewPanelOpen} onOpenChange={(open) => { if (!open) setReviewPanelOpen(false); }}>
      <SheetContent
        side="bottom"
        className="max-h-(--sz-85dvh) gap-0 overflow-hidden p-0 pb-(--sz-safe-bottom)"
        data-testid="mobile-coordinator-review-sheet"
      >
        <SheetHeader className="border-b border-border px-4 py-3 pr-10">
          <SheetTitle className="truncate text-sm">{mobileActiveTab?.label ?? t("coordinator.needsYou.review", { defaultValue: "Review" })}</SheetTitle>
        </SheetHeader>
        {reviewTabs.tabs.length > 1 ? (
          <div className="flex items-center gap-1 overflow-x-auto border-b border-border px-4 py-2" role="tablist" aria-label={t("coordinator.needsYou.openReviewArtifacts", { defaultValue: "Open review artifacts" })}>
            {reviewTabs.tabs.map((tab) => {
              const selected = tab.id === mobileActiveTab?.id;
              return (
                <div key={tab.id} className="inline-flex shrink-0 items-center rounded-md border border-border">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => selectReviewTab(tab.id)}
                    className={cn(
                      "px-2.5 py-1 text-xs",
                      selected ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab.label}
                  </button>
                  <button
                    type="button"
                    aria-label={t("coordinator.needsYou.closeReviewTab", { defaultValue: "Close {{label}}", label: tab.label })}
                    onClick={() => closeReviewTab(tab.id)}
                    className="px-1.5 py-1 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {mobileActiveTab && mobileActiveItem && mobileActiveArtifact ? (
            <CoordinatorReviewPanel
              key={mobileActiveTab.id}
              companyId={selectedCompanyId}
              item={mobileActiveItem}
              artifact={mobileActiveArtifact}
              agentMap={agentMap}
              currentUserId={userId}
              userLabelMap={userLabelMap}
              onOpenTask={(href) => {
                setReviewPanelOpen(false);
                navigate(href);
              }}
              onResolved={() => {
                closeReviewTab(mobileActiveTab.id);
                if (reviewTabs.tabs.length <= 1) setReviewPanelOpen(false);
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">{t("coordinator.needsYou.noLongerWaiting", { defaultValue: "This is no longer waiting on you." })}</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  </section></LayoutGroup>;
}
