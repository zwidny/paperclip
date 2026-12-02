/**
 * Server-side orchestration for one browser <-> Sophon Realtime voice session.
 *
 * Phase 1 relays frames verbatim in both directions and applies the Sophon
 * protocol deviations (see `sophon-protocol.ts`).
 *
 * Phase 2 adds the function-calling loop and result announcements:
 *   - a `response.function_call_arguments.done` executes the matching Paperclip
 *     tool through `voice-task-bridge.ts` and returns a `function_call_output`;
 *   - a task that reaches a terminal state is announced once, but only inside a
 *     safe window (no active response, no user turn); otherwise it is queued.
 *
 * No audio is persisted.
 */

import { createRequire } from "node:module";
import { logger as serverLogger } from "../../middleware/logger.js";
import { EchoSuppressor, type EchoSuppressorMode } from "./echo-suppressor.js";
import { SpeakerGate } from "./speaker-gate.js";
import { VadStream } from "./vad-stream.js";
import {
  buildSophonSessionUpdate,
  buildSophonTools,
  createSophonProtocol,
  DEFAULT_SOPHON_REALTIME_MODEL,
  DEFAULT_SOPHON_REALTIME_URL,
  DEFAULT_VOICE_REALTIME_INSTRUCTIONS,
  DEFAULT_VOICE_REALTIME_VOICE,
  isVoiceTaskToolName,
  responseBodyFromEnvelope,
  sophonAnnouncementItem,
  sophonFunctionCallOutputItem,
  VOICE_REALTIME_TOOL_INSTRUCTIONS,
  type RealtimeJsonObject,
} from "./sophon-protocol.js";
import {
  executeVoiceTool,
  isTerminalVoiceTaskState,
  isVoiceToolError,
  type VoiceTaskBridge,
  type VoiceTaskStatusResult,
  type VoiceToolResult,
} from "./voice-task-bridge.js";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws") as {
  WebSocket: {
    new (url: string, options?: { headers?: Record<string, string> }): VoiceRealtimeUpstreamSocket;
    OPEN: number;
  };
};

const WS_OPEN = WebSocket.OPEN;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_PENDING_CLIENT_FRAMES = 4096;
/** Terminal-state polling cadence for spawned tasks. */
const DEFAULT_TASK_POLL_MS = 1_500;
/** One retry, then give up, when the upstream rejects an announcement. */
const DEFAULT_ANNOUNCEMENT_RETRY_MS = 200;
/** A tool that hangs must not block the conversation or the announcement gate. */
const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
/** Stop polling a task after this long; the turn is over anyway. */
const MAX_TASK_POLL_MS = 30 * 60 * 1000;
/** Retry cadence while the duplex window is closed; the follow-up is dropped if
 *  it never opens, because speaking over the user is worse than staying silent. */
const FOLLOW_UP_RETRY_MS = 200;
/** Upper bound on waiting for the window; after this the follow-up is dropped. */
const FOLLOW_UP_MAX_WAIT_MS = 5_000;
/** Observation period measured from the upstream's own acknowledgement.
 *  The upstream commits our `function_call_output` as a conversation item and
 *  then arms its own reply; field logs show `follow-up armed` ~2.6 s after we
 *  sent the item, so timing from our send is not a stable clock. Once the item
 *  is acknowledged, 600 ms is enough for `extra_body.auto_response` to start. */
const FOLLOW_UP_OBSERVE_MS = 600;
/** If the upstream never acknowledges the item, fall back to a longer wait
 *  measured from when we sent it (field measurement: armed ~2.6 s later). */
const FOLLOW_UP_ACK_TIMEOUT_MS = 3_000;
const FOLLOW_UP_FALLBACK_OBSERVE_MS = 2_600;
/** A follow-up that produced no audio at all was answered with an empty reply:
 *  wait this long after the dispatch, then nudge once more. */
const FOLLOW_UP_EMPTY_TIMEOUT_MS = 2_000;
/** One retry after an empty follow-up; a second empty reply is not retried. */
const FOLLOW_UP_MAX_ATTEMPTS = 2;
/** The upstream has accepted a speak request but has not reported a response
 *  yet. A second `response.create` in this window is rejected as a race. */
const SPEECH_DISPATCH_TIMEOUT_MS = 2_000;
const MAX_ANNOUNCEMENT_SUMMARY = 200;
const MAX_ANNOUNCED_TASKS = 200;
const MAX_EXECUTED_CALLS = 500;
/** `loadTask` raises this when the run id no longer resolves to a run. */
const TASK_NOT_FOUND_ERROR = "找不到这个任务";

/** Default correlation threshold for the echo suppressor. */
const DEFAULT_ECHO_THRESHOLD = 0.6;
/** Sophon's assistant audio rate; only used when an event omits the field. */
const DEFAULT_PLAYBACK_SAMPLE_RATE = 24_000;
const DEFAULT_UPLINK_SAMPLE_RATE = 16_000;
/**
 * 1 s @ 16 kHz = 50 x 20 ms frames. Measured against the speaker service, a
 * 300 ms window scores ~0.09 for the same person (every window rejected),
 * while 1 s scores ~0.53 (above the 0.4 threshold). One second is the
 * smallest window that identifies the same speaker and still keeps the
 * added latency acceptable.
 */
const SPEAKER_WINDOW_SAMPLES = 16_000;
/**
 * Consecutive rejected windows before the gate silences the uplink. A single
 * low-score window in the middle of the owner's speech must not cut it: field
 * scores for one person swing between 0.79 and 0.10 window to window, so one
 * verdict is not enough evidence of another speaker.
 */
const SPEAKER_REJECT_STREAK = 3;
const DEFAULT_SPEAKER_TIMEOUT_MS = 800;

/** `PAPERCLIP_VOICE_SPEAKER_URL` empty (the default) disables the speaker gate. */
function readSpeakerUrl(): string {
  return process.env.PAPERCLIP_VOICE_SPEAKER_URL?.trim() ?? "";
}

/**
 * `PAPERCLIP_VOICE_VAD_STREAM_URL` empty (the default) disables frame-by-frame
 * VAD, leaving the speaker gate in charge of the uplink.
 */
function readVadStreamUrl(): string {
  return process.env.PAPERCLIP_VOICE_VAD_STREAM_URL?.trim() ?? "";
}

/** `PAPERCLIP_VOICE_SPEAKER_TIMEOUT_MS` must be a positive finite timeout. */
function readSpeakerTimeoutMs(): number {
  const raw = process.env.PAPERCLIP_VOICE_SPEAKER_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_SPEAKER_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_SPEAKER_TIMEOUT_MS;
  return value;
}

/**
 * `PAPERCLIP_VOICE_ECHO_SUPPRESS` selects the echo policy. The default is `on`:
 * measured speaker leakage on the uplink correlates strongly with the playback
 * waveform, and the noise gate alone lets the louder leakage through, so the
 * upstream duplex engine reads it as a barge-in and re-speaks the reply.
 * `observe` only logs a verdict and never alters the audio; use it to tune the
 * correlation threshold. `off` disables the check entirely.
 */
/** `PAPERCLIP_VOICE_TOOLS=0` stops the session from advertising task tools. */
function voiceToolsEnabled(): boolean {
  const raw = (process.env.PAPERCLIP_VOICE_TOOLS ?? "").trim().toLowerCase();
  return !(raw === "0" || raw === "off" || raw === "false");
}

function readEchoSuppressMode(): EchoSuppressorMode {
  const raw = process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS?.trim().toLowerCase();
  return raw === "off" || raw === "observe" || raw === "on" ? raw : "on";
}

/** Laptop microphones often peak below the noise gate; scale the uplink before
 *  the gate so ordinary speech clears it while the floor stays below. */
const DEFAULT_INPUT_GAIN = 3.0;

/**
 * `PAPERCLIP_VOICE_INPUT_GAIN` must be a positive finite multiplier; anything
 * else falls back to {@link DEFAULT_INPUT_GAIN}. `1` leaves the uplink untouched.
 */
function readInputGain(): number {
  const raw = process.env.PAPERCLIP_VOICE_INPUT_GAIN?.trim();
  if (!raw) return DEFAULT_INPUT_GAIN;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_INPUT_GAIN;
  return value;
}

/**
 * Default uplink noise gate, in RMS of the normalized f32 signal (~ -44 dBFS),
 * measured after {@link DEFAULT_INPUT_GAIN}. Calibrated as one pair with that
 * gain: at 1.8x an ordinary close-talk frame clears 0.006 comfortably, while
 * room noise and hiss stay below it. Sits well below the RMS of loud speech
 * (usually >= 0.05 before gain).
 */
const DEFAULT_NOISE_GATE_RMS = 0.006;

/**
 * During/just after playback only a close-talk barge-in should pass; speaker
 * leakage and room noise sit below this, and passing them makes Sophon think
 * the user barged in and re-speak the reply. Calibrated with
 * {@link DEFAULT_INPUT_GAIN}: 0.02 zeroed 74% of a real user's frames in
 * practice, and 0.010 still rejects the leakage floor once the 1.8x gain is
 * applied while letting ordinary talking through.
 */
const DEFAULT_NOISE_GATE_PLAYBACK_RMS = 0.010;

