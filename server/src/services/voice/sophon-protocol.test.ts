import { describe, expect, it } from "vitest";
import {
  buildSophonSessionUpdate,
  buildSophonTools,
  createSophonProtocol,
  DEFAULT_VOICE_REALTIME_VOICE,
  isVoiceTaskToolName,
  responseBodyFromEnvelope,
  SOPHON_INPUT_SAMPLE_RATE,
  SOPHON_MIN_RELEASE_AFTER_S,
  SOPHON_MIN_RELEASE_S,
  SOPHON_OUTPUT_SAMPLE_RATE,
  sophonAnnouncementItem,
  sophonFunctionCallOutputItem,
  sophonResponseCreate,
  sophonResponseInstructionsItem,
  stripSophonResponseOverrides,
  VOICE_REALTIME_TOOL_INSTRUCTIONS,
  VOICE_TASK_TOOL_NAMES,
} from "./sophon-protocol.js";

describe("sophon protocol constants", () => {
  it("pins the 16 kHz input and 24 kHz output rates", () => {
    expect(SOPHON_INPUT_SAMPLE_RATE).toBe(16000);
    expect(SOPHON_OUTPUT_SAMPLE_RATE).toBe(24000);
  });

  it("keeps the release grace period enabled", () => {
    expect(SOPHON_MIN_RELEASE_S).toBeGreaterThan(0);
    expect(SOPHON_MIN_RELEASE_S).toBeLessThan(1);
    expect(SOPHON_MIN_RELEASE_AFTER_S).toBeGreaterThan(0);
    expect(SOPHON_MIN_RELEASE_AFTER_S).toBeLessThan(SOPHON_MIN_RELEASE_S + 1);
  });
});

describe("buildSophonSessionUpdate", () => {
  it("sends the documented Phase 1 session shape", () => {
    const frame = buildSophonSessionUpdate({ instructions: "简短回答", voice: "chelsie" });

    expect(frame).toEqual({
      type: "session.update",
      session: {
        modalities: ["text", "audio"],
        voice: "chelsie",
        input_audio_format: "pcm_f32le",
        output_audio_format: "pcm16",
        input_audio_transcription: { model: "whisper-1" },
        turn_detection: { type: "server_vad" },
        instructions: "简短回答",
      },
    });
  });

  it("falls back to the default voice and omits blank instructions", () => {
    const frame = buildSophonSessionUpdate({ instructions: "   " });
    const session = frame.session as Record<string, unknown>;

    expect(session.voice).toBe(DEFAULT_VOICE_REALTIME_VOICE);
    expect("instructions" in session).toBe(false);
  });
});

describe("call_id -> function name mapping", () => {
  it("fills the name from response.output_item.added", () => {
    const protocol = createSophonProtocol();
    protocol.normalizeIncoming({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_1", name: "spawn_task" },
    });

    const done = protocol.normalizeIncoming({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      arguments: "{\"instruction\":\"列出今天的任务\"}",
    });

    expect(done.name).toBe("spawn_task");
    expect(protocol.functionNameFor("call_1")).toBe("spawn_task");
  });

  it("fills the name from response.output_item.done", () => {
    const protocol = createSophonProtocol();
    protocol.normalizeIncoming({
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "call_2", name: "get_task_status" },
    });

    expect(
      protocol.normalizeIncoming({
        type: "response.function_call_arguments.done",
        call_id: "call_2",
        arguments: "{}",
      }).name,
    ).toBe("get_task_status");
  });

  it("reads the call id from the nested item when the event omits it", () => {
    const protocol = createSophonProtocol();
    protocol.rememberFunctionName({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_3", name: "cancel_task" },
    });

    expect(
      protocol.normalizeIncoming({
        type: "response.function_call_arguments.done",
        item: { call_id: "call_3" },
        arguments: "{}",
      }).name,
    ).toBe("cancel_task");
  });

  it("keeps an explicit name and leaves unknown calls untouched", () => {
    const protocol = createSophonProtocol();
    protocol.rememberFunctionName({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_4", name: "spawn_task" },
    });

    expect(
      protocol.normalizeIncoming({
        type: "response.function_call_arguments.done",
        call_id: "call_4",
        name: "explicit_name",
      }).name,
    ).toBe("explicit_name");

    const unknown = { type: "response.function_call_arguments.done", call_id: "call_missing" };
    expect(protocol.normalizeIncoming(unknown)).toBe(unknown);
  });

  it("ignores non function_call items", () => {
    const protocol = createSophonProtocol();
    protocol.rememberFunctionName({
      type: "response.output_item.added",
      item: { type: "message", call_id: "call_5", name: "not_a_function" },
    });

    expect(protocol.functionNameFor("call_5")).toBeUndefined();
  });

  it("resets remembered names", () => {
    const protocol = createSophonProtocol();
    protocol.rememberFunctionName({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_6", name: "spawn_task" },
    });
    protocol.reset();

    expect(protocol.functionNameFor("call_6")).toBeUndefined();
  });
});

