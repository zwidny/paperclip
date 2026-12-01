/**
 * Server-side orchestration for one browser <-> Sophon Realtime voice session.
 *
 * Phase 1 relays frames verbatim in both directions, applies the Sophon
 * protocol deviations (see `sophon-protocol.ts`), and keeps a small amount of
 * session state for Phase 2 tool dispatch. No audio is persisted.
 */

import { createRequire } from "node:module";
import { logger as serverLogger } from "../../middleware/logger.js";
import {
  buildSophonSessionUpdate,
  createSophonProtocol,
  DEFAULT_SOPHON_REALTIME_MODEL,
  DEFAULT_SOPHON_REALTIME_URL,
  DEFAULT_VOICE_REALTIME_INSTRUCTIONS,
  DEFAULT_VOICE_REALTIME_VOICE,
  responseBodyFromEnvelope,
  type RealtimeJsonObject,
} from "./sophon-protocol.js";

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

export interface VoiceRealtimeLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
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
  /** Company the authorized socket belongs to; recorded for logs / Phase 2. */
  companyId: string;
  client: VoiceRealtimeClientSocket;
  sophonUrl?: string;
  model?: string;
  voice?: string;
  instructions?: string;
  /** Credential the relay presents upstream. Sophon accepts any local-only value. */
  apiKey?: string;
  connectTimeoutMs?: number;
  logger?: VoiceRealtimeLogger;
  /** Test seam: replaces the real `ws` client. */
  createUpstream?: (url: string, headers: Record<string, string>) => VoiceRealtimeUpstreamSocket;
}

function asObject(value: unknown): RealtimeJsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RealtimeJsonObject)
    : null;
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
  private readonly sophonUrl: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly instructions: string;
  private readonly apiKey: string;
  private readonly connectTimeoutMs: number;
  private readonly logger: VoiceRealtimeLogger;
  private readonly createUpstream: (url: string, headers: Record<string, string>) => VoiceRealtimeUpstreamSocket;

  private readonly protocol = createSophonProtocol();
  private readonly pendingClientFrames: string[] = [];
  private upstream: VoiceRealtimeUpstreamSocket | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private upstreamOpen = false;
  private finalized = false;
  private started = false;
  private state: VoiceRealtimeSessionState = {
    activeResponseId: null,
    turnState: null,
    epoch: null,
  };

  constructor(options: VoiceRealtimeSessionOptions) {
    this.client = options.client;
    this.companyId = options.companyId;
    this.sophonUrl = options.sophonUrl?.trim() || DEFAULT_SOPHON_REALTIME_URL;
    this.model = options.model?.trim() || DEFAULT_SOPHON_REALTIME_MODEL;
    this.voice = options.voice?.trim() || DEFAULT_VOICE_REALTIME_VOICE;
    this.instructions = options.instructions?.trim() || DEFAULT_VOICE_REALTIME_INSTRUCTIONS;
    this.apiKey = options.apiKey?.trim() || "local-only";
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.logger = options.logger ?? serverLogger;
    this.createUpstream = options.createUpstream ?? ((url, headers) => new WebSocket(url, { headers }));
  }

  getState(): VoiceRealtimeSessionState {
    return { ...this.state };
  }

  start(): void {
    if (this.started || this.finalized) return;
    this.started = true;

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
      buildSophonSessionUpdate({ instructions: this.instructions, voice: this.voice }),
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
    this.trackState(normalized);
    this.sendToClient(normalized);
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

    this.enqueueFrame(text);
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
    this.clearConnectTimer();
    this.pendingClientFrames.length = 0;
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
      if (typeof response?.id === "string") this.state.activeResponseId = response.id;
      return;
    }

    if (event.type === "response.done") {
      this.state.activeResponseId = null;
    }
  }
}
