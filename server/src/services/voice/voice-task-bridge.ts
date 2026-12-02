/**
 * Paperclip-side implementation of the realtime voice tools.
 *
 * The voice model never talks to HTTP: every tool resolves through the same
 * services the routes use (`issueService.addComment`, `heartbeat.wakeup`,
 * `deliverConversationComments`, `approvalService.approve|reject`). The bridge
 * is split in two so it stays unit testable without a database:
 *
 *   createVoiceTaskBridge({ services, ... })   pure orchestration + validation
 *   createDbVoiceTaskBridge({ db, ... })       the service wiring
 *
 * Nothing here authorizes anything: the socket was already authorized and the
 * actor (board user) is fixed by the upgrade. Metadata is never trusted as
 * authority.
 */

import { randomUUID } from "node:crypto";
import { and, desc, eq, gte } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import type { ActivityPublication } from "../activity-log.js";
import type { deliverConversationComments as deliverConversationCommentsFn } from "../agent-conversations.js";
import type { heartbeatService as heartbeatServiceFactory } from "../heartbeat.js";
import type { issueService as issueServiceFactory } from "../issues.js";
import {
  VOICE_TASK_TOOL_NAMES,
  type RealtimeJsonObject,
  type VoiceTaskToolName,
} from "./sophon-protocol.js";

export interface VoiceTaskBridgeLogger {
  info?(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

/** Run/issue states the voice layer understands. */
export type VoiceTaskState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "timed_out"
  | "needs_approval"
  | "unknown";

const TERMINAL_TASK_STATES: ReadonlySet<VoiceTaskState> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
  "timed_out",
  "needs_approval",
]);

export function isTerminalVoiceTaskState(state: string | null | undefined): boolean {
  return TERMINAL_TASK_STATES.has((state ?? "unknown") as VoiceTaskState);
}

/** Result shapes returned to the model as `function_call_output`. */
export interface VoiceToolError {
  error: string;
}

export interface VoiceSpawnTaskResult {
  accepted: true;
  /**
   * Run id when the wake produced one, otherwise null. The comment id is never
   * substituted here: polling resolves a task by run id, so a comment id would
   * only produce "task not found" errors on every poll.
   */
  taskId: string | null;
  /** The comment that carries the instruction; diagnostics only, never polled. */
  commentId: string | null;
  state: VoiceTaskState;
  title: string | null;
  issueIdentifier: string | null;
}

export interface VoiceTaskStatusResult {
  taskId: string;
  state: VoiceTaskState;
  summary: string | null;
  title: string | null;
  approvalId: string | null;
}

export interface VoiceTaskCancelResult {
  taskId: string;
  cancelled: boolean;
  state: VoiceTaskState;
}

export interface VoiceTaskPermissionResult {
  taskId: string;
  decision: "approve" | "reject";
  approvalId: string;
  applied: boolean;
}

export type VoiceToolResult =
  | VoiceToolError
  | VoiceSpawnTaskResult
  | VoiceTaskStatusResult
  | VoiceTaskCancelResult
  | VoiceTaskPermissionResult;

export function isVoiceToolError(result: VoiceToolResult): result is VoiceToolError {
  return typeof (result as VoiceToolError).error === "string";
}

export interface VoiceBridgeIssue {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string | null;
  conversationAgentId: string | null;
  conversationUserId: string | null;
  assigneeAgentId: string | null;
}

export interface VoiceBridgeRun {
  id: string;
  agentId: string | null;
  issueId: string | null;
  status: string;
  summary: string | null;
  title: string | null;
  identifier: string | null;
}

export interface VoiceBridgeApproval {
  id: string;
  type: string;
  status: string;
}

/**
 * Narrow service surface. `createDbVoiceTaskBridge` implements it against the
 * real services; tests supply fakes and assert the call order.
 */
