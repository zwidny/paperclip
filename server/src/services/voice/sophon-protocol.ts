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
 *   3. input/output audio is PCM16 at 24 kHz.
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
}

/**
 * Builds the `session.update` frame the relay sends as soon as the upstream
 * Sophon socket opens. PCM16 @ 24 kHz and server VAD are fixed for Phase 1.
 */
export function buildSophonSessionUpdate(
  input: SophonSessionUpdateInput = {},
): RealtimeJsonObject {
  const session: RealtimeJsonObject = {
    modalities: input.modalities ?? ["text", "audio"],
    voice: input.voice?.trim() || DEFAULT_VOICE_REALTIME_VOICE,
    input_audio_format: "pcm16",
    output_audio_format: "pcm16",
    input_audio_transcription: { model: "whisper-1" },
    turn_detection: { type: "server_vad" },
  };

  const instructions = input.instructions?.trim();
  if (instructions) session.instructions = instructions;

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
