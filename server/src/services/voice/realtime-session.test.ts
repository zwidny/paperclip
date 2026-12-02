import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VoiceRealtimeSession,
  buildVoiceAnnouncementText,
  type VoiceRealtimeClientSocket,
  type VoiceRealtimeUpstreamSocket,
} from "./realtime-session.js";
import type { VoiceTaskBridge, VoiceTaskStatusResult } from "./voice-task-bridge.js";

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const OPEN = 1;

type Frame = Record<string, unknown>;

/** Minimal ws-like socket: records sends and replays emitted events. */
class FakeSocket {
  readyState = OPEN;
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  frames(): Frame[] {
    return this.sent.map((raw) => JSON.parse(raw) as Frame);
  }

  framesOfType(type: string): Frame[] {
    return this.frames().filter((frame) => frame.type === type);
  }

  itemsOfKind(kind: string): Frame[] {
    return this.framesOfType("conversation.item.create")
      .filter((frame) => (frame.item as Frame | undefined)?.type === kind);
  }
}

function createBridgeMock() {
  const bridge: VoiceTaskBridge & {
    spawnTask: ReturnType<typeof vi.fn>;
    getTaskStatus: ReturnType<typeof vi.fn>;
    cancelTask: ReturnType<typeof vi.fn>;
    respondPermission: ReturnType<typeof vi.fn>;
  } = {
    spawnTask: vi.fn(async () => ({
      accepted: true as const,
      taskId: "run-1",
      state: "queued" as const,
      title: "今日任务",
      issueIdentifier: "PAP-12",
    })),
    getTaskStatus: vi.fn(async (): Promise<VoiceTaskStatusResult> => ({
      taskId: "run-1",
      state: "running",
      summary: null,
      title: "今日任务",
      approvalId: null,
    })),
    cancelTask: vi.fn(async () => ({ taskId: "run-1", cancelled: true, state: "cancelled" as const })),
    respondPermission: vi.fn(async () => ({
      taskId: "run-1",
      decision: "approve" as const,
      approvalId: "approval-1",
      applied: true,
    })),
  };
  return bridge;
}

interface SessionFixture {
  client: FakeSocket;
  upstream: FakeSocket;
  session: VoiceRealtimeSession;
  bridge: ReturnType<typeof createBridgeMock>;
}

function startSession(options: {
  issueId?: string | null;
  bridge?: VoiceTaskBridge | null;
  taskPollMs?: number;
} = {}): SessionFixture {
  const client = new FakeSocket();
  const upstream = new FakeSocket();
  const bridge = (options.bridge === undefined ? createBridgeMock() : options.bridge)
    ?? createBridgeMock();

  const session = new VoiceRealtimeSession({
    companyId: "company-1",
    client: client as unknown as VoiceRealtimeClientSocket,
    issueId: options.issueId === undefined ? "issue-1" : options.issueId,
    taskBridge: options.bridge === null ? null : (bridge as VoiceTaskBridge),
    createUpstream: () => upstream as unknown as VoiceRealtimeUpstreamSocket,
    connectTimeoutMs: 0,
    taskPollMs: options.taskPollMs ?? 10,
    announcementRetryMs: 20,
    logger: silentLogger,
  });

  session.start();
  upstream.emit("open");
  return { client, upstream, session, bridge: bridge as ReturnType<typeof createBridgeMock> };
}

/** Lets queued promise callbacks run without advancing the poll interval. */
async function tick(ms = 1): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

function sendUpstream(socket: FakeSocket, frame: Frame): void {
  socket.emit("message", JSON.stringify(frame));
}

/** Emits the two Sophon events that complete one function call. */
async function emitFunctionCall(
  socket: FakeSocket,
  input: { callId: string; name: string; args: Record<string, unknown> },
): Promise<void> {
  sendUpstream(socket, {
    type: "response.output_item.added",
    item: { type: "function_call", call_id: input.callId, name: input.name },
  });
  sendUpstream(socket, {
    type: "response.function_call_arguments.done",
    call_id: input.callId,
    arguments: JSON.stringify(input.args),
  });
  await tick();
}