export interface VoiceTaskBridgeServices {
  getIssue(issueId: string): Promise<VoiceBridgeIssue | null>;
  addComment(input: {
    issueId: string;
    body: string;
    userId: string;
    clientRequestId: string;
  }): Promise<{ id: string }>;
  wakeAgent(input: {
    agentId: string;
    issueId: string;
    commentId: string;
    userId: string;
  }): Promise<{ runId: string | null }>;
  deliverConversationComments(input: {
    issueId: string;
    conversationAgentId: string;
  }): Promise<{ runId: string | null }>;
  getRun(taskId: string): Promise<VoiceBridgeRun | null>;
  cancelRun(input: { runId: string; reason: string }): Promise<boolean>;
  listPendingApprovals(input: { issueId: string }): Promise<VoiceBridgeApproval[]>;
  decideApproval(input: {
    approvalId: string;
    decision: "approve" | "reject";
    userId: string;
    run: VoiceBridgeRun;
    issueId: string | null;
  }): Promise<{ applied: boolean }>;
}

export interface VoiceTaskBridge {
  spawnTask(input: { instruction: string; title?: string | null; clientRequestId?: string }): Promise<VoiceToolResult>;
  getTaskStatus(input: { taskId: string }): Promise<VoiceToolResult>;
  cancelTask(input: { taskId: string }): Promise<VoiceToolResult>;
  respondPermission(input: { taskId: string; decision: "approve" | "reject" }): Promise<VoiceToolResult>;
}

export interface VoiceTaskBridgeOptions {
  companyId: string;
  userId: string;
  /** Conversation issue the voice session is bound to; null disables writes. */
  issueId?: string | null;
  services: VoiceTaskBridgeServices;
  logger?: VoiceTaskBridgeLogger;
  /** Prefix for the comment idempotency key. */
  clientRequestIdPrefix?: string;
}

const MAX_INSTRUCTION_LENGTH = 20_000;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error ?? "").trim();
  return text.length > 0 ? text.slice(0, 300) : "未知错误";
}

function normalizeTaskState(status: string | null | undefined): VoiceTaskState {
  switch (status) {
    case "queued":
    case "running":
    case "succeeded":
    case "failed":
    case "cancelled":
    case "interrupted":
    case "timed_out":
      return status;
    case "scheduled_retry":
      return "queued";
    default:
      return "unknown";
  }
}

