import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  createDbVoiceTaskBridgeServices,
  createVoiceTaskBridge,
  executeVoiceTool,
  isTerminalVoiceTaskState,
  isVoiceToolError,
  parseVoiceToolArguments,
  type VoiceBridgeIssue,
  type VoiceBridgeRun,
  type VoiceTaskBridgeServices,
} from "./voice-task-bridge.js";

const issueServiceMock = vi.hoisted(() => ({ getById: vi.fn() }));
const authorizationServiceMock = vi.hoisted(() => ({ decide: vi.fn() }));

vi.mock("../issues.js", () => ({
  issueService: () => issueServiceMock,
}));
vi.mock("../authorization.js", () => ({
  authorizationService: () => authorizationServiceMock,
}));

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
const ISSUE_ID = "issue-1";

function taskIssue(overrides: Partial<VoiceBridgeIssue> = {}): VoiceBridgeIssue {
  return {
    id: ISSUE_ID,
    companyId: COMPANY_ID,
    identifier: "PAP-12",
    title: "整理今天的任务",
    conversationAgentId: null,
    conversationUserId: null,
    assigneeAgentId: "agent-1",
    ...overrides,
  };
}

function run(overrides: Partial<VoiceBridgeRun> = {}): VoiceBridgeRun {
  return {
    id: "run-1",
    agentId: "agent-1",
    issueId: ISSUE_ID,
    status: "running",
    summary: null,
    title: "整理今天的任务",
    identifier: "PAP-12",
    ...overrides,
  };
}

/** Records the call order so the addComment -> wake ordering is provable. */
function createFakeServices(overrides: Partial<VoiceTaskBridgeServices> = {}) {
  const calls: string[] = [];
  const services: VoiceTaskBridgeServices = {
    getIssue: vi.fn(async () => {
      calls.push("getIssue");
      return taskIssue();
    }),
    addComment: vi.fn(async (input) => {
      calls.push(`addComment:${input.body}`);
      return { id: "comment-1" };
    }),
    wakeAgent: vi.fn(async () => {
      calls.push("wakeAgent");
      return { runId: "run-1" };
    }),
    deliverConversationComments: vi.fn(async () => {
      calls.push("deliverConversationComments");
      return { runId: "run-chat" };
    }),
    getRun: vi.fn(async () => {
      calls.push("getRun");
      return run();
    }),
    cancelRun: vi.fn(async () => {
      calls.push("cancelRun");
      return true;
    }),
    listPendingApprovals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => {
      calls.push("decideApproval");
      return { applied: true };
    }),
    ...overrides,
  };
  return { services, calls };
}

function build(options: {
  services: VoiceTaskBridgeServices;
  issueId?: string | null;
}) {
  return createVoiceTaskBridge({
    companyId: COMPANY_ID,
    userId: USER_ID,
    issueId: options.issueId === undefined ? ISSUE_ID : options.issueId,
    services: options.services,
  });
}