/**
 * How long after the last playback frame the elevated gate still applies.
 * Only needs to cover the speaker tail and the browser's playback buffer; a
 * longer window keeps gating the user's speech right after the reply ends.
 */
const PLAYBACK_GATE_WINDOW_MS = 500;

/**
 * Sophon treats 100 ms of voiced audio as a barge-in; mouse/step transients fit
 * inside that. Hold 200 ms before letting playback-window audio reach the
 * upstream so short bursts never become a turn.
 *
 * This is not delayed sending: every held frame is replaced with silence of the
 * same length, so a transient never reaches the upstream at all. Once 200 ms of
 * contiguous audio is confirmed, the merged frame carries all of it in one
 * append, so the upstream still hears the full beginning of the utterance.
 */
const PLAYBACK_BURST_CONFIRM_FRAMES = 20; // 20 x 20 ms = 400 ms
/** After a confirmed burst, this many quiet frames end it. */
const PLAYBACK_BURST_RELEASE_FRAMES = 10;

/**
 * `PAPERCLIP_VOICE_NOISE_GATE` toggles the uplink noise gate. Default is on;
 * only an explicit `0` / `off` / `false` disables it.
 */
function readNoiseGateEnabled(): boolean {
  const raw = process.env.PAPERCLIP_VOICE_NOISE_GATE?.trim().toLowerCase();
  if (!raw) return true;
  return !(raw === "0" || raw === "off" || raw === "false");
}

/**
 * `PAPERCLIP_VOICE_NOISE_GATE_RMS` must be a positive finite RMS level.
 * Anything else falls back to {@link DEFAULT_NOISE_GATE_RMS}.
 */
function readNoiseGateRms(): number {
  const raw = process.env.PAPERCLIP_VOICE_NOISE_GATE_RMS?.trim();
  if (!raw) return DEFAULT_NOISE_GATE_RMS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_NOISE_GATE_RMS;
  return value;
}

/**
 * `PAPERCLIP_VOICE_NOISE_GATE_PLAYBACK_RMS` must be a positive finite RMS level.
 * Anything else falls back to {@link DEFAULT_NOISE_GATE_PLAYBACK_RMS}.
 */
function readNoiseGatePlaybackRms(): number {
  const raw = process.env.PAPERCLIP_VOICE_NOISE_GATE_PLAYBACK_RMS?.trim();
  if (!raw) return DEFAULT_NOISE_GATE_PLAYBACK_RMS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_NOISE_GATE_PLAYBACK_RMS;
  return value;
}

/** `PAPERCLIP_VOICE_ECHO_THRESHOLD` must be a correlation in [0, 1]. */
function readEchoThreshold(): number {
  const raw = process.env.PAPERCLIP_VOICE_ECHO_THRESHOLD?.trim();
  if (!raw) return DEFAULT_ECHO_THRESHOLD;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) return DEFAULT_ECHO_THRESHOLD;
  return value;
}

/** Error codes / texts Sophon uses when a `response.create` cannot start. */
const INJECTION_REJECTION_MARKERS = [
  "response_create_without_input",
  "response_create_while_active",
  "slot",
  "busy",
  "already active",
  "already in progress",
];

export interface VoiceRealtimeLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  debug?(obj: unknown, msg?: string): void;
}

/** Minimal surface of the server-side `ws` socket handed to the relay. */
export interface VoiceRealtimeClientSocket {
  readyState: number;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown, isBinary?: boolean) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}

/** Minimal surface of the upstream Sophon socket (also the test seam). */
export interface VoiceRealtimeUpstreamSocket {
  readyState: number;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: unknown, isBinary?: boolean) => void): void;
  on(event: "close", listener: (code?: number, reason?: unknown) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}

export interface VoiceRealtimeSessionState {
  activeResponseId: string | null;
  turnState: string | null;
  epoch: string | number | null;
}

export interface VoiceRealtimeSessionOptions {
  /** Company the authorized socket belongs to; recorded for logs. */
  companyId: string;
  client: VoiceRealtimeClientSocket;
  /** Conversation issue bound to this session; null disables write tools. */
  issueId?: string | null;
  /** Tool executor. Without one no tools are advertised at all. */
  taskBridge?: VoiceTaskBridge | null;
  sophonUrl?: string;
  model?: string;
  voice?: string;
  instructions?: string;
  /** Credential the relay presents upstream. Sophon accepts any local-only value. */
  apiKey?: string;
  connectTimeoutMs?: number;
  /** Terminal-state polling cadence for spawned tasks. */
  taskPollMs?: number;
  /** Delay before the single announcement retry. */
  announcementRetryMs?: number;
  /** A hung tool returns `{ error }` after this long. */
  toolTimeoutMs?: number;
  logger?: VoiceRealtimeLogger;
  /** Test seam: replaces the real `ws` client. */
  createUpstream?: (url: string, headers: Record<string, string>) => VoiceRealtimeUpstreamSocket;
  /** Test seam: replaces the stream built from `PAPERCLIP_VOICE_VAD_STREAM_URL`. */
  vadStream?: VadStream;
}

function asObject(value: unknown): RealtimeJsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RealtimeJsonObject)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function decodeFrame(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return null;
}

function parseJsonObject(text: string): RealtimeJsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return asObject(parsed);
  } catch {
    return null;
  }
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/** The facts handed to the model; the model words the spoken announcement. */
export function buildVoiceAnnouncementText(status: {
  state: string;
  title?: string | null;
  summary?: string | null;
}): string {
  const label = status.title?.trim() || "刚才的任务";
  const summary = status.summary?.trim();
  switch (status.state) {
    case "needs_approval":
      return `任务「${label}」需要你确认才能继续。`
        + (summary ? `说明：${truncate(summary, MAX_ANNOUNCEMENT_SUMMARY)}` : "");
    case "failed":
    case "timed_out":
    case "interrupted":
      return `任务「${label}」没有成功。`
        + (summary ? `原因：${truncate(summary, MAX_ANNOUNCEMENT_SUMMARY)}` : "");
    case "cancelled":
      return `任务「${label}」已取消。`;
    default:
      return `任务「${label}」已完成。`
        + (summary ? `结果：${truncate(summary, MAX_ANNOUNCEMENT_SUMMARY)}` : "没有更多细节。");
  }
}

function readEventErrorText(event: RealtimeJsonObject): string {
  const error = asObject(event.error);
  return [
    nonEmptyString(error?.type),
    nonEmptyString(error?.code),
    nonEmptyString(event.code),
    nonEmptyString(error?.message),
  ].filter((value): value is string => Boolean(value)).join(" ").toLowerCase();
}

function isInjectionRejection(text: string): boolean {
  if (!text) return false;
  return INJECTION_REJECTION_MARKERS.some((marker) => text.includes(marker));
}

/** `Response is not active: resp-...` — the cancel-after-done race. */
/** Upstream races that mean "you asked too early", not a broken session. */
const UPSTREAM_RACE_MARKERS = [
  "response is not active",
  "cannot reserve options while another response is active",
];

function isUpstreamRaceError(event: RealtimeJsonObject): boolean {
  if (event.type !== "error") return false;
  const text = readEventErrorText(event);
  return UPSTREAM_RACE_MARKERS.some((marker) => text.includes(marker));
}

export function buildSophonUpstreamUrl(rawUrl: string, model: string): string {
  const url = new URL(rawUrl);
  if (model && !url.searchParams.has("model")) {
    url.searchParams.set("model", model);
  }
  return url.toString();
}

/**
 * Owns one upstream Sophon connection and the browser socket it relays to.
 * `start()` is idempotent; `dispose()` is safe to call from any termination
 * path.
 */
export class VoiceRealtimeSession {
  private readonly client: VoiceRealtimeClientSocket;
  private readonly companyId: string;
  private readonly issueId: string | null;
  private readonly taskBridge: VoiceTaskBridge | null;
  private readonly tools: RealtimeJsonObject[];
  private readonly sophonUrl: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly instructions: string;
  private readonly apiKey: string;
  private readonly connectTimeoutMs: number;
  private readonly taskPollMs: number;
  private readonly announcementRetryMs: number;
  private readonly toolTimeoutMs: number;
  private readonly logger: VoiceRealtimeLogger;
  private readonly echoSuppressor: EchoSuppressor;
  private readonly speakerGate: SpeakerGate;
  private readonly vadStream: VadStream;
  private readonly createUpstream: (url: string, headers: Record<string, string>) => VoiceRealtimeUpstreamSocket;

  /** Decoded 16 kHz PCM16 frames waiting for a 1 s verification window. */
  private uplinkWindowFrames: Int16Array[] = [];
  private uplinkWindowSamples = 0;
  /** Consecutive windows the speaker gate rejected; resets on any pass. */
  private speakerGateDebugAppends = 0;
  /** Serializes window verification so frames leave in order. */
  private uplinkChain: Promise<void> = Promise.resolve();

