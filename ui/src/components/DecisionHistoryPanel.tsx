import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { Agent, DecisionHistoryScope } from "@paperclipai/shared";
import { attentionApi } from "@/api/attention";
import { projectsApi } from "@/api/projects";
import { useNavigate } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { DECISION_HISTORY_OUTCOME_OPTIONS, DECISION_HISTORY_SCOPE_OPTIONS, DEFAULT_DECISION_HISTORY_SCOPE } from "@/lib/coordinator-attention";
import { CoordinatorDecisionReceipt as Receipt } from "@/components/coordinator/CoordinatorDecisionReceipt";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/EmptyState";
import { InboxFilter } from "@/components/InboxFilter";
import { useTranslation } from "../i18n";

type Group = "none" | "task" | "agent" | "project";

/** "Handled for me" is a filter on who the card was for, not an outcome (PAP-749 plan §6). */
const HANDLED_FOR_ME = "handled_for_me";

/**
 * The Decision history panel of both Decisions pages (PAP-749 plan §3): every
 * closed card — answered, approved, withdrawn, expired or closed with its
 * task, approvals included. It opens on "Handled by me or for me"; Everyone
 * lists every person's (PAP-768). Search, filter by outcome, agent and
 * project within either, and open the task or approval.
 */
export function DecisionHistoryPanel({
  companyId,
  agents,
  userLabelMap,
  afterControls,
}: {
  companyId: string;
  agents: Agent[];
  userLabelMap?: ReadonlyMap<string, string>;
  afterControls?: ReactNode;
}) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [outcome, setOutcome] = useState("");
  const [agentId, setAgentId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [groupBy, setGroupBy] = useState<Group>("none");
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const [scope, setScope] = useState<DecisionHistoryScope>(DEFAULT_DECISION_HISTORY_SCOPE);
  const projects = useQuery({ queryKey: queryKeys.projects.list(companyId), queryFn: () => projectsApi.list(companyId) });
  const history = useInfiniteQuery({
    queryKey: [...queryKeys.attention(companyId), "history", { search, outcome, agentId, projectId, sort, scope }],
    queryFn: ({ pageParam }) => attentionApi.history(companyId, {
      search, agentId, projectId, sort, scope, cursor: pageParam, limit: 40,
      ...(outcome === HANDLED_FOR_ME ? { handledForMe: true } : { outcome }),
    }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const historyView = useQueryView(history);
  const waiting = historyView.kind === "loading" || historyView.kind === "reconnecting";
  const items = history.data?.pages.flatMap((page) => page.items) ?? [];
  const groups = new Map<string, typeof items>();
  for (const item of items) {
    const label = groupBy === "task" ? item.issueIdentifier ?? item.issueTitle ?? t("coordinator.needsYou.noTaskGroup", { defaultValue: "No task" }) : groupBy === "agent" ? item.agentName ?? t("coordinator.needsYou.otherAgents", { defaultValue: "Other agents" }) : groupBy === "project" ? item.projectName ?? t("coordinator.needsYou.noProjectGroup", { defaultValue: "No project" }) : "";
    groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  return <div className="space-y-5" data-decision-history>
    <div role="toolbar" aria-label={t("coordinator.needsYou.historyControls", { defaultValue: "Decision history controls" })} className="space-y-5">
      <ToolbarSearch query={search} onQueryChange={setSearch} label={t("coordinator.needsYou.searchHistoryLabel", { defaultValue: "Search decision history" })} placeholder={t("coordinator.needsYou.searchPlaceholder", { defaultValue: "Search decisions or task IDs…" })} />
      <div data-canonical-toolbar="history">
        <InboxFilter<DecisionHistoryScope> label={t("coordinator.needsYou.historyScope", { defaultValue: "Whose decision history" })} heading={t("coordinator.needsYou.historyScopeHeading", { defaultValue: "Whose decisions" })} value={scope}
          options={DECISION_HISTORY_SCOPE_OPTIONS.map(option => ({ ...option, label: t(`decisionHistory.scope.${option.value}`, { defaultValue: option.label }) }))} onChange={setScope} />
        <InboxFilter label={t("coordinator.needsYou.filterOutcomes", { defaultValue: "Filter decision outcomes" })} heading={t("coordinator.needsYou.outcomeHeading", { defaultValue: "Outcome" })} value={outcome} onChange={setOutcome}
          options={[{ value: "", label: t("coordinator.needsYou.allOutcomes", { defaultValue: "All outcomes" }) }, ...DECISION_HISTORY_OUTCOME_OPTIONS.map(option => ({ ...option, label: t(`decisionHistory.filter.${option.value}`, { defaultValue: option.label }) })), { value: HANDLED_FOR_ME, label: t("coordinator.needsYou.handledForMe", { defaultValue: "Handled for me" }) }]} />
        <InboxFilter<typeof sort> label={t("coordinator.needsYou.sortHistory", { defaultValue: "Sort decision history" })} heading={t("coordinator.needsYou.sortByHeading", { defaultValue: "Sort by" })} value={sort} onChange={setSort}
          options={[{ value: "newest", label: t("attention.sort.newest", { defaultValue: "Newest first" }) }, { value: "oldest", label: t("attention.sort.oldest", { defaultValue: "Oldest first" }) }]} />
        <InboxFilter label={t("coordinator.needsYou.historyFilterByAgent", { defaultValue: "Filter decision history by agent" })} heading={t("coordinator.needsYou.agentsHeading", { defaultValue: "Agents" })} value={agentId} onChange={setAgentId}
          options={[{ value: "", label: t("coordinator.needsYou.allAgents", { defaultValue: "All agents" }) }, ...agents.map(agent => ({ value: agent.id, label: agent.name }))]} />
        <InboxFilter label={t("coordinator.needsYou.historyFilterByProject", { defaultValue: "Filter decision history by project" })} heading={t("coordinator.needsYou.projectsHeading", { defaultValue: "Projects" })} value={projectId} onChange={setProjectId}
          options={[{ value: "", label: t("coordinator.needsYou.allProjects", { defaultValue: "All projects" }) }, ...(projects.data ?? []).map(project => ({ value: project.id, label: project.name }))]} />
        <InboxFilter<Group> label={t("coordinator.needsYou.historyGroup", { defaultValue: "Group decision history" })} heading={t("coordinator.needsYou.groupByHeading", { defaultValue: "Group by" })} value={groupBy} onChange={setGroupBy}
          options={[{ value: "none", label: t("coordinator.needsYou.noGrouping", { defaultValue: "No grouping" }) }, { value: "task", label: t("coordinator.needsYou.byTask", { defaultValue: "By task" }) }, { value: "agent", label: t("coordinator.needsYou.byAgent", { defaultValue: "By agent" }) }, { value: "project", label: t("coordinator.needsYou.byProject", { defaultValue: "By project" }) }]} />
      </div>
    </div>
    {afterControls}
    {waiting ? <p role="status" className="text-sm text-muted-foreground">{t("coordinator.needsYou.loadingDecisions", { defaultValue: "Loading decisions…" })}</p> : null}
    {historyView.kind === "error" ? <QueryErrorState error={historyView.error} onRetry={historyView.retry} /> : null}
    {!waiting && historyView.kind !== "error" && !items.length && <EmptyState placement="upper"
      message={scope === "mine" && !search && !outcome && !agentId && !projectId ? t("coordinator.needsYou.noHandledYet", { defaultValue: "No decisions handled by you or for you yet." }) : t("coordinator.needsYou.noFilterMatches", { defaultValue: "No decisions match these filters." })}
      action={scope === "mine" ? t("coordinator.needsYou.showEveryoneDecisions", { defaultValue: "Show everyone's decisions" }) : undefined}
      onAction={() => setScope("all")}
      hideActionIcon
    />}
    <div className="space-y-4">{[...groups].map(([label, entries]) => <section key={label} className="space-y-3">
      {label && <h3 className="text-sm font-medium text-muted-foreground">{label}</h3>}
      {entries.map(item => <Receipt key={item.id} item={item} onOpen={navigate} userLabelMap={userLabelMap} showTimestamp />)}
    </section>)}</div>
    {history.hasNextPage ? <Button variant="outline" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>{history.isFetchingNextPage ? t("coordinator.needsYou.loadingMore", { defaultValue: "Loading…" }) : t("coordinator.needsYou.loadMoreDecisions", { defaultValue: "Load more decisions" })}</Button> : null}
  </div>;
}