describe("realtime session tool advertisement", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("offers all task tools when bound to an issue", () => {
    const { upstream, session } = startSession();
    const update = upstream.framesOfType("session.update")[0]!;
    const tools = (((update.session as Frame).extra_body as { tools?: Array<{ name: string }> })?.tools) ?? [];

    expect(tools.map((tool) => tool.name)).toEqual([
      "spawn_task",
      "get_task_status",
      "cancel_task",
      "respond_permission",
    ]);
    expect((((update.session as Frame).extra_body as { tool_choice?: string }) ?? {}).tool_choice).toBe("auto");
    expect(String((update.session as Frame).instructions)).toContain("不要念出任务 id");
    session.dispose();
  });

  it("offers only the status tool without a bound issue", () => {
    const { upstream, session } = startSession({ issueId: null });
    const update = upstream.framesOfType("session.update")[0]!;
    const tools = (((update.session as Frame).extra_body as { tools?: Array<{ name: string }> })?.tools) ?? [];

    expect(tools.map((tool) => tool.name)).toEqual(["get_task_status"]);
    session.dispose();
  });

  it("advertises no tools when no bridge is wired", () => {
    const { upstream, session } = startSession({ bridge: null });
    const update = upstream.framesOfType("session.update")[0]!;

    expect("tools" in (update.session as Frame)).toBe(false);
    expect("tool_choice" in (update.session as Frame)).toBe(false);
    session.dispose();
  });
});

describe("realtime session function calls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("executes the tool and returns a function_call_output plus a bare response.create", async () => {
    const { upstream, session, bridge } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });

    expect(bridge.spawnTask).toHaveBeenCalledTimes(1);
    expect(bridge.spawnTask).toHaveBeenCalledWith({
      instruction: "列出今天的任务",
      title: null,
      clientRequestId: undefined,
    });

    const outputs = upstream.itemsOfKind("function_call_output");
    expect(outputs).toHaveLength(1);
    expect((outputs[0]!.item as Frame).call_id).toBe("call_1");
    expect(JSON.parse(String((outputs[0]!.item as Frame).output))).toMatchObject({
      accepted: true,
      taskId: "run-1",
    });

    const creates = upstream.framesOfType("response.create");
    expect(creates).toHaveLength(1);
    expect("response" in creates[0]!).toBe(false);
    session.dispose();
  });

  it("executes a call id only once even when the event repeats", async () => {
    const { upstream, session, bridge } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });

    expect(bridge.getTaskStatus).toHaveBeenCalledTimes(1);
    expect(upstream.itemsOfKind("function_call_output")).toHaveLength(1);
    session.dispose();
  });

  it("does not execute a function call until its arguments arrive", async () => {
    const { upstream, session, bridge } = startSession();

    sendUpstream(upstream, {
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_1", name: "spawn_task" },
    });
    await tick();

    expect(bridge.spawnTask).not.toHaveBeenCalled();
    session.dispose();
  });

  it("returns an error payload instead of breaking the session when the tool throws", async () => {
    const bridge = createBridgeMock();
    bridge.spawnTask.mockRejectedValueOnce(new Error("comment rejected"));
    const { upstream, session } = startSession({ bridge });
    const client = session.getState();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });

    const outputs = upstream.itemsOfKind("function_call_output");
    expect(JSON.parse(String((outputs[0]!.item as Frame).output))).toEqual({
      error: "comment rejected",
    });
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    // The relay is still alive: a later upstream event is still forwarded.
    sendUpstream(upstream, { type: "session.updated", session: { turn_state: "idle" } });
    expect(client).toEqual({ activeResponseId: null, turnState: null, epoch: null });
    expect(session.getState().turnState).toBe("idle");
    session.dispose();
  });

  it("returns a timeout error when a tool never settles", async () => {
    const bridge = createBridgeMock();
    bridge.spawnTask.mockImplementationOnce(() => new Promise(() => {}));
    const { upstream, session } = startSession({ bridge });

    sendUpstream(upstream, {
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_slow", name: "spawn_task" },
    });
    sendUpstream(upstream, {
      type: "response.function_call_arguments.done",
      call_id: "call_slow",
      arguments: "{\"instruction\":\"卡住\"}",
    });
    await tick(1);
    expect(upstream.itemsOfKind("function_call_output")).toHaveLength(0);

    await tick(25_000);
    const outputs = upstream.itemsOfKind("function_call_output");
    expect(outputs).toHaveLength(1);
    expect(JSON.parse(String((outputs[0]!.item as Frame).output))).toEqual({
      error: "工具执行超时",
    });
    session.dispose();
  });

  it("rejects an unknown tool name without calling the bridge", async () => {
    const { upstream, session, bridge } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "delete_everything",
      args: {},
    });

    expect(bridge.spawnTask).not.toHaveBeenCalled();
    const outputs = upstream.itemsOfKind("function_call_output");
    expect(JSON.parse(String((outputs[0]!.item as Frame).output))).toEqual({
      error: "未知工具：delete_everything",
    });
    session.dispose();
  });
});

