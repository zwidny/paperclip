import { AgentAvatar } from "@/components/AgentAvatar";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Ban, Check, FlaskConical, Loader2, RefreshCw, Search, ShieldQuestion } from "lucide-react";
import type { Agent, ToolCatalogEntry, ToolConnectionCapabilities } from "@paperclipai/shared";
import { useSearchParams } from "@/lib/router";
import { AgentMultiSelect } from "@/components/AgentMultiSelect";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioCardGroup } from "@/components/ui/radio-card";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { type InstallState } from "@/lib/tool-installs";
import { QuarantinedActionsReview } from "./SetupPanel";
import { ActionTestDialog } from "./ActionTestDialog";
import { ACTION_PAGE_SIZE } from "./constants";
import { ProviderToolIcon } from "@/components/ProviderToolIcon";
import { i18n, useBrandText, useTranslation } from "@/i18n";
import { actionLabel } from "./action-permissions";

/** Action rows without a provider icon show none, as before. */
function NoIcon() {
  return null;
}
import type { AccessDraft, AppDetailSectionProps } from "./types";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const NOTE = "rounded-2xl bg-muted/50 px-4 py-3 text-sm text-muted-foreground";

type ActionPermission = "off" | "ask" | "allowed";
type ActionKindFilter = "all" | "read" | "write";

export function PermissionsPanel({
  afterAgentAccess,
  connectionId,
  appName,
  agents,
  access,
  install,
  readOnly,
  canChange,
  quarantined,
  enabledIds,
  askFirstIds,
  pending,
  onSaveAccess,
  onSetActionPermission,
  onReviewQuarantined,
  onRefreshActions,
  refreshPending,
  capabilities,
  permissionChangeWarning,
  actions,
}: Pick<
  AppDetailSectionProps,
  | "appName"
  | "agents"
  | "access"
  | "readOnly"
  | "canChange"
  | "quarantined"
  | "enabledIds"
  | "askFirstIds"
  | "pending"
> & {
  connectionId: string;
  install: InstallState;
  onSaveAccess: (next: AccessDraft) => void;
  onSetActionPermission: (ids: string[], next: ActionPermission) => void;
  onReviewQuarantined: (enabledIds: string[]) => void;
  onRefreshActions: () => void;
  refreshPending: boolean;
  capabilities: ToolConnectionCapabilities | undefined;
  permissionChangeWarning?: string;
  /** A credential-only connection can supply its account controls instead of tool actions. */
  actions?: ReactNode;
  /** Supplemental agent settings share the existing connection configuration page. */
  afterAgentAccess?: ReactNode;
}) {
  const [searchParams] = useSearchParams();
  return (
    <div className="flex flex-col gap-8">
      <AgentAccessSection
        agents={agents}
        access={access}
        install={install}
        capabilities={capabilities}
        disabled={pending}
        onSave={onSaveAccess}
      />
      {afterAgentAccess}
      {actions !== undefined ? actions : <ActionsSection
        key={connectionId}
        connectionId={connectionId}
        appName={appName}
        readOnly={readOnly}
        canChange={canChange}
        quarantined={quarantined}
        enabledIds={enabledIds}
        askFirstIds={askFirstIds}
        disabled={pending}
        refreshPending={refreshPending}
        focusId={searchParams.get("focus")}
        canConfigure={capabilities?.canConfigure ?? false}
        permissionChangeWarning={permissionChangeWarning}
        onSetPermission={onSetActionPermission}
        onReviewQuarantined={onReviewQuarantined}
        onRefreshActions={onRefreshActions}
      />}
    </div>
  );
}

