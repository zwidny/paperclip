import { describe, expect, it } from "vitest";
import {
  buildSophonSessionUpdate,
  createSophonProtocol,
  DEFAULT_VOICE_REALTIME_VOICE,
  responseBodyFromEnvelope,
  SOPHON_INPUT_SAMPLE_RATE,
  SOPHON_OUTPUT_SAMPLE_RATE,
  sophonResponseCreate,
  sophonResponseInstructionsItem,
  stripSophonResponseOverrides,
} from "./sophon-protocol.js";

describe("sophon protocol constants", () => {
  it("pins PCM16 at 24 kHz in both directions", () => {
    expect(SOPHON_INPUT_SAMPLE_RATE).toBe(16000);
    expect(SOPHON_OUTPUT_SAMPLE_RATE).toBe(24000);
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
        input_audio_format: "pcm16",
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
