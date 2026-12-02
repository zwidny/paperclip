/**
 * Pure helpers for the Sophon Realtime dialect (OpenAI Realtime GA with three
 * known deviations). No IO lives here so the behavior can be unit tested
 * without a live Sophon server.
 *
 * The deviations, mirrored from qwen-audio-agent's `createSophonProtocol()`:
 *   1. function names arrive on `response.output_item.*`, not on
 *      `response.function_call_arguments.done`;
 *   2. `response.create` rejects generation overrides, so instructions travel
 *      as a conversation item and the response body is stripped;
 *   3. input audio is normalized 16 kHz f32le, output audio is PCM16 at 24 kHz.
 */

// Measured against the deployed Sophon session: `audio.input.sample_rate_hz` is
// 16000 (the session.created payload reports it explicitly). Sending 24k audio
// leaves the VAD silent because the bytes no longer align with the model's
// frames. The output format does not name a rate in the session payload, so the
// output rate stays at the 24k the provider catalog declares until a real reply
// is measured; see doc/plans/2026-12-01-realtime-voice-full-duplex.md.
export const SOPHON_INPUT_SAMPLE_RATE = 16000;
export const SOPHON_OUTPUT_SAMPLE_RATE = 24000;

/**
 * Minimum pause before speaking after the turn model says "finished".
 * Sophon defaults this to 0, so a 200 ms breath mid-sentence scores
 * P(finished)=0.95 and gets answered immediately. A short grace period lets the
 * user keep talking: the pending reply is voided if the pause never completes.
 * 0.2 s is a small guard only: the speaker gate already keeps non-owner audio
 * out, so the turn model no longer needs a long pause to avoid answering noise.
 */
export const SOPHON_MIN_RELEASE_S = 0.2;
/** The grace period only applies to segments at least this long
 *  (`speech_ms >= min_release_after_s * 1000` in duplex.py). It must stay very
 *  small: a short segment (a single word under the threshold) bypasses the wait
 *  and is answered immediately, so one utterance split into several short
 *  segments produces one reply per segment. Sophon's default is 1.0 s, which
 *  makes that bypass the common case; 0.2 s keeps almost every real segment
 *  inside the grace window. */
export const SOPHON_MIN_RELEASE_AFTER_S = 0.2;

/**
 * Environment defaults shared by the server config loader and the voice relay.
 * Kept in this dependency-free module so config.ts does not need to import the
 * websocket runtime.
 */
export const DEFAULT_SOPHON_REALTIME_URL = "ws://192.168.1.118:8005/v1/realtime";
export const DEFAULT_SOPHON_REALTIME_MODEL = "/data/models/Sophon-Realtime-32B-Flash-bf16";
export const DEFAULT_VOICE_REALTIME_VOICE = "chelsie";
export const DEFAULT_VOICE_REALTIME_INSTRUCTIONS =
  "你是 Paperclip 的实时语音助手。用简洁、自然的中文口语回答，一次只说一两句话，避免长篇大论和 Markdown。听清用户的话再回答，不确定时直接问清楚。";

export type RealtimeJsonObject = Record<string, unknown>;

/**
 * Tool names the voice model may call. Shared with the relay and the task
 * bridge so a typo cannot silently disable a tool: the session sends an
 * `{ error }` back whenever the model names something else.
 */
export const VOICE_TASK_TOOL_NAMES = {
  spawnTask: "spawn_task",
  getTaskStatus: "get_task_status",
  cancelTask: "cancel_task",
  respondPermission: "respond_permission",
} as const;

export type VoiceTaskToolName =
  (typeof VOICE_TASK_TOOL_NAMES)[keyof typeof VOICE_TASK_TOOL_NAMES];

const VOICE_TASK_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  Object.values(VOICE_TASK_TOOL_NAMES),
);

export function isVoiceTaskToolName(name: string): name is VoiceTaskToolName {
  return VOICE_TASK_TOOL_NAME_SET.has(name);
}

/**
 * Appended to the session instructions whenever tools are offered. The model
 * speaks the result; it must not read identifiers or mention the machinery.
 */
export const VOICE_REALTIME_TOOL_INSTRUCTIONS =
  "只有在用户明确要你办事、派任务或查询任务时才调用工具；用户只是聊天、让你讲笑话/讲故事/回答问题，就直接用语音回答，不要调用任何工具。"
  + "你可以调用工具替用户干活：需要干活时调用 spawn_task，查询进度用 get_task_status，用户要停下用 cancel_task，需要用户批准时用 respond_permission。"
  + "任务开始后不要反复查询，等结果出现再告诉用户。"
  + "对用户说话时不要念出任务 id、编号或工具名，也不要提到后台、工具或系统提示；用一两句自然的口语转述结果。";