describe("spawn_task", () => {
  it("posts the instruction as a user comment and then wakes the assignee", async () => {
    const { services, calls } = createFakeServices();
    const bridge = build({ services });

    const result = await bridge.spawnTask({ instruction: "列出今天的任务", title: "今日任务" });

    expect(calls).toEqual(["getIssue", "addComment:列出今天的任务", "wakeAgent"]);
    expect(services.addComment).toHaveBeenCalledWith({
      issueId: ISSUE_ID,
      body: "列出今天的任务",
      userId: USER_ID,
      clientRequestId: expect.stringContaining("voice-realtime:"),
    });
    expect(services.wakeAgent).toHaveBeenCalledWith({
      agentId: "agent-1",
      issueId: ISSUE_ID,
      commentId: "comment-1",
      userId: USER_ID,
    });
    expect(result).toEqual({
      accepted: true,
      taskId: "run-1",
      commentId: "comment-1",
      state: "queued",
      title: "今日任务",
      issueIdentifier: "PAP-12",
    });
  });

  it("uses the conversation outbox when the issue is a chat", async () => {
    const { services, calls } = createFakeServices({
      getIssue: vi.fn(async () => taskIssue({ conversationAgentId: "agent-chat" })),
    });
    const bridge = build({ services });

    const result = await bridge.spawnTask({ instruction: "你好" });

    expect(calls).toEqual(["addComment:你好", "deliverConversationComments"]);
    expect(services.wakeAgent).not.toHaveBeenCalled();
    expect(services.deliverConversationComments).toHaveBeenCalledWith({
      issueId: ISSUE_ID,
      conversationAgentId: "agent-chat",
    });
    expect(result).toMatchObject({ accepted: true, taskId: "run-chat", state: "queued" });
  });

  it("does not masquerade the comment id as a task id when the wake produced no run", async () => {
    const { services } = createFakeServices({
      wakeAgent: vi.fn(async () => ({ runId: null })),
    });
    const bridge = build({ services });

    await expect(bridge.spawnTask({ instruction: "做点什么" })).resolves.toEqual({
      accepted: true,
      taskId: null,
      commentId: "comment-1",
      state: "queued",
      title: "整理今天的任务",
      issueIdentifier: "PAP-12",
    });
  });

  it("returns the run id as the task id and still carries the comment id", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    const result = await bridge.spawnTask({ instruction: "做点什么" });

    expect(result).toMatchObject({ accepted: true, taskId: "run-1", commentId: "comment-1" });
  });

  it("refuses to write without a bound issue", async () => {
    const { services, calls } = createFakeServices();
    const bridge = build({ services, issueId: null });

    const result = await bridge.spawnTask({ instruction: "列出今天的任务" });

    expect(isVoiceToolError(result)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses to write into someone else's chat", async () => {
    const { services } = createFakeServices({
      getIssue: vi.fn(async () => taskIssue({
        conversationAgentId: "agent-chat",
        conversationUserId: "user-2",
      })),
    });
    const bridge = build({ services });

    const result = await bridge.spawnTask({ instruction: "列出今天的任务" });

    expect(isVoiceToolError(result)).toBe(true);
    expect(services.addComment).not.toHaveBeenCalled();
    expect(services.deliverConversationComments).not.toHaveBeenCalled();
  });

  it("refuses an issue from another company", async () => {
    const getIssue = vi.fn(async () => taskIssue({ companyId: "company-2" }));
    const { services } = createFakeServices({ getIssue });
    const bridge = build({ services });

    const result = await bridge.spawnTask({ instruction: "列出今天的任务" });

    expect(isVoiceToolError(result)).toBe(true);
    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(services.addComment).not.toHaveBeenCalled();
    expect(services.wakeAgent).not.toHaveBeenCalled();
  });

  it("reports an issue without an agent instead of commenting into the void", async () => {
    const { services } = createFakeServices({
      getIssue: vi.fn(async () => taskIssue({ assigneeAgentId: null })),
    });
    const bridge = build({ services });

    const result = await bridge.spawnTask({ instruction: "列出今天的任务" });

    expect(isVoiceToolError(result)).toBe(true);
    expect(services.addComment).not.toHaveBeenCalled();
  });

  it("rejects a blank instruction", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    expect(isVoiceToolError(await bridge.spawnTask({ instruction: "   " }))).toBe(true);
    expect(services.addComment).not.toHaveBeenCalled();
  });
});

describe("get_task_status", () => {
  it("reports the run state and summary", async () => {
    const { services } = createFakeServices({
      getRun: vi.fn(async () => run({ status: "succeeded", summary: "三条任务" })),
    });
    const bridge = build({ services });

    await expect(bridge.getTaskStatus({ taskId: "run-1" })).resolves.toEqual({
      taskId: "run-1",
      state: "succeeded",
      summary: "三条任务",
      title: "整理今天的任务",
      approvalId: null,
    });
  });

  it("maps scheduled_retry to queued and unknown statuses to unknown", async () => {
    const { services } = createFakeServices({
      getRun: vi.fn(async () => run({ status: "scheduled_retry" })),
    });
    const bridge = build({ services });
    expect(await bridge.getTaskStatus({ taskId: "run-1" })).toMatchObject({ state: "queued" });

    const unknown = build({
      services: createFakeServices({ getRun: vi.fn(async () => run({ status: "weird" })) }).services,
    });
    expect(await unknown.getTaskStatus({ taskId: "run-1" })).toMatchObject({ state: "unknown" });
  });

  it("turns a pending approval into needs_approval", async () => {
    const { services } = createFakeServices({
      getRun: vi.fn(async () => run({ status: "running" })),
      listPendingApprovals: vi.fn(async () => [
        { id: "approval-1", type: "deploy", status: "pending" },
      ]),
    });
    const bridge = build({ services });

    await expect(bridge.getTaskStatus({ taskId: "run-1" })).resolves.toMatchObject({
      state: "needs_approval",
      approvalId: "approval-1",
    });
  });

  it("returns an error for an unknown task", async () => {
    const { services } = createFakeServices({ getRun: vi.fn(async () => null) });
    const bridge = build({ services });

    const result = await bridge.getTaskStatus({ taskId: "missing" });

    expect(isVoiceToolError(result)).toBe(true);
  });
});