export function createVoiceTaskBridge(options: VoiceTaskBridgeOptions): VoiceTaskBridge {
  const { companyId, userId, services } = options;
  const issueId = options.issueId?.trim() || null;
  const log = options.logger;
  const prefix = options.clientRequestIdPrefix?.trim() || "voice-realtime";

  async function guard<T extends VoiceToolResult>(run: () => Promise<T>): Promise<T | VoiceToolError> {
    try {
      return await run();
    } catch (error) {
      const message = errorMessage(error);
      log?.warn({ err: error, companyId, issueId }, "voice task tool failed");
      return { error: message };
    }
  }

  async function requireBoundIssue(): Promise<VoiceBridgeIssue> {
    if (!issueId) throw new Error("语音会话没有绑定对话，无法执行这个操作");
    const issue = await services.getIssue(issueId);
    if (!issue || issue.companyId !== companyId) throw new Error("当前对话不可用");
    return issue;
  }

  async function loadTask(taskId: string): Promise<VoiceBridgeRun> {
    if (!taskId) throw new Error("缺少任务 id");
    const run = await services.getRun(taskId);
    if (!run) throw new Error("找不到这个任务");
    return run;
  }

  async function loadPendingApprovals(run: VoiceBridgeRun): Promise<VoiceBridgeApproval[]> {
    if (!run.issueId) return [];
    const approvals = await services.listPendingApprovals({ issueId: run.issueId });
    return approvals.filter((approval) => approval.status === "pending");
  }

  return {
    async spawnTask(input) {
      return guard(async () => {
        const issue = await requireBoundIssue();
        const instruction = (input.instruction ?? "").trim();
        if (!instruction) return { error: "缺少要执行的指令" };
        if (instruction.length > MAX_INSTRUCTION_LENGTH) return { error: "指令太长" };

        const agentId = issue.conversationAgentId ?? issue.assigneeAgentId;
        if (!agentId) return { error: "当前对话没有可用的 agent" };
        // routes/issues.ts only lets the conversation owner message a chat; the
        // voice tool must not widen that.
        if (
          issue.conversationAgentId
          && issue.conversationUserId
          && issue.conversationUserId !== userId
        ) {
          return { error: "只有对话的所有者可以在这里派任务" };
        }

        const clientRequestId = input.clientRequestId?.trim()
          || `${prefix}:${randomUUID()}`;
        const comment = await services.addComment({
          issueId: issue.id,
          body: instruction,
          userId,
          clientRequestId,
        });

        // A chat issue delivers through the conversation outbox (the same
        // path routes/issues.ts uses); a task issue wakes its assignee.
        const wake = issue.conversationAgentId
          ? await services.deliverConversationComments({
              issueId: issue.id,
              conversationAgentId: issue.conversationAgentId,
            })
          : await services.wakeAgent({
              agentId,
              issueId: issue.id,
              commentId: comment.id,
              userId,
            });

        const title = input.title?.trim() || issue.title || null;
        if (!wake.runId) {
          log?.warn(
            { companyId, issueId: issue.id, commentId: comment.id, agentId },
            "voice spawn_task submitted the task but observed no wake run to poll",
          );
        }
        return {
          accepted: true as const,
          taskId: wake.runId ?? null,
          commentId: comment.id,
          state: "queued" as VoiceTaskState,
          title,
          issueIdentifier: issue.identifier,
        };
      });
    },

    async getTaskStatus(input) {
      return guard(async () => {
        const run = await loadTask((input.taskId ?? "").trim());
        const approvals = await loadPendingApprovals(run);
        const state = approvals.length > 0
          ? "needs_approval"
          : normalizeTaskState(run.status);
        return {
          taskId: run.id,
          state,
          summary: run.summary,
          title: run.title,
          approvalId: approvals[0]?.id ?? null,
        };
      });
    },

    async cancelTask(input) {
      return guard(async () => {
        await requireBoundIssue();
        const run = await loadTask((input.taskId ?? "").trim());
        const cancelled = await services.cancelRun({
          runId: run.id,
          reason: "Cancelled by realtime voice request",
        });
        return {
          taskId: run.id,
          cancelled,
          state: cancelled ? "cancelled" : normalizeTaskState(run.status),
        };
      });
    },

    async respondPermission(input) {
      return guard(async () => {
        const decision = input.decision === "approve" || input.decision === "reject"
          ? input.decision
          : null;
        if (!decision) return { error: "decision 只能是 approve 或 reject" };
        const run = await loadTask((input.taskId ?? "").trim());
        const approvals = await loadPendingApprovals(run);
        const approval = approvals[0];
        if (!approval) return { error: "这个任务没有等待处理的审批" };
        const result = await services.decideApproval({
          approvalId: approval.id,
          decision,
          userId,
          run,
          issueId: run.issueId,
        });
        return {
          taskId: run.id,
          decision,
          approvalId: approval.id,
          applied: result.applied,
        };
      });
    },
  };
}

export interface ParsedToolCall {
  name: string;
  args: RealtimeJsonObject;
}

export type ToolArgumentParseResult =
  | { ok: true; call: ParsedToolCall }
  | { ok: false; error: VoiceToolError };

/** Parses the `arguments` payload Sophon delivers (JSON string or object). */
export function parseVoiceToolArguments(
  name: string,
  rawArguments: unknown,
): ToolArgumentParseResult {
  if (rawArguments === null || rawArguments === undefined || rawArguments === "") {
    return { ok: true, call: { name, args: {} } };
  }
  const value = typeof rawArguments === "string"
    ? (() => {
        try {
          return JSON.parse(rawArguments) as unknown;
        } catch {
          return null;
        }
      })()
    : rawArguments;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: { error: "工具参数不是合法的 JSON 对象" } };
  }
  return { ok: true, call: { name, args: value as RealtimeJsonObject } };
}