/** OpenAI Realtime function schema for `spawn_task`. */
function spawnTaskTool(): RealtimeJsonObject {
  return {
    type: "function",
    name: VOICE_TASK_TOOL_NAMES.spawnTask,
    description:
      "仅当用户明确要求在当前对话里派一个任务、让 agent 去做某件事、或查询/操作这个对话里的任务时调用。闲聊、讲笑话、讲故事、回答常识、解释概念时绝对不要调用。",
    parameters: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description: "用自然语言写清楚要做的事，会原样作为用户消息发出。",
        },
        title: {
          type: "string",
          description: "可选的任务标题，用于之后播报结果。",
        },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
  };
}

function getTaskStatusTool(): RealtimeJsonObject {
  return {
    type: "function",
    name: VOICE_TASK_TOOL_NAMES.getTaskStatus,
    description: "查询一个任务当前的状态和结果摘要。",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "spawn_task 返回的任务 id。" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  };
}

function cancelTaskTool(): RealtimeJsonObject {
  return {
    type: "function",
    name: VOICE_TASK_TOOL_NAMES.cancelTask,
    description: "取消一个还在运行的任务。",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "要取消的任务 id。" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  };
}

function respondPermissionTool(): RealtimeJsonObject {
  return {
    type: "function",
    name: VOICE_TASK_TOOL_NAMES.respondPermission,
    description: "替用户批准或拒绝一个任务发出的审批请求。",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "等待审批的任务 id。" },
        decision: {
          type: "string",
          enum: ["approve", "reject"],
          description: "approve 表示同意，reject 表示拒绝。",
        },
      },
      required: ["taskId", "decision"],
      additionalProperties: false,
    },
  };
}

/**
 * Tools offered in `session.update`. Without a bound issue the model cannot
 * create or cancel work, so only the read-only status tool is offered.
 */
export function buildSophonTools(input: { hasIssue: boolean }): RealtimeJsonObject[] {
  if (!input.hasIssue) return [getTaskStatusTool()];
  return [
    spawnTaskTool(),
    getTaskStatusTool(),
    cancelTaskTool(),
    respondPermissionTool(),
  ];
}

/** `conversation.item.create` carrying a tool result back to the model. */
export function sophonFunctionCallOutputItem(
  callId: string,
  output: string,
): RealtimeJsonObject {
  return {
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: callId, output },
  };
}

/**
 * `conversation.item.create` used to tell the model about a finished task. The
 * model words the announcement itself; the item only carries the facts.
 */
export function sophonAnnouncementItem(text: string): RealtimeJsonObject {
  return {
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  };
}

/** Fields Sophon rejects on `response.create` and the session root. */
const SOPHON_RESPONSE_OVERRIDE_FIELDS = [
  "instructions",
  "tools",
  "tool_choice",
  "voice",
  "temperature",
  "max_tokens",
  "conversation",
] as const;

/** Fields the voice relay itself adds on the outer envelope. */
const RESPONSE_ENVELOPE_FIELDS = ["type", "event_id"] as const;

function asObject(value: unknown): RealtimeJsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RealtimeJsonObject)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export interface SophonSessionUpdateInput {
  instructions?: string | null;
  voice?: string | null;
  modalities?: string[];
  /** Function schemas offered to the model. Omitted when empty. */
  tools?: RealtimeJsonObject[] | null;
  /** `"auto"` when tools are offered. Omitted when empty. */
  toolChoice?: string | null;
  /** Spoken language hint for Sophon's tool bridge; defaults to zh. */
  language?: string | null;
}

/**
 * Builds the `session.update` frame the relay sends as soon as the upstream
 * Sophon socket opens. Input is normalized 16 kHz f32le (the duplex engine
 * rejects anything else), output is PCM16 @ 24 kHz, and server VAD is fixed.
 */
export function buildSophonSessionUpdate(
  input: SophonSessionUpdateInput = {},
): RealtimeJsonObject {
  const session: RealtimeJsonObject = {
    modalities: input.modalities ?? ["text", "audio"],
    voice: input.voice?.trim() || DEFAULT_VOICE_REALTIME_VOICE,
    input_audio_format: "pcm_f32le",
    output_audio_format: "pcm16",
    input_audio_transcription: { model: "whisper-1" },
    turn_detection: { type: "server_vad" },
  };

  const instructions = input.instructions?.trim();
  if (instructions) session.instructions = instructions;

  // Sophon's tool bridge reads `extra_body`, not the flat GA `session.tools`:
  // measured against the deployed model, flat tools are echoed nowhere and the
  // model answers without calling anything, while this shape produces a real
  // `function_call` (name + arguments). `auto_response` keeps the reply
  // automatic after a committed utterance. An empty list is omitted so the
  // model does not think tools exist.
  //
  // `min_release_s` / `min_release_after_s` mirror duplex.py's `MIN_RELEASE` /
  // `MIN_RELEASE_AFTER` (env defaults 0 and 1.0). Sophon's 0 grace period lets a
  // 200 ms breath mid-sentence score P(finished)=0.95 and be answered, turning
  // one utterance into two replies; forcing a non-zero pause makes the pending
  // reply wait and be voided if the user keeps talking.
  if (input.tools && input.tools.length > 0) {
    session.extra_body = {
      auto_response: true,
      language: input.language?.trim() || "zh",
      voice: session.voice,
      tool_mode: "realtime",
      tools: input.tools,
      tool_choice: input.toolChoice?.trim() || "auto",
      min_release_s: SOPHON_MIN_RELEASE_S,
      min_release_after_s: SOPHON_MIN_RELEASE_AFTER_S,
    };
  }

  return { type: "session.update", session };
}

