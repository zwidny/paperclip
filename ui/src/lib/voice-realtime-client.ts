/**
 * Browser client for the same-origin realtime voice relay.
 *
 * The relay (server: voice-realtime-ws.ts) speaks the OpenAI Realtime GA event
 * dialect to the browser and hides Sophon. This class owns the WebSocket, the
 * session frames, the audio frames and the reconnect loop. It has no React
 * dependency so it can be unit tested against a fake WebSocket.
 */

import { buildSameOriginWebSocketUrl } from "./websocket-url";

export type VoiceRealtimeConnectionState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "reconnecting"
  | "error"
  | "closed";

export type VoiceRealtimeToolPhase = "call";

export interface VoiceRealtimeToolEvent {
  /** e.g. spawn_task */
  name: string;
  callId: string | null;
  arguments?: string;
  phase: VoiceRealtimeToolPhase;
}

export interface VoiceRealtimeError {
  type: string;
  message: string;
  /** True when the relay closed the session because the upstream failed. */
  fatal: boolean;
}

export interface VoiceRealtimeTranscriptEvent {
  text: string;
  final: boolean;
}

export interface VoiceRealtimeStateDetail {
  error?: VoiceRealtimeError;
  reconnectAttempt?: number;
}

interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
}

export interface WebSocketConstructorLike {
  new (url: string): WebSocketLike;
}

export interface VoiceRealtimeClientOptions {
  companyId: string;
  issueId: string;
  /** Explicit relay URL; defaults to the same-origin relay path. */
  url?: string;
  /** Test seam; defaults to the global WebSocket. */
  WebSocketImpl?: WebSocketConstructorLike;
  /** Total reconnect attempts before giving up. Defaults to 3. */
  maxReconnectAttempts?: number;
  /** First retry delay. Defaults to 500 ms, doubling each attempt. */
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

type Listener<T> = (event: T) => void;

const WS_OPEN = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function defaultRelayUrl(companyId: string, issueId: string): string {
  const query = new URLSearchParams({ issueId });
  return buildSameOriginWebSocketUrl(
    `/api/companies/${encodeURIComponent(companyId)}/voice/realtime?${query.toString()}`,
  );
}

export class VoiceRealtimeClient {
  private readonly url: string;
  private readonly WebSocketImpl: WebSocketConstructorLike;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  private socket: WebSocketLike | null = null;
  private state: VoiceRealtimeConnectionState = "idle";
  private disposed = false;
  private closedByClient = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private transcriptBuffer = "";

  private readonly stateListeners = new Set<Listener<{ state: VoiceRealtimeConnectionState; detail: VoiceRealtimeStateDetail }>>();
  private readonly transcriptListeners = new Set<Listener<VoiceRealtimeTranscriptEvent>>();
  private readonly audioListeners = new Set<Listener<{ base64: string; sampleRateHz: number }>>();
  private readonly toolListeners = new Set<Listener<VoiceRealtimeToolEvent>>();
  private readonly errorListeners = new Set<Listener<VoiceRealtimeError>>();

  constructor(options: VoiceRealtimeClientOptions) {
    if (!options.companyId) throw new Error("VoiceRealtimeClient requires a companyId.");
    if (!options.issueId) throw new Error("VoiceRealtimeClient requires an issueId.");
    const SocketCtor =
      options.WebSocketImpl
      ?? ((globalThis as { WebSocket?: WebSocketConstructorLike }).WebSocket as WebSocketConstructorLike | undefined);
    if (!SocketCtor) throw new Error("WebSocket is not available in this environment.");
    this.WebSocketImpl = SocketCtor;
    this.url = options.url ?? defaultRelayUrl(options.companyId, options.issueId);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? 3);
    this.reconnectBaseDelayMs = Math.max(50, options.reconnectBaseDelayMs ?? 500);
    this.reconnectMaxDelayMs = Math.max(this.reconnectBaseDelayMs, options.reconnectMaxDelayMs ?? 4_000);
  }

  getState(): VoiceRealtimeConnectionState {
    return this.state;
  }

  getUrl(): string {
    return this.url;
  }

  getReconnectAttemptCount(): number {
    return this.reconnectAttempts;
  }

  onState(listener: Listener<{ state: VoiceRealtimeConnectionState; detail: VoiceRealtimeStateDetail }>): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onTranscript(listener: Listener<VoiceRealtimeTranscriptEvent>): () => void {
    this.transcriptListeners.add(listener);
    return () => this.transcriptListeners.delete(listener);
  }

  onAudio(listener: Listener<{ base64: string; sampleRateHz: number }>): () => void {
    this.audioListeners.add(listener);
    return () => this.audioListeners.delete(listener);
  }

  onTool(listener: Listener<VoiceRealtimeToolEvent>): () => void {
    this.toolListeners.add(listener);
    return () => this.toolListeners.delete(listener);
  }

  onError(listener: Listener<VoiceRealtimeError>): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  connect(): void {
    if (this.disposed) return;
    if (this.socket) return;
    this.closedByClient = false;
    this.openSocket();
  }