describe("response.create override stripping", () => {
  it("drops every generation override Sophon rejects", () => {
    expect(
      stripSophonResponseOverrides({
        instructions: "be brief",
        tools: [{ type: "function", name: "spawn_task" }],
        tool_choice: "auto",
        voice: "chelsie",
        temperature: 0.2,
        max_tokens: 64,
        conversation: "none",
      }),
    ).toBeNull();
  });

  it("keeps non-override fields", () => {
    expect(
      sophonResponseCreate({ modalities: ["audio"], instructions: "be brief", metadata: { id: "1" } }),
    ).toEqual({ type: "response.create", response: { modalities: ["audio"], metadata: { id: "1" } } });
  });

  it("omits an empty response body", () => {
    expect(sophonResponseCreate({ instructions: "only overrides" })).toEqual({ type: "response.create" });
  });
});

describe("response instructions item", () => {
  it("moves instructions into a conversation item", () => {
    expect(sophonResponseInstructionsItem({ instructions: "  说慢一点 " })).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "说慢一点" }],
    });
  });

  it("returns null without instructions", () => {
    expect(sophonResponseInstructionsItem(null)).toBeNull();
    expect(sophonResponseInstructionsItem({})).toBeNull();
    expect(sophonResponseInstructionsItem({ instructions: "   " })).toBeNull();
  });

  it("unwraps a nested response envelope", () => {
    expect(responseBodyFromEnvelope({ type: "response.create", response: { instructions: "hi" } }))
      .toEqual({ instructions: "hi" });
    expect(responseBodyFromEnvelope({ type: "response.create", modalities: ["text"], event_id: "e1" }))
      .toEqual({ modalities: ["text"] });
  });
});