/**
 * Drops every generation override Sophon refuses. Returns null when nothing
 * meaningful is left, so callers can send a bare `response.create`.
 */
export function stripSophonResponseOverrides(
  response: RealtimeJsonObject | null | undefined,
): RealtimeJsonObject | null {
  if (!response) return null;

  const rest: RealtimeJsonObject = {};
  for (const [key, value] of Object.entries(response)) {
    if ((SOPHON_RESPONSE_OVERRIDE_FIELDS as readonly string[]).includes(key)) continue;
    rest[key] = value;
  }
  return Object.keys(rest).length > 0 ? rest : null;
}

/** `response.create` shaped for Sophon: no overrides, body omitted when empty. */
export function sophonResponseCreate(
  response?: RealtimeJsonObject | null,
): RealtimeJsonObject {
  const body = stripSophonResponseOverrides(response);
  return body ? { type: "response.create", response: body } : { type: "response.create" };
}

/**
 * Turns per-response instructions into a conversation item, the only channel
 * Sophon accepts guidance on.
 */
export function sophonResponseInstructionsItem(
  response?: RealtimeJsonObject | null,
): RealtimeJsonObject | null {
  if (!response) return null;
  const text = response.instructions == null ? "" : String(response.instructions).trim();
  if (!text) return null;

  return {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
  };
}

/** Strips the relay envelope so a bare `response.create` can be re-shaped. */
export function responseBodyFromEnvelope(
  frame: RealtimeJsonObject,
): RealtimeJsonObject {
  const nested = asObject(frame.response);
  if (nested) return nested;

  const rest: RealtimeJsonObject = {};
  for (const [key, value] of Object.entries(frame)) {
    if ((RESPONSE_ENVELOPE_FIELDS as readonly string[]).includes(key)) continue;
    rest[key] = value;
  }
  return rest;
}

export interface SophonProtocol {
  /** Records `call_id -> function name` from `response.output_item.*` events. */
  rememberFunctionName(event: RealtimeJsonObject): void;
  /** Applies the call-id mapping to incoming upstream events. */
  normalizeIncoming(event: RealtimeJsonObject): RealtimeJsonObject;
  /** Builds a Sophon-safe `response.create`. */
  createResponse(response?: RealtimeJsonObject | null): RealtimeJsonObject;
  /** Builds the conversation item for per-response instructions. */
  instructionsItem(response?: RealtimeJsonObject | null): RealtimeJsonObject | null;
  /** Looks up a remembered function name (exported for Phase 2 tool dispatch). */
  functionNameFor(callId: string | null | undefined): string | undefined;
  reset(): void;
}

export function createSophonProtocol(): SophonProtocol {
  const functionNames = new Map<string, string>();

  const rememberFunctionName = (event: RealtimeJsonObject) => {
    if (event.type !== "response.output_item.added" && event.type !== "response.output_item.done") {
      return;
    }
    const item = asObject(event.item);
    if (!item || item.type !== "function_call") return;

    const callId = nonEmptyString(item.call_id);
    const name = nonEmptyString(item.name);
    if (callId && name) functionNames.set(callId, name);
  };

  return {
    rememberFunctionName,

    normalizeIncoming(event: RealtimeJsonObject): RealtimeJsonObject {
      rememberFunctionName(event);
      if (event.type !== "response.function_call_arguments.done") return event;

      const item = asObject(event.item);
      const callId = nonEmptyString(event.call_id) ?? nonEmptyString(item?.call_id) ?? null;
      const explicitName = nonEmptyString(event.name) ?? nonEmptyString(item?.name) ?? null;
      if (explicitName) return event;

      const remembered = callId ? functionNames.get(callId) : undefined;
      return remembered ? { ...event, name: remembered } : event;
    },

    createResponse(response?: RealtimeJsonObject | null): RealtimeJsonObject {
      return sophonResponseCreate(response);
    },

    instructionsItem(response?: RealtimeJsonObject | null): RealtimeJsonObject | null {
      return sophonResponseInstructionsItem(response);
    },

    functionNameFor(callId: string | null | undefined): string | undefined {
      return callId ? functionNames.get(callId) : undefined;
    },

    reset(): void {
      functionNames.clear();
    },
  };
}