  disconnect(): void {
    this.disposed = true;
    this.closedByClient = true;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, "client closed");
      } catch {
        // already closed
      }
    }
    this.setState("closed");
  }

  /** Appends one PCM16 frame to the server's input buffer. */
  sendAudioFrame(base64: string): boolean {
    if (!base64) return false;
    return this.send({ type: "input_audio_buffer.append", audio: base64 });
  }

  /** Sends a partial or full session configuration. */
  sendSessionUpdate(session: Record<string, unknown>): boolean {
    return this.send({ type: "session.update", session });
  }

  /** Asks the model to cancel the in-flight response (barge-in). */
  cancelResponse(): boolean {
    return this.send({ type: "response.cancel" });
  }

  /** Asks the model for a new response (normally not needed under server VAD). */
  createResponse(response?: Record<string, unknown>): boolean {
    return this.send(response ? { type: "response.create", response } : { type: "response.create" });
  }

  /** Generic escape hatch; returns false while the socket is not open. */
  send(payload: Record<string, unknown>): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private openSocket(): void {
    this.setState(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");
    let socket: WebSocketLike;
    try {
      socket = new this.WebSocketImpl(this.url);
    } catch (error) {
      this.emitError({
        type: "connect_failed",
        message: error instanceof Error && error.message ? error.message : "Failed to open the voice connection.",
        fatal: false,
      });
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.reconnectAttempts = 0;
      // Stay "connecting" until the relay confirms the upstream session.
      this.setState("connecting");
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.handleMessage(event?.data);
    };
    socket.onerror = () => {
      // Browsers surface the real reason on close; do not double-report here.
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.disposed || this.closedByClient) {
        this.setState("closed");
        return;
      }
      const reason = readString(event?.reason);
      this.emitError({
        type: "connection_closed",
        message: reason ? `Voice connection closed: ${reason}` : "Voice connection closed.",
        fatal: false,
      });
      this.scheduleReconnect();
    };
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const type = readString(parsed.type);
    if (!type) return;

    switch (type) {
      case "session.created":
      case "session.updated":
        this.setState("listening");
        return;
      case "input_audio_buffer.speech_started":
      case "turn_detected":
        this.setState("listening");
        return;
      case "input_audio_buffer.speech_stopped":
        this.setState("thinking");
        return;
      case "response.created":
        this.transcriptBuffer = "";
        this.setState("thinking");
        return;
      case "response.output_audio.delta": {
        const delta = readString(parsed.delta);
        if (!delta) return;
        const sampleRateHz = readNumber(parsed.sample_rate_hz) ?? 24_000;
        for (const listener of this.audioListeners) listener({ base64: delta, sampleRateHz });
        this.setState("speaking");
        return;
      }
      case "response.output_audio_transcript.delta": {
        const delta = readString(parsed.delta);
        if (!delta) return;
        this.transcriptBuffer += delta;
        this.emitTranscript({ text: this.transcriptBuffer, final: false });
        return;
      }
      case "response.output_audio_transcript.done": {
        const finalText = readString(parsed.transcript) ?? this.transcriptBuffer;
        this.transcriptBuffer = "";
        if (finalText.trim().length > 0) this.emitTranscript({ text: finalText, final: true });
        return;
      }
      case "response.function_call_arguments.done": {
        const item = isRecord(parsed.item) ? parsed.item : null;
        const name = readString(parsed.name) ?? readString(item?.name);
        const callId = readString(parsed.call_id) ?? readString(item?.call_id);
        if (!name) return;
        this.emitTool({
          name,
          callId,
          arguments: typeof parsed.arguments === "string" ? parsed.arguments : undefined,
          phase: "call",
        });
        return;
      }
      case "response.output_item.added":
      case "response.output_item.done": {
        const item = isRecord(parsed.item) ? parsed.item : null;
        if (!item || item.type !== "function_call") return;
        const name = readString(item.name);
        if (!name) return;
        this.emitTool({
          name,
          callId: readString(item.call_id),
          arguments: typeof item.arguments === "string" ? item.arguments : undefined,
          phase: "call",
        });
        return;
      }
      case "response.done":
        this.transcriptBuffer = "";
        if (this.state !== "error") this.setState("listening");
        return;
      case "error": {
        const error = isRecord(parsed.error) ? parsed.error : null;
        const errorType = readString(error?.type) ?? "voice_error";
        const message = readString(error?.message) ?? "Voice session error.";
        const fatal = errorType.startsWith("sophon_");
        const detail: VoiceRealtimeError = { type: errorType, message, fatal };
        this.emitError(detail);
        if (fatal) this.setState("error", { error: detail });
        return;
      }
      default:
        return;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    this.clearReconnectTimer();
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      const error: VoiceRealtimeError = {
        type: "reconnect_exhausted",
        message: "Voice connection lost. Close the panel and try again.",
        fatal: true,
      };
      this.emitError(error);
      this.setState("error", { error });
      return;
    }
    this.reconnectAttempts += 1;
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** (this.reconnectAttempts - 1),
    );
    this.setState("reconnecting", { reconnectAttempt: this.reconnectAttempts });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      this.openSocket();
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(state: VoiceRealtimeConnectionState, detail: VoiceRealtimeStateDetail = {}): void {
    if (this.state === state && !detail.error && detail.reconnectAttempt === undefined) return;
    this.state = state;
    for (const listener of this.stateListeners) listener({ state, detail });
  }

  private emitTranscript(event: VoiceRealtimeTranscriptEvent): void {
    for (const listener of this.transcriptListeners) listener(event);
  }

  private emitTool(event: VoiceRealtimeToolEvent): void {
    for (const listener of this.toolListeners) listener(event);
  }

  private emitError(error: VoiceRealtimeError): void {
    for (const listener of this.errorListeners) listener(error);
  }
}