export async function executeVoiceTool(
  bridge: VoiceTaskBridge | null,
  name: string,
  rawArguments: unknown,
): Promise<VoiceToolResult> {
  const parsed = parseVoiceToolArguments(name, rawArguments);
  if (!parsed.ok) return parsed.error;
  const { args } = parsed.call;

  const stringArg = (key: string): string =>
    typeof args[key] === "string" ? (args[key] as string) : "";

  switch (name as VoiceTaskToolName) {
    case VOICE_TASK_TOOL_NAMES.spawnTask:
      if (!bridge) return { error: "语音会话没有可用的任务通道" };
      return bridge.spawnTask({
        instruction: stringArg("instruction"),
        title: stringArg("title") || null,
        clientRequestId: stringArg("clientRequestId") || undefined,
      });
    case VOICE_TASK_TOOL_NAMES.getTaskStatus:
      if (!bridge) return { error: "语音会话没有可用的任务通道" };
      return bridge.getTaskStatus({ taskId: stringArg("taskId") });
    case VOICE_TASK_TOOL_NAMES.cancelTask:
      if (!bridge) return { error: "语音会话没有可用的任务通道" };
      return bridge.cancelTask({ taskId: stringArg("taskId") });
    case VOICE_TASK_TOOL_NAMES.respondPermission: {
      if (!bridge) return { error: "语音会话没有可用的任务通道" };
      const decision = stringArg("decision");
      if (decision !== "approve" && decision !== "reject") {
        return { error: "decision 只能是 approve 或 reject" };
      }
      return bridge.respondPermission({ taskId: stringArg("taskId"), decision });
    }
    default:
      return { error: `未知工具：${name || "(空)"}` };
  }
}

// ---------------------------------------------------------------------------
// Database-backed wiring
// ---------------------------------------------------------------------------

export interface DbVoiceTaskBridgeOptions {
  db: Db;
  companyId: string;
  userId: string;
  issueId?: string | null;
  logger?: VoiceTaskBridgeLogger;
}

function readNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Builds the runtime service surface. Heavy services are imported lazily so a
 * unit test that only exercises `createVoiceTaskBridge` stays cheap.
 */