  private readonly protocol = createSophonProtocol();
  private readonly pendingClientFrames: string[] = [];
  /** call ids already dispatched, so a duplicated event cannot run a tool twice. */
  private readonly executedCalls = new Set<string>();
  private readonly taskPollers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly pollInFlight = new Set<string>();
  /** LRU of announced task ids; insertion order is the eviction order. */
  private readonly announcedTaskIds = new Map<string, true>();
  private readonly announcementQueue: Array<{ taskId: string; text: string }> = [];
  private pendingAnnouncement: { taskId: string; text: string; retried: boolean } | null = null;
  private announcementRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** One pending follow-up per turn: several tool results in one turn must produce
   *  a single `response.create` (OpenAI's documented merge behaviour). */
  private pendingFollowUp = false;
  private followUpStartedAt: number | null = null;
  private followUpRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** call_id whose function_call_output has been sent but not yet acknowledged
   *  by the upstream as a conversation item. */
  private pendingToolOutputCallId: string | null = null;
  private toolOutputAckTimer: ReturnType<typeof setTimeout> | null = null;
  /** Attempts already made for the current turn's follow-up (max 2). */
  private followUpAttempts = 0;
  /** Response id we believe is our own follow-up; its audio proves it spoke. */
  private followUpAwaitingAudioId: string | null = null;
  private followUpAudioSeen = false;
  private followUpEmptyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set right after a `response.create`; cleared once the upstream reports. */
  private awaitingResponseSince: number | null = null;
  private inFlightCalls = 0;
  private userTurnActive = false;
  private upstream: VoiceRealtimeUpstreamSocket | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private upstreamOpen = false;
  private finalized = false;
  private started = false;
  /** Start of the current upstream VAD segment, or null when not speaking. */
  private segmentStartedAt: number | null = null;
  /** Uplink append frames counted during the current segment. */
  private segmentFrames = 0;
  /** Duration of the last completed segment; set on speech_stopped. */
  private lastSegmentMs: number | null = null;
  /** Uplink frames the noise gate zeroed in the current segment. */
  private gateFrames = 0;
  /** Uplink frames the noise gate inspected in the current segment. */
  private gateTotalFrames = 0;
  /** Uplink frames zeroed while inside the playback window, counted for the
   *  current segment. Reset on `speech_started` alongside `gateFrames`, because
   *  a playback window can span segments and a cross-segment total was not
   *  readable. */
  private gatePlaybackFrames = 0;
  /** Playback-window frames withheld while waiting for a sustained burst. */
  private burstDroppedFrames = 0;
  /** Frames held back until {@link PLAYBACK_BURST_CONFIRM_FRAMES} is reached. */
  private burstFrames: Int16Array[] = [];
  /** True once a burst has been confirmed and audio is passing straight through. */
  private burstConfirmed = false;
  /** Quiet frames counted since confirmation; releases at the release limit. */
  private burstQuietFrames = 0;
  /** Playback-window edge detector: a state change resets the burst machine. */
  private wasInPlaybackWindow = false;
  private readonly noiseGateEnabled: boolean;
  private readonly noiseGateRms: number;
  private readonly noiseGatePlaybackRms: number;
  /** Uplink gain applied to PCM16 before the rms/gate calculation. */
  private readonly inputGain: number;
  /** Last time assistant playback audio reached the browser; drives the
   *  playback-window gate. `activeResponseId` is unreliable here because the
   *  upstream can run several responses concurrently. */
  private lastPlaybackAt = 0;
  private lastSpeechStoppedAt: number | null = null;
  private lastResponseDoneAt: number | null = null;
  /** Response id whose late audio must not reach the browser after a barge-in. */
  private cancelledResponseId: string | null = null;
  /** Last turn that produced a completed reply, used to drop upstream duplicates. */
  private lastCompletedTurnKey: string | null = null;
  private lastCompletedTurnAt = 0;
  /** Set whenever this relay sends response.create (follow-up or announcement). */
  private lastDispatchAt = 0;
  /** Responses detected as duplicates of the turn above. */
  private duplicateResponseIds = new Set<string>();
  private state: VoiceRealtimeSessionState = {
    activeResponseId: null,
    turnState: null,
    epoch: null,
  };

  constructor(options: VoiceRealtimeSessionOptions) {
    this.client = options.client;
    this.companyId = options.companyId;
    this.issueId = options.issueId?.trim() || null;
    this.taskBridge = options.taskBridge ?? null;
    // Escape hatch while the upstream tool follow-up loop is being sorted out:
    // with no tools advertised the model cannot call one, so it cannot enter the
    // follow-up cycle that re-arms on every interruption.
    this.tools = this.taskBridge && voiceToolsEnabled()
      ? buildSophonTools({ hasIssue: Boolean(this.issueId) })
      : [];
    this.sophonUrl = options.sophonUrl?.trim() || DEFAULT_SOPHON_REALTIME_URL;
    this.model = options.model?.trim() || DEFAULT_SOPHON_REALTIME_MODEL;
    this.voice = options.voice?.trim() || DEFAULT_VOICE_REALTIME_VOICE;
    const baseInstructions = options.instructions?.trim() || DEFAULT_VOICE_REALTIME_INSTRUCTIONS;
    this.instructions = this.tools.length > 0
      ? `${baseInstructions}\n${VOICE_REALTIME_TOOL_INSTRUCTIONS}`
      : baseInstructions;
    this.apiKey = options.apiKey?.trim() || "local-only";
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.taskPollMs = options.taskPollMs ?? DEFAULT_TASK_POLL_MS;
    this.announcementRetryMs = options.announcementRetryMs ?? DEFAULT_ANNOUNCEMENT_RETRY_MS;
    this.toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.logger = options.logger ?? serverLogger;
    this.noiseGateEnabled = readNoiseGateEnabled();
    this.noiseGateRms = readNoiseGateRms();
    this.noiseGatePlaybackRms = readNoiseGatePlaybackRms();
    this.inputGain = readInputGain();
    this.echoSuppressor = new EchoSuppressor({
      mode: readEchoSuppressMode(),
      threshold: readEchoThreshold(),
      logger: this.logger,
    });
    this.speakerGate = new SpeakerGate({
      url: readSpeakerUrl(),
      timeoutMs: readSpeakerTimeoutMs(),
      logger: this.logger,
    });
    this.vadStream = options.vadStream ?? new VadStream({
      url: readVadStreamUrl(),
      logger: this.logger,
    });
    this.createUpstream = options.createUpstream ?? ((url, headers) => new WebSocket(url, { headers }));
  }

  getState(): VoiceRealtimeSessionState {
    return { ...this.state };
  }

  /** Diagnostics/test seam: announcements waiting for a safe window. */
  getPendingAnnouncementCount(): number {
    return this.announcementQueue.length;
  }

  start(): void {
    if (this.started || this.finalized) return;
    this.started = true;
    this.vadStream.connect();

    this.client.on("message", (data) => this.handleClientMessage(data));
    this.client.on("close", () => this.closeFromClient("client_closed"));
    this.client.on("error", (error) => {
      this.logger.warn({ err: error, companyId: this.companyId }, "voice realtime client socket error");
      this.closeFromClient("client_error");
    });

    let upstreamUrl: string;
    try {
      upstreamUrl = buildSophonUpstreamUrl(this.sophonUrl, this.model);
    } catch (error) {
      this.failUpstream(error);
      return;
    }

    let upstream: VoiceRealtimeUpstreamSocket;
    try {
      upstream = this.createUpstream(upstreamUrl, {
        Authorization: `Bearer ${this.apiKey}`,
      });
    } catch (error) {
      this.failUpstream(error);
      return;
    }
    this.upstream = upstream;

    upstream.on("open", () => this.handleUpstreamOpen());
    upstream.on("message", (data) => this.handleUpstreamMessage(data));
    upstream.on("close", (code) => this.handleUpstreamClose(code));
    upstream.on("error", (error) => this.handleUpstreamError(error));

    if (this.connectTimeoutMs > 0) {
      this.connectTimer = setTimeout(() => {
        if (this.upstreamOpen) return;
        this.failUpstream(new Error("sophon realtime connect timed out"));
      }, this.connectTimeoutMs);
    }
  }

  /** Terminates the session from the server side (client socket already gone). */
  dispose(): void {
    this.closeFromClient("session_disposed");
  }

  private handleUpstreamOpen(): void {
    this.clearConnectTimer();
    this.upstreamOpen = true;

    this.sendToUpstream(
      buildSophonSessionUpdate({
        instructions: this.instructions,
        voice: this.voice,
        tools: this.tools,
        toolChoice: this.tools.length > 0 ? "auto" : null,
      }),
    );

    const queued = this.pendingClientFrames.splice(0);
    for (const frame of queued) this.sendTextToUpstream(frame);
  }

  private handleUpstreamMessage(data: unknown): void {
    if (this.finalized) return;
    const text = decodeFrame(data);
    if (text === null) return;

    const event = parseJsonObject(text);
    if (!event) {
      this.sendTextToClient(text);
      return;
    }

    const normalized = this.protocol.normalizeIncoming(event);
    // The confirmation we were waiting for: the upstream committed the tool
    // result, so its own reply is now be armed. Start observing from here.
    this.acknowledgeToolOutputIfPending(normalized);
    // Our follow-up only counts as answered once audio reaches the client; the
    // delta below can still be filtered as a duplicate/cancelled frame, so this
    // decision is made on the raw event, before the filters.
    this.noteFollowUpAudio(normalized);
    // A barge-in voids the response that was speaking: its late audio and
    // transcript must not reach the browser or poison the echo suppressor.
    const voidedByCancel = this.isCancelledResponseEvent(normalized);
    // A duplicate upstream response for a turn that already spoke is dropped the
    // same way; the upstream releases several drafts per turn and we cannot stop
    // it from generating them, only from being heard twice.
    const voidedByDuplicate = this.isDuplicateResponseEvent(normalized);
    const suppressed = voidedByCancel || voidedByDuplicate;
    // Record our own playback before relaying it, so an echoed uplink frame can
    // be matched against what actually went out.
    if (!suppressed) this.capturePlaybackAudio(normalized);
    this.trackState(normalized);
    this.handleVoiceEvent(normalized);

    // Cancelling an already-finished response is a normal race (`response.cancel`
    // fired just after `response.done`). Sophon reports it as a generic error;
    // forwarding it would paint a failure over a perfectly healthy turn.
    if (normalized.type === "error" && isUpstreamRaceError(normalized)) {
      this.logger.debug?.(
        { companyId: this.companyId, upstreamError: readEventErrorText(normalized) },
        "ignored upstream response race error",
      );
      return;
    }

    if (suppressed) return;

    this.sendToClient(normalized);

    if (normalized.type === "response.done" || normalized.type === "session.updated") {
      this.tryFlushFollowUp();
      this.flushAnnouncements();
    }
  }

  /** Phase 2: tool calls, turn gating and announcement retries. */
  private handleVoiceEvent(event: RealtimeJsonObject): void {
    switch (event.type) {
      case "response.function_call_arguments.done":
        void this.executeFunctionCall(event);
        return;
      case "input_audio_buffer.speech_started":
        this.userTurnActive = true;
        this.segmentStartedAt = Date.now();
        this.segmentFrames = 0;
        // The gate counters are reset here rather than on speech_stopped: the
        // upstream can emit speech_stopped more than once for one segment, and
        // counting from speech_started keeps the reported numbers per segment.
        this.gateFrames = 0;
        this.gateTotalFrames = 0;
        // `gatePlaybackFrames` also resets per segment. The playback window can
        // span segments, so a segment-local count is what keeps the reported
        // number readable (a cross-segment accumulator produced nonsense like
        // 81/80). Reset here, with the other per-segment counters, not on
        // speech_stopped, which the upstream may emit more than once.
        this.gatePlaybackFrames = 0;
        // Burst drops are also per segment, alongside the gate counters.
        this.burstDroppedFrames = 0;
        this.logger.info(
          {
            companyId: this.companyId,
            activeResponseId: this.state.activeResponseId,
            turnState: this.state.turnState,
            msSinceLastResponseDone: this.lastResponseDoneAt === null
              ? null
              : Date.now() - this.lastResponseDoneAt,
          },
          "voice speech started",
        );
        return;
      case "turn_detected":
        this.userTurnActive = true;
        return;
      case "input_audio_buffer.speech_stopped": {
        this.userTurnActive = false;
        // Each uplink append carries 20 ms of audio.
        const segmentMs = this.segmentFrames * 20;
        this.lastSegmentMs = segmentMs;
        this.segmentStartedAt = null;
        this.lastSpeechStoppedAt = Date.now();
        this.logger.info(
          {
            companyId: this.companyId,
            segmentMs,
            frames: this.segmentFrames,
            gatedFrames: this.gateFrames,
            gatedPlaybackFrames: this.gatePlaybackFrames,
            burstDroppedFrames: this.burstDroppedFrames,
            gateTotal: this.gateTotalFrames,
          },
          "voice speech stopped",
        );
        // The playback counter is per segment and is reset on speech_started
        // (a playback window may span segments); only report it here.
        this.tryFlushFollowUp();
        this.flushAnnouncements();
        return;
      }
      case "error":
        this.handleInjectionRejection(event);
        return;
      default:
        return;
    }
  }

  private async executeFunctionCall(event: RealtimeJsonObject): Promise<void> {
    const item = asObject(event.item);
    const callId = nonEmptyString(event.call_id) ?? nonEmptyString(item?.call_id);
    if (!callId || this.executedCalls.has(callId)) return;

    const name =
      nonEmptyString(event.name)
      ?? nonEmptyString(item?.name)
      ?? this.protocol.functionNameFor(callId)
      ?? "";
    const rawArguments = event.arguments ?? item?.arguments ?? "";

    this.executedCalls.add(callId);
    if (this.executedCalls.size > MAX_EXECUTED_CALLS) {
      const oldest = this.executedCalls.values().next();
      if (!oldest.done) this.executedCalls.delete(oldest.value);
    }
    // Several tool results can land in one turn; they merge into one follow-up.
    this.inFlightCalls += 1;
    let result: VoiceToolResult;
    try {
      if (!isVoiceTaskToolName(name)) {
        result = { error: `未知工具：${name || "(空)"}` };
      } else {
        result = await this.runToolWithTimeout(name, rawArguments);
      }
    } catch (error) {
      this.logger.warn(
        { err: error, companyId: this.companyId, callId, name },
        "voice tool execution threw",
      );
      result = { error: error instanceof Error && error.message ? error.message : "工具执行失败" };
    } finally {
      this.inFlightCalls -= 1;
    }

    if (this.finalized) return;

    this.sendToUpstream(sophonFunctionCallOutputItem(callId, JSON.stringify(result)));
    // OpenAI Realtime needs an explicit `response.create` after a
    // `function_call_output`, but not before the upstream has committed the
    // item. Arm the acknowledgement wait here; the ack (or its timeout) is what
    // starts the observation period and eventually nudges.
    this.pendingToolOutputCallId = callId;
    this.followUpAttempts = 0;
    this.followUpAwaitingAudioId = null;
    this.followUpAudioSeen = false;
    this.clearFollowUpEmptyTimer();
    this.armToolOutputAckTimer(callId);
    this.trackTaskFromToolResult(result);
  }

  /** Starts the observe/timer cycle only once the upstream owns the tool result. */
  private acknowledgeToolOutputIfPending(event: RealtimeJsonObject): void {
    const item = asObject(event.item);
    if (
      event.type !== "conversation.item.created"
      || item?.type !== "function_call_output"
      || typeof item.call_id !== "string"
      || item.call_id !== this.pendingToolOutputCallId
    ) {
      return;
    }
    this.pendingToolOutputCallId = null;
    this.clearToolOutputAckTimer();
    this.requestFollowUp(FOLLOW_UP_OBSERVE_MS);
  }

  private armToolOutputAckTimer(callId: string): void {
    this.clearToolOutputAckTimer();
    const timer = setTimeout(() => {
      this.toolOutputAckTimer = null;
      if (this.finalized) return;
      if (this.pendingToolOutputCallId !== callId) return;
      this.pendingToolOutputCallId = null;
      this.requestFollowUp(FOLLOW_UP_FALLBACK_OBSERVE_MS);
    }, FOLLOW_UP_ACK_TIMEOUT_MS);
    timer.unref?.();
    this.toolOutputAckTimer = timer;
  }

  private clearToolOutputAckTimer(): void {
    if (!this.toolOutputAckTimer) return;
    clearTimeout(this.toolOutputAckTimer);
    this.toolOutputAckTimer = null;
  }

  /** Marks the follow-up as spoken on the first audio frame of its response. */
  private noteFollowUpAudio(event: RealtimeJsonObject): void {
    if (event.type !== "response.output_audio.delta") return;
    if (this.followUpAwaitingAudioId === null) return;
    if (nonEmptyString(event.response_id) !== this.followUpAwaitingAudioId) return;
    this.followUpAudioSeen = true;
    this.clearFollowUpEmptyTimer();
    // The turn ended: any later tool call starts a fresh follow-up cycle.
    this.followUpAttempts = 0;
  }

  private armFollowUpEmptyTimer(): void {
    this.clearFollowUpEmptyTimer();
    const timer = setTimeout(() => {
      this.followUpEmptyTimer = null;
      if (this.finalized) return;
      if (this.followUpAudioSeen) return;
      if (this.followUpAttempts >= FOLLOW_UP_MAX_ATTEMPTS) return;
      this.requestFollowUp(FOLLOW_UP_OBSERVE_MS);
    }, FOLLOW_UP_EMPTY_TIMEOUT_MS);
    timer.unref?.();
    this.followUpEmptyTimer = timer;
  }

  private clearFollowUpEmptyTimer(): void {
    if (!this.followUpEmptyTimer) return;
    clearTimeout(this.followUpEmptyTimer);
    this.followUpEmptyTimer = null;
  }

  /**
   * Queues at most one follow-up response for the current turn. Several tool
   * results merge into it: the observe window starts at the first result and is
   * never extended by later ones. `observeMs` is measured from the upstream's
   * acknowledgement, or from a longer fallback when the ack never arrives.
   */
  private requestFollowUp(observeMs: number = FOLLOW_UP_OBSERVE_MS): void {
    if (this.pendingFollowUp) {
      this.tryFlushFollowUp();
      return;
    }
    this.pendingFollowUp = true;
    this.followUpStartedAt = Date.now();
    // Do not nudge blindly. Upstream `extra_body.auto_response` starts its own
    // reply shortly after a tool result, so a `response.create` sent right now
    // races it and produces two replies for one turn. Observe first: an incoming
    // `response.created` calls `clearPendingFollowUp()` and cancels this timer.
    // Only a silent upstream gets the explicit `response.create` that OpenAI
    // Realtime requires after a `function_call_output`.
    this.clearFollowUpRetryTimer();
    const timer = setTimeout(() => {
      this.followUpRetryTimer = null;
      this.tryFlushFollowUp();
    }, observeMs);
    timer.unref?.();
    this.followUpRetryTimer = timer;
  }

  /**
   * Sends the pending follow-up if the duplex window is open, otherwise retries
   * until `FOLLOW_UP_MAX_WAIT_MS` and then drops it.
   */
  private tryFlushFollowUp(): void {
    if (!this.pendingFollowUp || this.finalized) return;

    if (!this.canSpeak()) {
      const startedAt = this.followUpStartedAt ?? Date.now();
      const waitedMs = Date.now() - startedAt;
      if (waitedMs < FOLLOW_UP_MAX_WAIT_MS) {
        this.clearFollowUpRetryTimer();
        const timer = setTimeout(() => {
          this.followUpRetryTimer = null;
          this.tryFlushFollowUp();
        }, FOLLOW_UP_RETRY_MS);
        timer.unref?.();
        this.followUpRetryTimer = timer;
        return;
      }
      this.logger.warn(
        { companyId: this.companyId, waitedMs },
        "voice follow-up dropped: duplex window stayed closed",
      );
      this.clearPendingFollowUp();
      return;
    }

    this.clearPendingFollowUp();
    this.sendToUpstream(this.protocol.createResponse());
    this.markResponseDispatched();
    // Track whether this attempt actually spoke: a follow-up that completes
    // without any audio frame is the empty-reply failure from the field log.
    this.followUpAttempts += 1;
    this.followUpAwaitingAudioId = null;
    this.followUpAudioSeen = false;
    this.armFollowUpEmptyTimer();
  }

  private clearPendingFollowUp(): void {
    this.pendingFollowUp = false;
    this.followUpStartedAt = null;
    this.clearFollowUpRetryTimer();
  }

  private clearFollowUpRetryTimer(): void {
    if (!this.followUpRetryTimer) return;
    clearTimeout(this.followUpRetryTimer);
    this.followUpRetryTimer = null;
  }

  private async runToolWithTimeout(name: string, rawArguments: unknown): Promise<VoiceToolResult> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race<VoiceToolResult>([
        executeVoiceTool(this.taskBridge, name, rawArguments),
        new Promise<VoiceToolResult>((resolve) => {
          timer = setTimeout(() => {
            resolve({ error: "工具执行超时" });
          }, this.toolTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private trackTaskFromToolResult(result: VoiceToolResult): void {
    if (isVoiceToolError(result)) return;
    const taskId = (result as { taskId?: unknown }).taskId;
    if (typeof taskId === "string" && taskId.length > 0) this.startTaskPolling(taskId);
  }

  private startTaskPolling(taskId: string): void {
    if (!this.taskBridge || this.finalized) return;
    if (this.taskPollers.has(taskId) || this.announcedTaskIds.has(taskId)) return;
    const deadline = Date.now() + MAX_TASK_POLL_MS;
    const timer = setInterval(() => {
      if (Date.now() > deadline) {
        this.stopTaskPolling(taskId);
        this.logger.info(
          { companyId: this.companyId, taskId },
          "voice task polling timed out",
        );
        return;
      }
      void this.pollTask(taskId);
    }, this.taskPollMs);
    timer.unref?.();
    this.taskPollers.set(taskId, timer);
  }

  private stopTaskPolling(taskId: string): void {
    const timer = this.taskPollers.get(taskId);
    if (!timer) return;
    clearInterval(timer);
    this.taskPollers.delete(taskId);
  }

  private async pollTask(taskId: string): Promise<void> {
    const bridge = this.taskBridge;
    if (!bridge || this.finalized) return;
    // A slow status read must not stack up behind the interval.
    if (this.pollInFlight.has(taskId)) return;
    this.pollInFlight.add(taskId);

    let status: VoiceToolResult;
    try {
      status = await bridge.getTaskStatus({ taskId });
    } catch (error) {
      this.logger.warn(
        { err: error, companyId: this.companyId, taskId },
        "voice task status poll failed",
      );
      this.stopTaskPolling(taskId);
      return;
    } finally {
      this.pollInFlight.delete(taskId);
    }
    if (this.finalized) return;

    if (isVoiceToolError(status)) {
      // A task that no longer exists is expected, not a fault: the run was
      // cleaned up (or has not materialized yet). Log at debug so a normal
      // lifecycle does not paint a warning on every poll; the session already
      // stops polling, so this fires at most once.
      if (status.error.includes(TASK_NOT_FOUND_ERROR)) {
        this.logger.debug?.(
          { companyId: this.companyId, taskId },
          "voice task polling stopped: the run no longer exists",
        );
        this.stopTaskPolling(taskId);
        return;
      }
      this.logger.warn(
        { companyId: this.companyId, taskId, error: status.error },
        "voice task status unavailable",
      );
      this.stopTaskPolling(taskId);
      return;
    }

    const snapshot = status as VoiceTaskStatusResult;
    if (!isTerminalVoiceTaskState(snapshot.state)) return;

    this.stopTaskPolling(taskId);
    this.announceTask(snapshot);
  }

  private announceTask(status: VoiceTaskStatusResult): void {
    const taskId = status.taskId || "";
    if (!taskId || this.announcedTaskIds.has(taskId)) return;
    this.rememberAnnouncedTask(taskId);
    this.announcementQueue.push({ taskId, text: buildVoiceAnnouncementText(status) });
    this.flushAnnouncements();
  }

  private rememberAnnouncedTask(taskId: string): void {
    this.announcedTaskIds.set(taskId, true);
    while (this.announcedTaskIds.size > MAX_ANNOUNCED_TASKS) {
      const oldest = this.announcedTaskIds.keys().next();
      if (oldest.done) break;
      this.announcedTaskIds.delete(oldest.value);
    }
  }

  private canSpeak(): boolean {
    if (this.finalized) return false;
    if (
      this.awaitingResponseSince !== null
      && Date.now() - this.awaitingResponseSince < SPEECH_DISPATCH_TIMEOUT_MS
    ) {
      return false;
    }
    if (this.userTurnActive) return false;
    if (this.inFlightCalls > 0) return false;
    if (this.state.activeResponseId !== null) return false;
    return this.state.turnState === null || this.state.turnState === "idle";
  }

  private markResponseDispatched(): void {
    const now = Date.now();
    this.awaitingResponseSince = now;
    this.lastDispatchAt = now;
  }

  private clearAwaitingResponse(): void {
    this.awaitingResponseSince = null;
  }

  private flushAnnouncements(): void {
    if (this.finalized) return;
    if (this.announcementRetryTimer) return;
    // One announcement owns the window until its response starts; injecting a
    // second here would create two responses for one turn.
    if (this.pendingAnnouncement) return;
    if (!this.canSpeak()) return;
    const next = this.announcementQueue.shift();
    if (!next) return;
    this.injectAnnouncement(next, false);
  }

  private injectAnnouncement(entry: { taskId: string; text: string }, retried: boolean): void {
    this.pendingAnnouncement = { ...entry, retried };
    this.sendToUpstream(sophonAnnouncementItem(entry.text));
    this.sendToUpstream(this.protocol.createResponse());
    this.markResponseDispatched();
  }

  private handleInjectionRejection(event: RealtimeJsonObject): void {
    const pending = this.pendingAnnouncement;
    if (!pending) return;
    const text = readEventErrorText(event);
    if (!isInjectionRejection(text)) return;

    if (pending.retried) {
      this.logger.warn(
        { companyId: this.companyId, taskId: pending.taskId, upstreamError: text },
        "voice announcement rejected twice; dropping it",
      );
      this.pendingAnnouncement = null;
      return;
    }

    const retryEntry = { ...pending, retried: true };
    this.pendingAnnouncement = retryEntry;
    this.announcementRetryTimer = setTimeout(() => {
      this.announcementRetryTimer = null;
      if (this.finalized) return;
      if (!this.canSpeak()) {
        // The window closed again: put it back at the front, never drop it.
        this.pendingAnnouncement = null;
        this.announcementQueue.unshift({ taskId: retryEntry.taskId, text: retryEntry.text });
        return;
      }
      this.injectAnnouncement(retryEntry, true);
    }, this.announcementRetryMs);
    this.announcementRetryTimer.unref?.();
  }

  private handleUpstreamClose(code?: number): void {
    if (this.finalized) return;
    this.finalize();
    this.logger.warn(
      { companyId: this.companyId, upstreamCloseCode: code ?? null },
      "sophon realtime upstream closed",
    );
    this.sendToClient({
      type: "error",
      error: {
        type: "sophon_disconnected",
        message: "Sophon realtime connection closed.",
        upstream_close_code: code ?? null,
      },
    });
    if (this.client.readyState === WS_OPEN) {
      this.client.close(1011, "sophon disconnected");
    }
  }

  private handleUpstreamError(error: Error): void {
    if (this.finalized) return;
    this.logger.warn({ err: error, companyId: this.companyId }, "sophon realtime upstream error");
    this.finalize();
    this.sendToClient({
      type: "error",
      error: { type: "sophon_error", message: "Sophon realtime connection failed." },
    });
    if (this.client.readyState === WS_OPEN) {
      this.client.close(1011, "sophon error");
    }
  }

  private failUpstream(error: unknown): void {
    if (this.finalized) return;
    this.finalize();
    this.logger.warn(
      { err: error, companyId: this.companyId },
      "failed to reach sophon realtime upstream",
    );
    this.sendToClient({
      type: "error",
      error: { type: "sophon_unavailable", message: "Sophon realtime is unavailable." },
    });
    if (this.client.readyState === WS_OPEN) {
      this.client.close(1011, "sophon unavailable");
    }
  }

  private handleClientMessage(data: unknown): void {
    if (this.finalized) return;
    const text = decodeFrame(data);
    if (text === null) return;

    const frame = parseJsonObject(text);
    if (frame?.type === "response.create") {
      for (const outgoing of this.transformClientResponseCreate(frame)) {
        this.enqueueFrame(outgoing);
      }
      return;
    }

    if (frame?.type === "response.cancel") {
      // Whatever is speaking right now is voided: its frames still in flight must
      // not be replayed, and an interrupted announcement must not be retried.
      this.cancelledResponseId = this.state.activeResponseId;
      this.abandonPendingAnnouncement();
    }

    if (frame) {
      // Count the uplink segment before normalization so a dropped corrupt frame
      // still reflects the audio time the upstream VAD saw.
      if (frame.type === "input_audio_buffer.append") {
        if (this.segmentStartedAt !== null) this.segmentFrames += 1;
        // Frame-by-frame VAD, when configured, replaces the buffered speaker
        // gate: each frame gets a verdict and the previous frame's verdict
        // decides this one, so a non-speech click never reaches the upstream and
        // a short "停" still barges in after ~20 ms instead of a 1 s window.
        if (this.vadStream.enabled) {
          const pcm16 = this.decodeAppendPcm16(frame);
          if (pcm16) {
            this.vadStream.send(pcm16);
            // One frame of lag: the verdict for the previous frame decides this one.
            // `speech` is always required. Identity only narrows the decision while
            // a reply is playing: an explicit "not the owner" silences the frame,
            // while `null` (no enrolment / no verdict yet) and `true` fail open.
            const forward = this.vadStream.speech
              && (this.inPlaybackWindow() ? this.vadStream.owner !== false : true);
            this.enqueueFrame(JSON.stringify(this.normalizeAppendFrameFromSamples(pcm16, forward)));
            return;
          }
          // Undecodable audio: fall through and forward the original frame, as
          // the non-VAD path does, so the upstream rejects it loudly.
        } else if (this.speakerGate.enabled && !this.inPlaybackWindow()) {
          this.enqueueUplinkFrame(frame);
          return;
        }
      }
      this.enqueueFrame(JSON.stringify(this.normalizeAppendFrame(frame)));
      return;
    }

    this.enqueueFrame(text);
  }

  /**
   * Sophon's duplex engine only accepts normalized 16 kHz f32le. The browser sends
   * 16 kHz PCM16 without format metadata, so the relay converts and stamps the
   * frame instead of relying on the adapter to guess a sample rate.
   *
   * Order: decode PCM16 -> uplink gain -> rms/noise gate (and the playback burst
   * machine, which must judge the same gained level) -> echo suppression ->
   * f32le. Every downstream decision therefore sees the level the user's
   * microphone should have produced.
   */
  private normalizeAppendFrame(frame: RealtimeJsonObject): RealtimeJsonObject {
    if (frame.type !== "input_audio_buffer.append") return frame;

    // Already normalized: leave it untouched so a re-send cannot double-convert.
    if (frame.format === "pcm_f32le" && frame.sample_rate_hz === 16000) return frame;

    const pcm16 = this.decodeAppendPcm16(frame);
    if (!pcm16) return frame;

    const sampleRateHz =
      typeof frame.sample_rate_hz === "number" ? frame.sample_rate_hz : undefined;
    if (typeof sampleRateHz === "number" && sampleRateHz !== 16000) {
      this.logger.warn(
        { companyId: this.companyId, sampleRateHz },
        "voice input sample rate is not 16 kHz; forwarding as-is",
      );
    }

    return this.normalizeAppendFrameFromSamples(pcm16, true, { sampleRateHz, frame });
  }

  /**
   * Decodes the base64 PCM16 payload of an append, rejecting obviously corrupt
   * input instead of forwarding garbage upstream. Returns null when the frame
   * carries no usable audio; the caller then forwards the original unchanged.
   */
  private decodeAppendPcm16(frame: RealtimeJsonObject): Int16Array | null {
    if (frame.type !== "input_audio_buffer.append") return null;

    const audio = nonEmptyString(frame.audio);
    if (!audio) return null;

    const payload = audio.replace(/=+$/, "");
    if (payload.length % 4 === 1 || !/^[A-Za-z0-9+/]+$/.test(payload)) return null;

    let bytes: Buffer;
    try {
      bytes = Buffer.from(audio, "base64");
    } catch {
      return null;
    }
    if (bytes.length === 0) return null;

    // Int16 is two bytes; a trailing odd byte cannot form a sample.
    const sampleCount = Math.floor(bytes.length / 2);
    if (bytes.length % 2 !== 0) {
      this.logger.warn(
        { companyId: this.companyId, byteLength: bytes.length },
        "voice input append had a trailing partial sample; dropping it",
      );
    }

    const pcm16 = new Int16Array(sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      pcm16[index] = bytes.readInt16LE(index * 2);
    }
    return pcm16;
  }

  /**
   * Buffers one decoded append until a full 1 s window exists, then verifies
   * the window and forwards each frame with the same verdict. Rejected frames
   * are replaced with silence of the same length rather than dropped, so the
   * upstream VAD still sees a continuous 20 ms frame cadence.
   *
   * Called for every append while the gate is enabled: VAD runs for the whole
   * session, and only what a verdict means depends on the playback window (see
   * {@link dispatchUplinkWindow}).
   */
  private enqueueUplinkFrame(frame: RealtimeJsonObject): void {
    // A frame that is already normalized cannot be re-read as PCM16; forward it
    // as-is, matching the double-convert guard in normalizeAppendFrame.
    if (frame.format === "pcm_f32le" && frame.sample_rate_hz === 16000) {
      this.enqueueFrame(JSON.stringify(frame));
      return;
    }

    const pcm16 = this.decodeAppendPcm16(frame);
    if (!pcm16) {
      // Fall back to forwarding the frame unchanged; the upstream rejects it loudly.
      this.enqueueFrame(JSON.stringify(this.normalizeAppendFrame(frame)));
      return;
    }

    if (this.speakerGateDebugAppends < 8) {
      this.speakerGateDebugAppends += 1;
      let nonZero = 0;
      for (let i = 0; i < pcm16.length; i += 1) if (pcm16[i] !== 0) nonZero += 1;
      this.logger.info(
        {
          companyId: this.companyId,
          samples: pcm16.length,
          nonZero,
          audioChars: String(frame.audio).length,
          prefix: String(frame.audio).slice(0, 24),
          format: frame.format ?? null,
          rate: frame.sample_rate_hz ?? null,
        },
        "voice speaker append",
      );
    }
    this.uplinkWindowFrames.push(pcm16);
    this.uplinkWindowSamples += pcm16.length;
    if (this.uplinkWindowSamples < SPEAKER_WINDOW_SAMPLES) return;

    const frames = this.uplinkWindowFrames;
    this.uplinkWindowFrames = [];
    this.uplinkWindowSamples = 0;
    this.uplinkChain = this.uplinkChain
      .then(() => this.dispatchUplinkWindow(frames))
      .catch((error: unknown) => {
        // Never let one failed window break the serial chain for later ones.
        this.logger.warn(
          { err: error, companyId: this.companyId },
          "voice speaker window dispatch failed",
        );
      });
  }

  /** True while a reply is (or just was) playing, i.e. while a barge-in is
   *  possible. The window never controls whether VAD runs, only whether an
   *  identity verdict can silence the uplink. */
  private inPlaybackWindow(): boolean {
    return this.lastPlaybackAt > 0 && Date.now() - this.lastPlaybackAt < PLAYBACK_GATE_WINDOW_MS;
  }

  private async dispatchUplinkWindow(frames: Int16Array[]): Promise<void> {
    if (this.finalized) return;
    const total = frames.reduce((n, f) => n + f.length, 0);
    const merged = new Int16Array(total);
    let offset = 0;
    for (const f of frames) {
      merged.set(f, offset);
      offset += f.length;
    }
    if (this.speakerGateDebugAppends < 16) {
      this.speakerGateDebugAppends += 1;
      let mergedNonZero = 0;
      for (let i = 0; i < merged.length; i += 1) if (merged[i] !== 0) mergedNonZero += 1;
      this.logger.info(
        { companyId: this.companyId, mergedSamples: merged.length, mergedNonZero },
        "voice speaker window body",
      );
    }
    // Buffered windows only happen outside playback (playback forwards every
    // frame immediately so a short "停" can barge in). Here the only question is
    // whether the audio has meaning at all: mouse, keyboard and footsteps must
    // not open a turn.
    const { speech } = await this.speakerGate.verify(merged);
    if (this.finalized) return;
    const forward = speech;
    for (const pcm16 of frames) {
      // `pass === false` zeroes the samples; passing `forward` keeps the
      // accepted window intact and silences only a sustained mismatch.
      const frame = this.normalizeAppendFrameFromSamples(pcm16, forward);
      this.enqueueFrame(JSON.stringify(frame));
    }
  }

  /**
   * Shared tail of the append pipeline: uplink gain -> rms/noise gate (and the
   * playback burst machine, which must judge the same gained level) -> echo
   * suppression -> f32le. `pass === false` replaces the samples with silence of
   * the same length first, so a rejected speaker window keeps the timeline.
   *
   * `options.frame` is the original append whose extra fields are preserved; the
   * speaker-gate path builds a bare append because only the samples survive
   * buffering.
   */
  private normalizeAppendFrameFromSamples(
    pcm16: Int16Array,
    pass: boolean,
    options: { sampleRateHz?: number; frame?: RealtimeJsonObject } = {},
  ): RealtimeJsonObject {
    if (!pass) pcm16 = new Int16Array(pcm16.length);
    const sampleCount = pcm16.length;
    const sampleRateHz = options.sampleRateHz;

    // Uplink gain, applied before the rms/gate block below so a quiet laptop
    // microphone reaches the gate at a level comparable to ordinary speech.
    // Clamped to the PCM16 range: a loud talker clips at full scale, which is
    // preferable to wrapping around.
    if (this.inputGain !== 1) {
      for (let index = 0; index < sampleCount; index += 1) {
        const scaled = Math.round(pcm16[index] * this.inputGain);
        pcm16[index] = scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled;
      }
    }

    // Noise gate. This is not a VAD replacement: it only zeroes frames whose
    // energy is below the human-speech floor — room noise, faint speaker
    // leakage, AGC-boosted hiss — so the upstream duplex engine stops reading
    // them as a barge-in. Both thresholds are calibrated against the gain
    // applied above, so they describe the level the gate actually sees.
    // Real speech and genuine interruptions are far above the threshold and
    // pass untouched. While a reply is playing (and for a short tail after it
    // ends) the bar is raised: speaker leakage there is louder than idle room
    // noise, and letting it through makes Sophon think the user barged in and
    // re-speak the reply. Gated frames reach the echo suppressor as silence,
    // which its energy floor already skips, so no special handling is needed
    // there.
    this.gateTotalFrames += 1;
    let outputPcm16: Int16Array = pcm16;
    if (this.noiseGateEnabled) {
      let sumSquares = 0;
      for (let index = 0; index < sampleCount; index += 1) {
        const normalized = pcm16[index] / 32768;
        sumSquares += normalized * normalized;
      }
      const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
      const inPlaybackWindow =
        this.lastPlaybackAt > 0 && Date.now() - this.lastPlaybackAt < PLAYBACK_GATE_WINDOW_MS;
      if (inPlaybackWindow !== this.wasInPlaybackWindow) {
        this.wasInPlaybackWindow = inPlaybackWindow;
        // Leaving the window abandons any half-confirmed burst; that audio was
        // never forwarded, so it belongs in the dropped-frame stat.
        if (!inPlaybackWindow) this.burstDroppedFrames += this.burstFrames.length;
        this.resetPlaybackBurst();
      }
      if (inPlaybackWindow) {
        // Sustained-speech confirmation replaces the plain threshold: a burst
        // shorter than 200 ms is short-transient noise (mouse drag, footsteps)
        // and must never reach the upstream as a barge-in.
        outputPcm16 = this.applyPlaybackBurst(pcm16, rms);
      } else if (rms < this.noiseGateRms) {
        pcm16.fill(0);
        this.gateFrames += 1;
      }
    }

    // Echo check runs on the raw PCM16, before the f32le conversion: a frame
    // identified as our own playback becomes silence, everything else is
    // forwarded byte for byte as before.
    // An append without a declared rate is the browser's documented 16 kHz.
    const uplinkRate =
      typeof sampleRateHz === "number" ? sampleRateHz : DEFAULT_UPLINK_SAMPLE_RATE;
    const uplink = this.echoSuppressor.processUplink(outputPcm16, uplinkRate);
    if (uplink.withheld) {
      this.logger.debug?.(
        { companyId: this.companyId, maxNcc: uplink.maxNcc },
        "voice echo frame withheld",
      );
    }

    const outputSamples = uplink.pcm16.length;
    const floats = Buffer.alloc(outputSamples * 4);
    for (let index = 0; index < outputSamples; index += 1) {
      floats.writeFloatLE(uplink.pcm16[index] / 32768, index * 4);
    }

    return {
      ...(options.frame ?? { type: "input_audio_buffer.append" }),
      audio: floats.toString("base64"),
      format: "pcm_f32le",
      sample_rate_hz: 16000,
    };
  }

  /**
   * Playback-window barge-in confirmation. A frame at or above the playback
   * floor either passes through (burst already confirmed), is buffered until
   * 200 ms of contiguous audio exists, or is replaced with silence while the
   * burst is still unproven. Frames below the floor end an unconfirmed burst
   * and are dropped entirely; after confirmation they are zeroed but still
   * forwarded as the quiet tail, and enough of them release the latch.
   */
  private applyPlaybackBurst(pcm16: Int16Array, rms: number): Int16Array {
    if (rms >= this.noiseGatePlaybackRms) {
      if (this.burstConfirmed) return pcm16;
      this.burstFrames.push(pcm16.slice());
      if (this.burstFrames.length >= PLAYBACK_BURST_CONFIRM_FRAMES) {
        const merged = new Int16Array(
          this.burstFrames.reduce((total, frame) => total + frame.length, 0),
        );
        let offset = 0;
        for (const frame of this.burstFrames) {
          merged.set(frame, offset);
          offset += frame.length;
        }
        this.burstFrames = [];
        this.burstConfirmed = true;
        this.burstQuietFrames = 0;
        return merged;
      }
      // Held: the frame is replaced with silence, not delayed — the upstream
      // sees silence here and the whole burst in the confirmation frame.
      return new Int16Array(pcm16.length);
    }

    if (this.burstConfirmed) {
      pcm16.fill(0);
      this.gateFrames += 1;
      this.gatePlaybackFrames += 1;
      this.burstQuietFrames += 1;
      if (this.burstQuietFrames >= PLAYBACK_BURST_RELEASE_FRAMES) {
        this.resetPlaybackBurst();
      }
      return pcm16;
    }

    // Unproven burst interrupted by a quiet frame: drop every held frame so the
    // upstream never learns the transient existed.
    this.burstDroppedFrames += this.burstFrames.length;
    this.resetPlaybackBurst();
    pcm16.fill(0);
    this.gateFrames += 1;
    this.gatePlaybackFrames += 1;
    return pcm16;
  }

  private resetPlaybackBurst(): void {
    this.burstFrames = [];
    this.burstConfirmed = false;
    this.burstQuietFrames = 0;
  }

  /**
   * Keeps the most recent assistant audio so the echo suppressor can compare
   * an uplink frame against what the user just heard.
   */
  private capturePlaybackAudio(event: RealtimeJsonObject): void {
    if (event.type !== "response.output_audio.delta") return;
    const delta = nonEmptyString(event.delta);
    if (!delta) return;

    let bytes: Buffer;
    try {
      bytes = Buffer.from(delta, "base64");
    } catch {
      return;
    }
    const sampleCount = Math.floor(bytes.length / 2);
    if (sampleCount === 0) return;

    // Remember when playback last went out: the noise gate raises its floor for
    // a short window after this so leakage is not mistaken for a barge-in.
    this.lastPlaybackAt = Date.now();

    const pcm16 = new Int16Array(sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      pcm16[index] = bytes.readInt16LE(index * 2);
    }
    const sampleRateHz =
      typeof event.sample_rate_hz === "number"
        ? event.sample_rate_hz
        : DEFAULT_PLAYBACK_SAMPLE_RATE;
    this.echoSuppressor.pushPlayback(pcm16, sampleRateHz);
  }

  /**
   * True when an upstream event still belongs to a response a barge-in cancelled.
   * Only the reply's own audio/transcript frames qualify; `response.done` must keep
   * flowing so the turn state is cleared.
   */
  private isCancelledResponseEvent(event: RealtimeJsonObject): boolean {
    if (this.cancelledResponseId === null) return false;
    switch (event.type) {
      case "response.output_audio.delta":
      case "response.output_audio_transcript.delta":
      case "response.output_audio.done":
      case "response.output_audio_transcript.done": {
        const responseId = nonEmptyString(event.response_id);
        return responseId !== null && responseId === this.cancelledResponseId;
      }
      default:
        return false;
    }
  }

  /**
   * `resp-duplex-<session>-<turn>-<hash>` -> `resp-duplex-<session>-<turn>`.
   * Tool-call responses use `resp_<hash>` and return null (never deduplicated).
   */
  private turnKeyOf(responseId: string | null): string | null {
    if (!responseId || !responseId.startsWith("resp-duplex-")) return null;
    // The turn is the last all-digit segment before the trailing hex hash; the
    // session id may itself contain digits and dashes, so anchor on the end.
    const match = /-(\d+)-[0-9a-f]+$/.exec(responseId);
    if (!match) return null;
    // `match[0]` is `-<turn>-<hash>`; keep the `-<turn>` part and drop the hash.
    const hashSuffixLength = match[0].length - (`-${match[1]}`).length;
    return responseId.slice(0, responseId.length - hashSuffixLength);
  }

  /** True when this event belongs to a response already identified as a duplicate. */
  private isDuplicateResponseEvent(event: RealtimeJsonObject): boolean {
    if (this.duplicateResponseIds.size === 0) return false;
    switch (event.type) {
      case "response.output_audio.delta":
      case "response.output_audio_transcript.delta":
      case "response.output_audio.done":
      case "response.output_audio_transcript.done": {
        const responseId = nonEmptyString(event.response_id);
        return responseId !== null && this.duplicateResponseIds.has(responseId);
      }
      default:
        return false;
    }
  }

  private rememberDuplicateResponse(responseId: string): void {
    this.duplicateResponseIds.add(responseId);
    while (this.duplicateResponseIds.size > 32) {
      const oldest = this.duplicateResponseIds.values().next();
      if (oldest.done) break;
      this.duplicateResponseIds.delete(oldest.value);
    }
  }

  /** A barge-in voids the reply that was being spoken: do not retry or replay it. */
  private abandonPendingAnnouncement(): void {
    this.pendingAnnouncement = null;
    if (this.announcementRetryTimer) {
      clearTimeout(this.announcementRetryTimer);
      this.announcementRetryTimer = null;
    }
  }

  /**
   * Sophon refuses generation overrides on `response.create`. Instructions are
   * split into a conversation item; everything else is stripped before relay.
   */
  private transformClientResponseCreate(frame: RealtimeJsonObject): string[] {
    const response = responseBodyFromEnvelope(frame);
    const outgoing: string[] = [];

    const instructionsItem = this.protocol.instructionsItem(response);
    if (instructionsItem) {
      outgoing.push(JSON.stringify({ type: "conversation.item.create", item: instructionsItem }));
    }
    outgoing.push(JSON.stringify(this.protocol.createResponse(response)));
    return outgoing;
  }

  private enqueueFrame(text: string): void {
    if (this.upstreamOpen && this.upstream?.readyState === WS_OPEN) {
      this.sendTextToUpstream(text);
      return;
    }
    if (this.pendingClientFrames.length >= MAX_PENDING_CLIENT_FRAMES) {
      this.pendingClientFrames.shift();
    }
    this.pendingClientFrames.push(text);
  }

  private sendToUpstream(frame: RealtimeJsonObject): void {
    this.enqueueFrame(JSON.stringify(frame));
  }

  private sendTextToUpstream(text: string): void {
    const upstream = this.upstream;
    if (!upstream || upstream.readyState !== WS_OPEN) return;
    try {
      upstream.send(text);
    } catch (error) {
      this.logger.warn({ err: error, companyId: this.companyId }, "voice realtime upstream send failed");
      this.failUpstream(error);
    }
  }

  private sendToClient(frame: RealtimeJsonObject): void {
    this.sendTextToClient(JSON.stringify(frame));
  }

  private sendTextToClient(text: string): void {
    if (this.client.readyState !== WS_OPEN) return;
    try {
      this.client.send(text);
    } catch (error) {
      this.logger.warn({ err: error, companyId: this.companyId }, "voice realtime client send failed");
    }
  }

  private closeFromClient(reason: string): void {
    if (!this.finalize()) return;
    this.logger.info({ companyId: this.companyId, reason }, "voice realtime session closed");
    this.closeUpstream(1000, reason);
  }

  private finalize(): boolean {
    if (this.finalized) return false;
    this.finalized = true;
    this.upstreamOpen = false;
    this.vadStream.close();
    this.clearConnectTimer();
    this.pendingClientFrames.length = 0;

    // Phase 2 state is per-connection: nothing survives the socket.
    for (const timer of this.taskPollers.values()) clearInterval(timer);
    this.taskPollers.clear();
    this.pollInFlight.clear();
    if (this.announcementRetryTimer) {
      clearTimeout(this.announcementRetryTimer);
      this.announcementRetryTimer = null;
    }
    this.clearPendingFollowUp();
    this.clearToolOutputAckTimer();
    this.clearFollowUpEmptyTimer();
    this.pendingToolOutputCallId = null;
    this.followUpAttempts = 0;
    this.followUpAwaitingAudioId = null;
    this.followUpAudioSeen = false;
    this.clearAwaitingResponse();
    this.announcementQueue.length = 0;
    this.pendingAnnouncement = null;
    this.cancelledResponseId = null;
    this.lastCompletedTurnKey = null;
    this.lastCompletedTurnAt = 0;
    this.lastDispatchAt = 0;
    this.duplicateResponseIds.clear();
    this.executedCalls.clear();
    this.announcedTaskIds.clear();
    this.inFlightCalls = 0;
    this.userTurnActive = false;
    this.wasInPlaybackWindow = false;
    this.resetPlaybackBurst();
    return true;
  }

  private closeUpstream(code = 1000, reason = "closed"): void {
    const upstream = this.upstream;
    this.upstream = null;
    if (!upstream) return;
    try {
      if (upstream.readyState === WS_OPEN) upstream.close(code, reason);
    } catch {
      upstream.terminate?.();
    }
  }

  private clearConnectTimer(): void {
    if (!this.connectTimer) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private trackState(event: RealtimeJsonObject): void {
    if (event.type === "session.updated") {
      const session = asObject(event.session);
      if (session) {
        this.state = {
          activeResponseId:
            typeof session.active_response_id === "string"
              ? session.active_response_id
              : session.active_response_id === null
                ? null
                : this.state.activeResponseId,
          turnState:
            typeof session.turn_state === "string" ? session.turn_state : this.state.turnState,
          epoch:
            typeof session.epoch === "string" || typeof session.epoch === "number"
              ? session.epoch
              : this.state.epoch,
        };
      }
      return;
    }

    if (event.type === "response.created") {
      const response = asObject(event.response);
      const id = nonEmptyString(response?.id) ?? null;
      if (id !== null) this.state.activeResponseId = id;

      // A reply may take a moment to produce its first audio frame; treat the whole
      // reply as a playback window so the gap is gated too.
      this.lastPlaybackAt = Date.now();

      // First response after we nudged is ours: remember it so its audio can be
      // attributed to the follow-up instead of an unrelated upstream response.
      if (this.followUpAttempts > 0 && this.followUpAwaitingAudioId === null && id !== null) {
        this.followUpAwaitingAudioId = id;
      }

      // The upstream can release several drafts for one turn (measured: three
      // completed responses for a single utterance). Once a turn has spoken, any
      // later response for the same turn is a duplicate unless we asked for it.
      const key = this.turnKeyOf(id);
      const now = Date.now();
      const recentlyDispatched = now - this.lastDispatchAt < 3000;
      if (
        id !== null
        && key !== null
        && key === this.lastCompletedTurnKey
        && now - this.lastCompletedTurnAt < 15_000
        && !recentlyDispatched
      ) {
        this.rememberDuplicateResponse(id);
        this.logger.info(
          { companyId: this.companyId, responseId: id, turnKey: key },
          "voice duplicate response dropped",
        );
      }

      // One log per upstream response: comparing this count with the
      // `voice speech started` count separates "one utterance split into
      // several turns" from "one turn answered several times".
      this.logger.info(
        {
          companyId: this.companyId,
          responseId: id,
          msSinceSpeechStopped: this.lastSpeechStoppedAt === null
            ? null
            : Date.now() - this.lastSpeechStoppedAt,
          lastSegmentMs: this.lastSegmentMs,
        },
        "voice response created",
      );
      // A response started on its own (or as our follow-up): no extra follow-up
      // is needed, and any pending one would only duplicate the reply.
      this.clearAwaitingResponse();
      this.clearPendingFollowUp();
      // The upstream accepted whatever was pending: the announcement landed.
      this.pendingAnnouncement = null;
      return;
    }

    if (event.type === "response.done") {
      const response = asObject(event.response);
      const responseId = nonEmptyString(response?.id) ?? null;
      const status = typeof response?.status === "string" ? response.status : null;
      this.lastResponseDoneAt = Date.now();
      this.logger.info(
        { companyId: this.companyId, responseId, status },
        "voice response done",
      );
      this.state.activeResponseId = null;
      if (responseId !== null && responseId === this.cancelledResponseId) {
        this.cancelledResponseId = null;
      }
      this.clearAwaitingResponse();
      // A duplicate never becomes the turn's baseline: the reply that already
      // spoke owns the turn.
      if (responseId !== null && this.duplicateResponseIds.delete(responseId)) {
        this.tryFlushFollowUp();
        this.flushAnnouncements();
        return;
      }
      if (status === "completed") {
        const key = this.turnKeyOf(responseId);
        if (key !== null) this.lastCompletedTurnKey = key;
        this.lastCompletedTurnAt = Date.now();
      }
      this.tryFlushFollowUp();
      this.flushAnnouncements();
    }
  }
}