function AgentAccessSection({
  agents,
  access,
  install,
  capabilities,
  disabled,
  onSave,
}: {
  agents: Agent[];
  access: AccessDraft;
  install: InstallState;
  capabilities: ToolConnectionCapabilities | undefined;
  disabled: boolean;
  onSave: (next: AccessDraft) => void;
}) {
  const { t } = useTranslation();
  const liveAgents = useMemo(() => agents.filter((agent) => agent.status !== "terminated"), [agents]);
  const canManage = capabilities?.canConfigure ?? false;
  const editableAgentIds = capabilities?.editableAgentIds;
  const selectableAgents = useMemo(() => {
    if (!editableAgentIds) return liveAgents;
    const editable = new Set(editableAgentIds);
    return liveAgents.filter((agent) => editable.has(agent.id));
  }, [editableAgentIds, liveAgents]);
  const selectedAgents = liveAgents.filter((agent) => access.agentIds.has(agent.id));
  const requiredAgentIds = install.agentIds;

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4">
        <h2 className="text-sm text-muted-foreground">{t("permissions.whichAgents", { defaultValue: "Which agents can use this connection?" })}</h2>
        {disabled ? <span className="text-xs text-muted-foreground">{t("common.saving", { defaultValue: "Saving…" })}</span> : null}
      </div>

      {canManage ? (
        <div className="space-y-3">
          <RadioCardGroup
            ariaLabel={t("appDetail.permissions.agentsAria", { defaultValue: "Which agents can use this connection" })}
            value={access.mode}
            disabled={disabled}
            className="*:rounded-2xl sm:grid-cols-2"
            onValueChange={(next) => {
              if (next === "all") onSave({ mode: "all", agentIds: new Set() });
              else onSave({
                mode: "specific",
                agentIds: new Set([...access.agentIds, ...requiredAgentIds]),
              });
            }}
            options={[
              {
                value: "specific",
                title: t("appDetail.permissions.justAgentsIPick", { defaultValue: "Just agents I pick" }),
                description: install.onAll
                  ? t("appDetail.permissions.unavailableInstalledForAll", { defaultValue: "Unavailable while this connection is installed for every agent." })
                  : t("appDetail.permissions.availableToSelected", { defaultValue: "Available only to selected agents." }),
                disabled: install.onAll,
              },
              {
                value: "all",
                title: t("appDetail.permissions.anyAgentOption", { defaultValue: "Any agent" }),
                description: t("appDetail.permissions.availableAcrossCompany", { defaultValue: "Available across your company." }),
              },
            ]}
          />

          {access.mode === "specific" ? (
            <AgentMultiSelect
              agents={selectableAgents}
              selectedAgentIds={access.agentIds}
              disabled={disabled}
              triggerLabel={access.agentIds.size === 0
                ? t("appDetail.permissions.chooseAgents", { defaultValue: "Choose agents" })
                : t("appDetail.permissions.selectedCount", { defaultValue: "{{count}} agents selected", count: access.agentIds.size })}
              emptyMessage={t("appDetail.permissions.noEditableAgents", { defaultValue: "You cannot edit any agents yet." })}
              isAgentDisabled={(agent) => requiredAgentIds.has(agent.id)}
              getDescription={(agent) => requiredAgentIds.has(agent.id) ? t("appDetail.permissions.requiredByInstall", { defaultValue: "Required by this connection's install setting" }) : agent.title}
              onChange={(agentIds) => onSave({
                mode: "specific",
                agentIds: new Set([...agentIds, ...requiredAgentIds]),
              })}
            />
          ) : null}
        </div>
      ) : access.mode === "all" ? (
        <p className={NOTE}>{t("permissions.anyAgent", { defaultValue: "Any agent can use this connection." })}</p>
      ) : selectedAgents.length === 0 ? (
        <p className={NOTE}>{t("permissions.noAgents", { defaultValue: "No agents can use this connection." })}</p>
      ) : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl bg-muted/50">
          {selectedAgents.map((agent) => (
            <div key={agent.id} className="flex min-h-11 items-center gap-2 px-4 py-2 text-sm">
              <AgentAvatar agent={agent} size={16} className="h-4 w-4 shrink-0 text-muted-foreground"/>
              <span className="min-w-0 flex-1 truncate text-foreground">{agent.name}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function ActionsSection({
  connectionId,
  appName,
  readOnly,
  canChange,
  quarantined,
  enabledIds,
  askFirstIds,
  disabled,
  refreshPending,
  focusId,
  canConfigure,
  permissionChangeWarning,
  onSetPermission,
  onReviewQuarantined,
  onRefreshActions,
}: {
  connectionId: string;
  appName: string;
  readOnly: ToolCatalogEntry[];
  canChange: ToolCatalogEntry[];
  quarantined: ToolCatalogEntry[];
  enabledIds: Set<string>;
  askFirstIds: Set<string>;
  disabled: boolean;
  refreshPending: boolean;
  focusId?: string | null;
  canConfigure: boolean;
  permissionChangeWarning?: string;
  onSetPermission: (ids: string[], next: ActionPermission) => void;
  onReviewQuarantined: (enabledIds: string[]) => void;
  onRefreshActions: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<ActionKindFilter>("all");
  const [showPermissionChangeWarning, setShowPermissionChangeWarning] = useState(false);
  const sortedRead = useMemo(() => [...readOnly].sort(byName), [readOnly]);
  const sortedWrite = useMemo(() => [...canChange].sort(byName), [canChange]);
  const needle = query.trim().toLowerCase();
  const visibleRead = useMemo(() => kindFilter === "write" ? [] : sortedRead.filter(entry => matchesAction(entry, needle)), [kindFilter, needle, sortedRead]);
  const visibleWrite = useMemo(() => kindFilter === "read" ? [] : sortedWrite.filter(entry => matchesAction(entry, needle)), [kindFilter, needle, sortedWrite]);
  const setPermission = useCallback((ids: string[], next: ActionPermission) => {
    setShowPermissionChangeWarning(true);
    onSetPermission(ids, next);
  }, [onSetPermission]);
  const visibleCount = visibleRead.length + visibleWrite.length;

  return (
    <TooltipProvider>
    <section className="flex flex-col gap-3">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2 px-4">
        <h2 className="text-sm text-muted-foreground">{t("permissions.actions", { defaultValue: "Actions" })}</h2>
        {canConfigure ? (
          <div className="flex items-center gap-2">
            {disabled ? <span className="text-xs text-muted-foreground">{t("common.saving", { defaultValue: "Saving…" })}</span> : null}
            <Button
              variant="ghost"
              size="sm"
              className="-mr-2 h-8 text-muted-foreground"
              onClick={onRefreshActions}
              disabled={refreshPending || disabled}
            >
              {refreshPending ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              {t("appDetail.permissions.refreshActions", { defaultValue: "Refresh actions" })}
            </Button>
          </div>
        ) : null}
      </div>

      {canConfigure && quarantined.length > 0 ? (
        <QuarantinedActionsReview
          entries={quarantined}
          disabled={disabled}
          onSubmit={onReviewQuarantined}
        />
      ) : null}

      {permissionChangeWarning && showPermissionChangeWarning ? (
        <InlineBanner tone="warning" compact>
          {permissionChangeWarning}
        </InlineBanner>
      ) : null}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-(--sz-12rem) flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={t("permissions.findAction", { defaultValue: "Find an action" })}
              placeholder={t("permissions.findActionPlaceholder", { defaultValue: "Find an action…" })}
              className="pl-9"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <FilterChip label={t("appDetail.permissions.filterAll", { defaultValue: "All {{total}}", total: readOnly.length + canChange.length })} active={kindFilter === "all"} onClick={() => setKindFilter("all")} />
          <FilterChip label={t("appDetail.permissions.filterRead", { defaultValue: "Read {{total}}", total: readOnly.length })} active={kindFilter === "read"} onClick={() => setKindFilter("read")} />
          <FilterChip label={t("appDetail.permissions.filterWrite", { defaultValue: "Write {{total}}", total: canChange.length })} active={kindFilter === "write"} onClick={() => setKindFilter("write")} />
        </div>
        <p className="px-4 text-xs text-muted-foreground tabular-nums">{t("appDetail.permissions.matchCount", { count: visibleCount, defaultValue_one: "{{count}} match · sorted A–Z", defaultValue_other: "{{count}} matches · sorted A–Z" })}</p>
      </div>

      {visibleCount === 0 ? (
        <div className={NOTE}>
          {t("appDetail.permissions.noMatches", { defaultValue: "No actions match “{{query}}”. Clear the search to see them all.", query })}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <ActionGroup
            key={`read:${needle}:${kindFilter}`}
            kind="read"
            label="Read"
            title={t("appDetail.permissions.readGroup", { defaultValue: "Read ({{total}})", total: visibleRead.length })}
            actions={visibleRead}
            connectionId={connectionId}
            appName={appName}
            enabledIds={enabledIds}
            askFirstIds={askFirstIds}
            disabled={disabled}
            focusId={focusId}
            canConfigure={canConfigure}
            onSetPermission={setPermission}
          />
          <ActionGroup
            key={`write:${needle}:${kindFilter}`}
            kind="write"
            label="Write"
            title={t("appDetail.permissions.writeGroup", { defaultValue: "Write ({{total}})", total: visibleWrite.length })}
            actions={visibleWrite}
            connectionId={connectionId}
            appName={appName}
            enabledIds={enabledIds}
            askFirstIds={askFirstIds}
            disabled={disabled}
            focusId={focusId}
            canConfigure={canConfigure}
            onSetPermission={setPermission}
          />
        </div>
      )}
    </section>
    </TooltipProvider>
  );
}

function FilterChip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex h-9 items-center rounded-lg px-3 text-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}


function byName(a: ToolCatalogEntry, b: ToolCatalogEntry) {
  return actionLabel(a).localeCompare(actionLabel(b));
}

function matchesAction(entry: ToolCatalogEntry, needle: string) {
  return !needle || actionLabel(entry).toLowerCase().includes(needle)
    || (entry.description ?? "").toLowerCase().includes(needle);
}

function ActionGroup({
  kind,
  label,
  title,
  actions,
  connectionId,
  appName,
  enabledIds,
  askFirstIds,
  disabled,
  focusId,
  canConfigure,
  onSetPermission,
}: {
  kind: "read" | "write";
  /** The visible name; `title` keeps the count in the name assistive tech and tests read. */
  label: string;
  title: string;
  actions: ToolCatalogEntry[];
  connectionId: string;
  appName: string;
  enabledIds: Set<string>;
  askFirstIds: Set<string>;
  disabled: boolean;
  focusId?: string | null;
  canConfigure: boolean;
  onSetPermission: (ids: string[], next: ActionPermission) => void;
}) {
  const { t } = useTranslation();
  const [visibleLimit, setVisibleLimit] = useState(ACTION_PAGE_SIZE);
  const visibleActions = actions.slice(0, visibleLimit);
  const focusedAction = focusId ? actions.find(action => action.id === focusId) : undefined;
  if (focusedAction && !visibleActions.includes(focusedAction)) visibleActions.push(focusedAction);
  if (actions.length === 0) return null;
  const groupValue = (() => {
    const first = actionPermission(actions[0]!.id, enabledIds, askFirstIds);
    return actions.every((action) => actionPermission(action.id, enabledIds, askFirstIds) === first)
      ? first
      : "";
  })();
  return (
    <div className="overflow-hidden rounded-2xl bg-muted/50">
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 px-4">
        <h3 aria-label={title} className="flex items-baseline gap-2 text-sm font-semibold text-foreground">
          {label}
          <span className="font-normal text-muted-foreground tabular-nums">{actions.length}</span>
        </h3>
        {canConfigure ? (
          // PAP-659 C6b: set the whole group at once, so narrowing a fresh
          // connection's writes is one choice rather than one per action;
          // per-row overrides stay underneath.
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="sr-only">{t("appDetail.permissions.setEveryActionIn", { defaultValue: "Set every action in {{title}}", title })}</span>
            <select
              aria-label={t("appDetail.permissions.setEveryActionIn", { defaultValue: "Set every action in {{title}}", title })}
              value={groupValue}
              disabled={disabled}
              onChange={(event) => {
                // One change for the whole group: each row's setter rebuilds the
                // full permission set from the same render, so looping it lets
                // the last call overwrite the others.
                onSetPermission(actions.map((action) => action.id), event.target.value as ActionPermission);
              }}
              className="h-8 rounded-lg bg-transparent px-2 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {groupValue === "" ? <option value="">{t("permissions.mixed", { defaultValue: "Mixed" })}</option> : null}
              {permissionOptions().map((option) => (
                <option key={option.value} value={option.value}>{t("appDetail.permissions.setAll", { defaultValue: "Set all: {{label}}", label: option.label })}</option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <div className="divide-y divide-border border-t border-border">
        {visibleActions.map((action) => (
          <ActionRow
            key={action.id}
            action={action}
            connectionId={connectionId}
            appName={appName}
            value={actionPermission(action.id, enabledIds, askFirstIds)}
            disabled={disabled}
            focused={focusId === action.id}
            canConfigure={canConfigure}
            onSetPermission={onSetPermission}
          />
        ))}
      </div>
      {visibleLimit < actions.length ? (
        <div className="border-t border-border px-2 py-2">
          <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setVisibleLimit(limit => limit + ACTION_PAGE_SIZE)}>
            Show more {kind} actions
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function permissionOptions(): Array<{
  value: ActionPermission;
  label: string;
  description: string;
  icon: typeof Ban;
}> {
  return [
    { value: "off", label: i18n.t("appDetail.permissions.optionOff", { defaultValue: "Off" }), description: i18n.t("appDetail.permissions.optionOffDescription", { defaultValue: "Agents cannot run this action." }), icon: Ban },
    { value: "ask", label: i18n.t("appDetail.permissions.optionAsk", { defaultValue: "Ask first" }), description: i18n.t("appDetail.permissions.optionAskDescription", { defaultValue: "A human must approve each call." }), icon: ShieldQuestion },
    { value: "allowed", label: i18n.t("appDetail.permissions.optionAllowed", { defaultValue: "Allowed" }), description: i18n.t("appDetail.permissions.optionAllowedDescription", { defaultValue: "Runs without approval." }), icon: Check },
  ];
}

const ActionRow = memo(function ActionRow({
  action,
  connectionId,
  appName,
  value,
  disabled,
  focused,
  canConfigure,
  onSetPermission,
}: {
  action: ToolCatalogEntry;
  connectionId: string;
  appName: string;
  value: ActionPermission;
  disabled: boolean;
  focused: boolean;
  canConfigure: boolean;
  onSetPermission: (ids: string[], next: ActionPermission) => void;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const { t } = useTranslation();
  const bt = useBrandText();
  const [testOpen, setTestOpen] = useState(false);
  const title = bt(actionLabel(action));

  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focused]);

  return (
    <>
      <div
        ref={rowRef}
        className={cn(
          "flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center",
          focused && "bg-primary/5 ring-2 ring-primary/40 ring-inset",
        )}
        data-action-id={action.id}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {action.icons?.length ? (
              <ProviderToolIcon icons={action.icons} fallback={NoIcon} className="h-4 w-4 shrink-0" testId="app-action-icon" />
            ) : null}
            <span className="text-sm font-medium text-foreground">{title}</span>
            {/* PAP-659 C7: the gate is only as good as the classifier, so say
                what each action was classified as. A misfiled tool is then one
                glance to spot and one click to move. */}
            <span
              className="rounded-md bg-foreground/5 px-1.5 py-px text-xs text-muted-foreground"
              title={t("appDetail.permissions.riskLevelTitle", { defaultValue: "{{brand}} classified this action as {{riskLevel}}", riskLevel: action.riskLevel })}
            >
              {action.riskLevel}
            </span>
          </div>
          {action.description ? (
            <div className="truncate text-xs text-muted-foreground">{bt(action.description)}</div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canConfigure ? (
              <div
                role="radiogroup"
                aria-label={t("appDetail.permissions.actionPermissionAria", { defaultValue: "{{title}} permission", title })}
                className="inline-flex rounded-lg bg-foreground/5 p-0.5"
              >
              {permissionOptions().map((option) => {
                const Icon = option.icon;
                const selected = option.value === value;
                return (
                  <Tooltip key={option.value}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={t("appDetail.permissions.optionAria", { defaultValue: "{{title}}: {{label}}", title, label: option.label })}
                        disabled={disabled}
                        onClick={() => onSetPermission([action.id], option.value)}
                        className={cn(
                          "flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors",
                          "hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                          "disabled:cursor-not-allowed disabled:opacity-50",
                          selected && "bg-background text-foreground shadow-xs",
                        )}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent className={ANALYTICS_MASK_CLASS} side="top">
                      <span className="font-medium">{option.label}</span> — {option.description}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
              </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              {permissionOptions().find((option) => option.value === value)?.label}
            </span>
          )}
          <Button type="button" size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setTestOpen(true)}>
            <FlaskConical aria-hidden />
            {t("appDetail.permissions.test", { defaultValue: "Test" })}
          </Button>
        </div>
      </div>
      {testOpen ? <ActionTestDialog
        connectionId={connectionId}
        appName={appName}
        entry={action}
        open={testOpen}
        onOpenChange={setTestOpen}
      /> : null}
    </>
  );
});

function actionPermission(
  id: string,
  enabledIds: Set<string>,
  askFirstIds: Set<string>,
): ActionPermission {
  if (!enabledIds.has(id)) return "off";
  return askFirstIds.has(id) ? "ask" : "allowed";
}