export function createDbVoiceTaskBridgeServices(
  options: DbVoiceTaskBridgeOptions,
): VoiceTaskBridgeServices {
  const { db, companyId, userId } = options;

  type IssueService = ReturnType<typeof issueServiceFactory>;
  type HeartbeatService = ReturnType<typeof heartbeatServiceFactory>;
  let issueSvc: IssueService | null = null;
  let heartbeatSvc: HeartbeatService | null = null;

  const getIssueSvc = async (): Promise<IssueService> => {
    if (!issueSvc) {
      const { issueService } = await import("../issues.js");
      issueSvc = issueService(db);
    }
    return issueSvc;
  };
  const getHeartbeat = async (): Promise<HeartbeatService> => {
    if (!heartbeatSvc) {
      const { heartbeatService } = await import("../heartbeat.js");
      heartbeatSvc = heartbeatService(db);
    }
    return heartbeatSvc;
  };

  const runSelection = {
    id: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    issueId: heartbeatRuns.issueId,
    status: heartbeatRuns.status,
    error: heartbeatRuns.error,
    resultJson: heartbeatRuns.resultJson,
    title: issues.title,
    identifier: issues.identifier,
  };

  const mapRun = (row: {
    id: string;
    agentId: string | null;
    issueId: string | null;
    status: string;
    error: string | null;
    resultJson: Record<string, unknown> | null;
    title: string | null;
    identifier: string | null;
  }): VoiceBridgeRun => {
    const result = row.resultJson && typeof row.resultJson === "object" ? row.resultJson : null;
    const summary =
      readNonEmpty(result?.summary)
      ?? readNonEmpty(result?.result)
      ?? readNonEmpty(result?.message)
      ?? readNonEmpty(row.error);
    return {
      id: row.id,
      agentId: row.agentId,
      issueId: row.issueId,
      status: row.status,
      summary,
      title: row.title,
      identifier: row.identifier,
    };
  };

  async function selectRun(taskId: string): Promise<VoiceBridgeRun | null> {
    const [row] = await db
      .select(runSelection)
      .from(heartbeatRuns)
      .leftJoin(issues, eq(issues.id, heartbeatRuns.issueId))
      .where(and(eq(heartbeatRuns.id, taskId), eq(heartbeatRuns.companyId, companyId)))
      .limit(1);
    return row ? mapRun(row) : null;
  }

  return {
    async getIssue(issueId) {
      if (!isUuidLike(issueId)) return null;
      const svc = await getIssueSvc();
      const issue = await svc.getById(issueId);
      if (!issue) return null;
      if (issue.companyId !== companyId) return null;
      // The upgrade only proves company membership; issue privacy and access
      // grants still have to allow this user to comment here.
      const { authorizationService } = await import("../authorization.js");
      const decision = await authorizationService(db).decide({
        actor: { type: "board", userId, source: "session", ignoreInstanceAdmin: true },
        action: "issue:comment",
        // `authorization.ts` refuses issue:comment when the resource omits any of
        // these three fields (see the deny_unsupported_action guard), so they have
        // to carry the issue's actual state rather than just its id.
        resource: {
          type: "issue",
          companyId,
          issueId: issue.id,
          status: issue.status,
          assigneeAgentId: issue.assigneeAgentId ?? null,
          assigneeUserId: issue.assigneeUserId ?? null,
        },
      });
      if (!decision.allowed) {
        options.logger?.warn(
          { companyId, issueId: issue.id, userId, reason: decision.reason },
          "voice tool refused: the user cannot comment on this issue",
        );
        return null;
      }
      return {
        id: issue.id,
        companyId: issue.companyId,
        identifier: issue.identifier ?? null,
        title: issue.title ?? null,
        conversationAgentId: issue.conversationAgentId ?? null,
        conversationUserId: issue.conversationUserId ?? null,
        assigneeAgentId: issue.assigneeAgentId ?? null,
      };
    },

    async addComment(input) {
      // The comment id doubles as an idempotency key: a retried tool call must
      // not post the instruction twice.
      const [existing] = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(and(
          eq(issueComments.companyId, companyId),
          eq(issueComments.issueId, input.issueId),
          eq(issueComments.authorUserId, userId),
          eq(issueComments.clientRequestId, input.clientRequestId),
        ))
        .limit(1);
      if (existing) return { id: existing.id };

      const svc = await getIssueSvc();
      const { logActivity, publishActivity } = await import("../activity-log.js");
      const publications: ActivityPublication[] = [];
      const saved = await db.transaction(async (transaction) => {
        const tx = transaction as unknown as Db;
        const comment = await svc.addComment(
          input.issueId,
          input.body,
          { userId },
          { authorType: "user", clientRequestId: input.clientRequestId },
          tx,
        );
        await logActivity(tx, {
          companyId,
          actorType: "user",
          actorId: userId,
          action: "issue.comment_added",
          entityType: "issue",
          entityId: input.issueId,
          details: {
            commentId: comment.id,
            source: "realtime_voice",
            bodySnippet: input.body.slice(0, 120),
          },
        }, publications);
        return comment;
      });
      for (const publication of publications) publishActivity(publication);
      return { id: saved.id };
    },

    async wakeAgent(input) {
      const heartbeat = await getHeartbeat();
      const run = await heartbeat.wakeup(input.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: {
          issueId: input.issueId,
          commentId: input.commentId,
          mutation: "comment",
          origin: "realtime_voice",
        },
        requestedByActorType: "user",
        requestedByActorId: input.userId,
        contextSnapshot: {
          issueId: input.issueId,
          taskId: input.issueId,
          commentId: input.commentId,
          wakeCommentId: input.commentId,
          source: "issue.comment",
          wakeReason: "issue_commented",
        },
      });
      return { runId: run && typeof run.id === "string" ? run.id : null };
    },

    async deliverConversationComments(input) {
      const { deliverConversationComments } = await import("../agent-conversations.js");
      const heartbeat = await getHeartbeat();
      let runId: string | null = null;
      const capture: Parameters<typeof deliverConversationCommentsFn>[2] = async (agentId, wakeOptions) => {
        const run = await heartbeat.wakeup(agentId, wakeOptions);
        if (run && typeof run.id === "string") runId = run.id;
        return run;
      };
      await deliverConversationComments(
        db,
        {
          id: input.issueId,
          companyId,
          conversationAgentId: input.conversationAgentId,
        },
        capture,
      );
      return { runId };
    },

    async getRun(taskId) {
      if (!isUuidLike(taskId)) return null;
      const run = await selectRun(taskId);
      if (run) return run;

      // A comment id may still arrive from an older client or a direct tool call;
      // resolve it to the newest run of its issue — but only a run created after
      // the comment, never an older finished one. spawn_task itself now returns a
      // null task id instead of the comment id when the wake produced no run.
      const [comment] = await db
        .select({ issueId: issueComments.issueId, createdAt: issueComments.createdAt })
        .from(issueComments)
        .where(and(eq(issueComments.id, taskId), eq(issueComments.companyId, companyId)))
        .limit(1);
      if (!comment) return null;
      const [row] = await db
        .select(runSelection)
        .from(heartbeatRuns)
        .leftJoin(issues, eq(issues.id, heartbeatRuns.issueId))
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.issueId, comment.issueId),
          gte(heartbeatRuns.createdAt, comment.createdAt),
        ))
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(1);
      return row ? mapRun(row) : null;
    },

    async cancelRun(input) {
      const heartbeat = await getHeartbeat();
      const run = await heartbeat.cancelRun(input.runId, input.reason, {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: userId },
      });
      return Boolean(run);
    },

    async listPendingApprovals(input) {
      if (!isUuidLike(input.issueId)) return [];
      const { issueApprovalService } = await import("../issue-approvals.js");
      const svc = issueApprovalService(db);
      const approvals = await svc.listApprovalsForIssue(input.issueId);
      return approvals.map((approval) => ({
        id: approval.id,
        type: approval.type,
        status: approval.status,
      }));
    },

    async decideApproval(input) {
      const { approvalService } = await import("../approvals.js");
      const { logActivity } = await import("../activity-log.js");
      const svc = approvalService(db);
      const { applied } = input.decision === "approve"
        ? await svc.approve(input.approvalId, userId, "Approved via realtime voice")
        : await svc.reject(input.approvalId, userId, "Rejected via realtime voice");

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: input.decision === "approve" ? "approval.approved" : "approval.rejected",
        entityType: "approval",
        entityId: input.approvalId,
        details: {
          source: "realtime_voice",
          issueId: input.issueId,
          runId: input.run.id,
        },
      });

      // The requester must resume: resolving the approval alone does not wake
      // the agent that asked for it (routes/approvals.ts does the same wake).
      if (applied && input.run.agentId) {
        const heartbeat = await getHeartbeat();
        await heartbeat.wakeup(input.run.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: input.decision === "approve" ? "approval_approved" : "approval_rejected",
          payload: {
            approvalId: input.approvalId,
            approvalStatus: input.decision === "approve" ? "approved" : "rejected",
            issueId: input.issueId,
            issueIds: input.issueId ? [input.issueId] : [],
          },
          requestedByActorType: "user",
          requestedByActorId: userId,
          contextSnapshot: {
            source: input.decision === "approve" ? "approval.approved" : "approval.rejected",
            approvalId: input.approvalId,
            approvalStatus: input.decision === "approve" ? "approved" : "rejected",
            issueId: input.issueId,
            issueIds: input.issueId ? [input.issueId] : [],
            taskId: input.issueId,
            wakeReason: input.decision === "approve" ? "approval_approved" : "approval_rejected",
            origin: "realtime_voice",
          },
        });
      }

      return { applied };
    },
  };
}

export function createDbVoiceTaskBridge(options: DbVoiceTaskBridgeOptions): VoiceTaskBridge {
  return createVoiceTaskBridge({
    companyId: options.companyId,
    userId: options.userId,
    issueId: options.issueId ?? null,
    services: createDbVoiceTaskBridgeServices(options),
    logger: options.logger,
  });
}