describe("cancel_task", () => {
  it("cancels the run", async () => {
    const { services, calls } = createFakeServices();
    const bridge = build({ services });

    const result = await bridge.cancelTask({ taskId: "run-1" });

    expect(calls).toContain("cancelRun");
    expect(services.cancelRun).toHaveBeenCalledWith({
      runId: "run-1",
      reason: expect.stringContaining("voice"),
    });
    expect(result).toEqual({ taskId: "run-1", cancelled: true, state: "cancelled" });
  });

  it("reports the current state when the run was already terminal", async () => {
    const { services } = createFakeServices({
      getRun: vi.fn(async () => run({ status: "succeeded" })),
      cancelRun: vi.fn(async () => false),
    });
    const bridge = build({ services });

    await expect(bridge.cancelTask({ taskId: "run-1" })).resolves.toEqual({
      taskId: "run-1",
      cancelled: false,
      state: "succeeded",
    });
  });
});

describe("respond_permission", () => {
  it("approves the pending approval of the run and resumes the agent", async () => {
    const { services, calls } = createFakeServices({
      listPendingApprovals: vi.fn(async () => [
        { id: "approval-1", type: "deploy", status: "pending" },
      ]),
    });
    const bridge = build({ services });

    const result = await bridge.respondPermission({ taskId: "run-1", decision: "approve" });

    expect(calls).toContain("decideApproval");
    expect(services.decideApproval).toHaveBeenCalledWith({
      approvalId: "approval-1",
      decision: "approve",
      userId: USER_ID,
      run: expect.objectContaining({ id: "run-1" }),
      issueId: ISSUE_ID,
    });
    expect(result).toEqual({
      taskId: "run-1",
      decision: "approve",
      approvalId: "approval-1",
      applied: true,
    });
  });

  it("rejects an invalid decision without touching approvals", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    const result = await bridge.respondPermission({
      taskId: "run-1",
      decision: "maybe" as unknown as "approve",
    });

    expect(isVoiceToolError(result)).toBe(true);
    expect(services.decideApproval).not.toHaveBeenCalled();
  });

  it("reports when nothing is waiting for a decision", async () => {
    const { services } = createFakeServices({
      listPendingApprovals: vi.fn(async () => [
        { id: "approval-9", type: "deploy", status: "approved" },
      ]),
    });
    const bridge = build({ services });

    expect(isVoiceToolError(await bridge.respondPermission({
      taskId: "run-1",
      decision: "approve",
    }))).toBe(true);
  });
});

describe("error paths", () => {
  it("turns a throwing service into an error payload instead of escaping", async () => {
    const { services } = createFakeServices({
      addComment: vi.fn(async () => {
        throw new Error("comment rejected");
      }),
    });
    const bridge = build({ services });

    await expect(bridge.spawnTask({ instruction: "做点什么" })).resolves.toEqual({
      error: "comment rejected",
    });
  });

  it("keeps working after a previous tool failed", async () => {
    const { services } = createFakeServices({
      getRun: vi
        .fn()
        .mockRejectedValueOnce(new Error("db down"))
        .mockResolvedValueOnce(run({ status: "succeeded" })),
    });
    const bridge = build({ services });

    expect(isVoiceToolError(await bridge.getTaskStatus({ taskId: "run-1" }))).toBe(true);
    expect(await bridge.getTaskStatus({ taskId: "run-1" })).toMatchObject({ state: "succeeded" });
  });
});