describe("realtime session announcements", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function spawnAndFinish(
    fixture: SessionFixture,
    status: Partial<VoiceTaskStatusResult>,
  ): Promise<void> {
    await emitFunctionCall(fixture.upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });
    fixture.bridge.getTaskStatus.mockResolvedValue({
      taskId: "run-1",
      state: "succeeded",
      summary: "三条任务",
      title: "今日任务",
      approvalId: null,
      ...status,
    });
    await tick(12);
  }

  it("queues the announcement while a response is active and injects it afterwards", async () => {
    const fixture = startSession();
    const { upstream, session } = fixture;

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await spawnAndFinish(fixture, {});

    expect(session.getState().activeResponseId).toBe("resp-1");
    expect(session.getPendingAnnouncementCount()).toBe(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);

    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();

    const messages = upstream.itemsOfKind("message");
    expect(messages).toHaveLength(1);
    expect((messages[0]!.item as Frame).role).toBe("user");
    expect(JSON.stringify((messages[0]!.item as Frame).content)).toContain("任务「今日任务」已完成");
    expect(session.getPendingAnnouncementCount()).toBe(0);
    session.dispose();
  });

  it("waits for the user turn to end instead of dropping the announcement", async () => {
    const fixture = startSession();
    const { upstream, session } = fixture;

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    await spawnAndFinish(fixture, {});

    expect(session.getPendingAnnouncementCount()).toBe(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);

    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-2" } });
    await tick();

    expect(upstream.itemsOfKind("message")).toHaveLength(1);
    session.dispose();
  });

  it("announces a finished task only once", async () => {
    const fixture = startSession();
    const { upstream, session, bridge } = fixture;

    await spawnAndFinish(fixture, {});
    expect(upstream.itemsOfKind("message")).toHaveLength(1);
    const statusCalls = bridge.getTaskStatus.mock.calls.length;

    // A later tool call naming the same run must not restart polling.
    await emitFunctionCall(upstream, {
      callId: "call_2",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    await tick(30);
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-3" } });
    await tick();

    expect(bridge.getTaskStatus.mock.calls.length).toBe(statusCalls + 1); // only the direct call
    expect(upstream.itemsOfKind("message")).toHaveLength(1);
    session.dispose();
  });

  it("never announces a task that is still running", async () => {
    const fixture = startSession();

    await spawnAndFinish(fixture, { state: "running", summary: null });
    await tick(40);

    expect(fixture.upstream.itemsOfKind("message")).toHaveLength(0);
    fixture.session.dispose();
  });

  it("words failures and approvals differently", async () => {
    for (const [status, expected] of [
      [{ state: "failed", summary: "权限不足" }, "没有成功"],
      [{ state: "needs_approval", summary: "要部署" }, "需要你确认"],
      [{ state: "cancelled", summary: null }, "已取消"],
    ] as const) {
      const fixture = startSession();
      await spawnAndFinish(fixture, status as Partial<VoiceTaskStatusResult>);
      const messages = fixture.upstream.itemsOfKind("message");
      expect(messages).toHaveLength(1);
      expect(JSON.stringify((messages[0]!.item as Frame).content)).toContain(expected);
      fixture.session.dispose();
    }
  });

  it("retries a rejected injection once, then gives up", async () => {
    const fixture = startSession();
    const { upstream, session } = fixture;

    await spawnAndFinish(fixture, {});
    expect(upstream.itemsOfKind("message")).toHaveLength(1);

    sendUpstream(upstream, {
      type: "error",
      error: { type: "response_create_without_input", message: "no input" },
    });
    await tick(20);

    expect(upstream.itemsOfKind("message")).toHaveLength(2);

    sendUpstream(upstream, {
      type: "error",
      error: { type: "response_create_without_input", message: "no input" },
    });
    await tick(40);

    expect(upstream.itemsOfKind("message")).toHaveLength(2);
    session.dispose();
  });

  it("clears the queue when the connection closes", async () => {
    const fixture = startSession();
    const { upstream, client, session } = fixture;

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await spawnAndFinish(fixture, {});
    expect(session.getPendingAnnouncementCount()).toBe(1);

    client.emit("close");
    await tick(60);

    expect(session.getPendingAnnouncementCount()).toBe(0);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);
  });
});

describe("buildVoiceAnnouncementText", () => {
  it("caps the summary length", () => {
    const text = buildVoiceAnnouncementText({
      state: "succeeded",
      title: "长任务",
      summary: "长".repeat(500),
    });

    expect(text.startsWith("任务「长任务」已完成。结果：")).toBe(true);
    expect(text.length).toBeLessThan(260);
    expect(text.endsWith("…")).toBe(true);
  });

  it("does not leak a task id", () => {
    const text = buildVoiceAnnouncementText({
      state: "succeeded",
      title: null,
      summary: null,
    });

    expect(text).toBe("任务「刚才的任务」已完成。没有更多细节。");
  });
});