describe("buildSophonTools", () => {
  it("offers every task tool when the session is bound to an issue", () => {
    const tools = buildSophonTools({ hasIssue: true });

    expect(tools.map((tool) => tool.name)).toEqual([
      VOICE_TASK_TOOL_NAMES.spawnTask,
      VOICE_TASK_TOOL_NAMES.getTaskStatus,
      VOICE_TASK_TOOL_NAMES.cancelTask,
      VOICE_TASK_TOOL_NAMES.respondPermission,
    ]);
    expect(tools.every((tool) => tool.type === "function")).toBe(true);

    const spawn = tools.find((tool) => tool.name === VOICE_TASK_TOOL_NAMES.spawnTask)!;
    expect(spawn.parameters).toMatchObject({
      type: "object",
      required: ["instruction"],
      properties: {
        instruction: { type: "string" },
        title: { type: "string" },
      },
    });

    // The description must rule out chit-chat: a live session called
    // spawn_task for "讲个笑话" when the old text said "让你帮忙做某件事".
    const spawnDescription = String(spawn.description);
    expect(spawnDescription).toContain("闲聊");
    expect(spawnDescription).toContain("讲笑话");
    expect(spawnDescription).toContain("绝对不要调用");

    const cancel = tools.find((tool) => tool.name === VOICE_TASK_TOOL_NAMES.cancelTask)!;
    expect(cancel.parameters).toMatchObject({ required: ["taskId"] });

    const permission = tools.find((tool) => tool.name === VOICE_TASK_TOOL_NAMES.respondPermission)!;
    expect(permission.parameters).toMatchObject({ required: ["taskId", "decision"] });
    expect(
      (permission.parameters as { properties: Record<string, { enum?: string[] }> })
        .properties.decision.enum,
    ).toEqual(["approve", "reject"]);
  });

  it("offers only the read-only status tool without an issue", () => {
    const tools = buildSophonTools({ hasIssue: false });

    expect(tools.map((tool) => tool.name)).toEqual([VOICE_TASK_TOOL_NAMES.getTaskStatus]);
  });

  it("recognizes the tool names the model may send", () => {
    expect(isVoiceTaskToolName("spawn_task")).toBe(true);
    expect(isVoiceTaskToolName("respond_permission")).toBe(true);
    expect(isVoiceTaskToolName("delete_everything")).toBe(false);
  });
});

describe("VOICE_REALTIME_TOOL_INSTRUCTIONS", () => {
  it("tells the model not to call tools for plain conversation", () => {
    expect(VOICE_REALTIME_TOOL_INSTRUCTIONS).toContain("不要调用任何工具");
  });
});

describe("session.update with tools", () => {
  it("publishes the tool schemas with tool_choice auto", () => {
    const tools = buildSophonTools({ hasIssue: true });
    const frame = buildSophonSessionUpdate({ instructions: "hi", tools, toolChoice: "auto" });
    const session = frame.session as Record<string, unknown>;

    // Measured: Sophon's bridge reads tools from extra_body (tool_mode
    // "realtime"), not the flat GA session.tools field.
    const extra = session.extra_body as Record<string, unknown>;
    expect(extra.tools).toEqual(tools);
    expect(extra.tool_mode).toBe("realtime");
    expect(extra.auto_response).toBe(true);
    expect(session.tools).toBeUndefined();
    expect(extra.tool_choice).toBe("auto");
    expect(extra.min_release_s).toBe(SOPHON_MIN_RELEASE_S);
    expect(extra.min_release_after_s).toBe(SOPHON_MIN_RELEASE_AFTER_S);
  });

  it("omits tools entirely when none are offered", () => {
    const session = buildSophonSessionUpdate({ tools: [] }).session as Record<string, unknown>;

    expect("tools" in session).toBe(false);
    expect("tool_choice" in session).toBe(false);
    expect("extra_body" in session).toBe(false);
  });
});

describe("function call plumbing", () => {
  it("pairs a tool result with its call id", () => {
    expect(sophonFunctionCallOutputItem("call_1", "{\"accepted\":true}")).toEqual({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: "call_1",
        output: "{\"accepted\":true}",
      },
    });
  });

  it("turns a resolved function call into a named tool invocation", () => {
    const protocol = createSophonProtocol();
    protocol.rememberFunctionName({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_9", name: "spawn_task" },
    });

    const done = protocol.normalizeIncoming({
      type: "response.function_call_arguments.done",
      call_id: "call_9",
      arguments: "{\"instruction\":\"列出今天的任务\",\"title\":\"今日任务\"}",
    });

    expect(done.name).toBe("spawn_task");
    expect(JSON.parse(String(done.arguments))).toEqual({
      instruction: "列出今天的任务",
      title: "今日任务",
    });
  });

  it("wraps an announcement as a user-role input item", () => {
    expect(sophonAnnouncementItem("任务「今日任务」已完成。结果：三条。")).toEqual({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "任务「今日任务」已完成。结果：三条。" }],
      },
    });
  });
});