describe("executeVoiceTool", () => {
  it("dispatches by name and parses JSON arguments", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    const result = await executeVoiceTool(
      bridge,
      "spawn_task",
      "{\"instruction\":\"列出今天的任务\"}",
    );

    expect(services.addComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: "列出今天的任务" }),
    );
    expect(result).toMatchObject({ accepted: true });
  });

  it("rejects malformed JSON", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    await expect(executeVoiceTool(bridge, "spawn_task", "{not json")).resolves.toEqual({
      error: "工具参数不是合法的 JSON 对象",
    });
  });

  it("rejects an unknown tool name", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    await expect(executeVoiceTool(bridge, "rm_rf", "{}")).resolves.toEqual({
      error: "未知工具：rm_rf",
    });
  });

  it("fails tool calls when no bridge is wired", async () => {
    await expect(executeVoiceTool(null, "get_task_status", "{\"taskId\":\"run-1\"}"))
      .resolves.toEqual({ error: "语音会话没有可用的任务通道" });
  });

  it("validates the permission decision before calling the bridge", async () => {
    const { services } = createFakeServices();
    const bridge = build({ services });

    await expect(executeVoiceTool(bridge, "respond_permission", "{\"taskId\":\"run-1\"}"))
      .resolves.toEqual({ error: "decision 只能是 approve 或 reject" });
  });
});

describe("parseVoiceToolArguments", () => {
  it("accepts an already-parsed object", () => {
    expect(parseVoiceToolArguments("get_task_status", { taskId: "run-1" })).toEqual({
      ok: true,
      call: { name: "get_task_status", args: { taskId: "run-1" } },
    });
  });

  it("treats empty arguments as an empty object", () => {
    expect(parseVoiceToolArguments("get_task_status", "")).toEqual({
      ok: true,
      call: { name: "get_task_status", args: {} },
    });
  });

  it("rejects arrays and scalars", () => {
    expect(parseVoiceToolArguments("x", "[]").ok).toBe(false);
    expect(parseVoiceToolArguments("x", "\"text\"").ok).toBe(false);
  });
});

describe("terminal states", () => {
  it("only treats finished states as terminal", () => {
    for (const state of ["succeeded", "failed", "cancelled", "interrupted", "timed_out", "needs_approval"]) {
      expect(isTerminalVoiceTaskState(state)).toBe(true);
    }
    for (const state of ["queued", "running", "unknown", "weird", null]) {
      expect(isTerminalVoiceTaskState(state)).toBe(false);
    }
  });
});

describe("db-backed getIssue authorization", () => {
  const ISSUE_UUID = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    issueServiceMock.getById.mockReset();
    authorizationServiceMock.decide.mockReset();
  });

  function issueRow(overrides: Record<string, unknown> = {}) {
    return {
      id: ISSUE_UUID,
      companyId: COMPANY_ID,
      identifier: "PAP-12",
      title: "整理今天的任务",
      conversationAgentId: null,
      conversationUserId: null,
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
      status: "in_progress",
      ...overrides,
    };
  }

  function services() {
    return createDbVoiceTaskBridgeServices({
      db: {} as Db,
      companyId: COMPANY_ID,
      userId: USER_ID,
    });
  }

  it("passes status and both assignee fields into the authorization resource", async () => {
    issueServiceMock.getById.mockResolvedValue(issueRow());
    authorizationServiceMock.decide.mockResolvedValue({ allowed: true });

    const issue = await services().getIssue(ISSUE_UUID);

    expect(issue).toMatchObject({ id: ISSUE_UUID, assigneeAgentId: "agent-1" });
    expect(authorizationServiceMock.decide).toHaveBeenCalledWith({
      actor: { type: "board", userId: USER_ID, source: "session", ignoreInstanceAdmin: true },
      action: "issue:comment",
      resource: {
        type: "issue",
        companyId: COMPANY_ID,
        issueId: ISSUE_UUID,
        status: "in_progress",
        assigneeAgentId: "agent-1",
        assigneeUserId: null,
      },
    });
  });

  it("passes a set assignee user through unchanged", async () => {
    issueServiceMock.getById.mockResolvedValue(issueRow({ assigneeUserId: "user-2" }));
    authorizationServiceMock.decide.mockResolvedValue({ allowed: true });

    await services().getIssue(ISSUE_UUID);

    expect(authorizationServiceMock.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.objectContaining({
          status: "in_progress",
          assigneeAgentId: "agent-1",
          assigneeUserId: "user-2",
        }),
      }),
    );
  });
});
