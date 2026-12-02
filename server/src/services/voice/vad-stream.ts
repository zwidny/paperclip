/**
 * Frame-by-frame VAD for the voice uplink.
 *
 * The local streaming VAD service speaks a tiny WebSocket protocol: the relay
 * sends one 20 ms PCM16 frame (16 kHz, 640 bytes) as a binary message and the
 * service answers with `{"speech": boolean}` for that frame; its own state
 * carries across frames. The verdict decides whether the *next* frame is
 * forwarded, so the added latency is one frame (20 ms) instead of the one
 * second a buffered window costs.
 *
 * The stream fails open: before the first reply, while reconnecting, and after
 * the reconnect budget is spent, `speech` stays `true`. A broken VAD must not
 * make the microphone unusable.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws") as {
  WebSocket: {
    new (url: string): WebSocketLike;
    OPEN: number;
  };
};

const WS_OPEN = WebSocket.OPEN;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 4_000;
/** Reconnect attempts per established connection before giving up (fail open). */
const MAX_RECONNECT_ATTEMPTS = 3;

export interface VadStreamLogger {
  warn?: (obj: unknown, msg?: string) => void;
}

/** Minimal surface of a `ws` client socket (also the test seam). */
export interface WebSocketLike {
  readyState: number;
  send(data: Buffer | string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}

export interface VadStreamOptions {
  /** ws://paperclip-vad:8010; empty disables the stream. */
  url?: string | null;
  logger?: VadStreamLogger;
  /** Injected in tests. */
  createSocket?: (url: string) => WebSocketLike;
}

export class VadStream {
  private readonly url: string;
  private readonly logger: VadStreamLogger | undefined;
  private readonly createSocket: (url: string) => WebSocketLike;
  private socket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private closed = false;
  /** Latest verdict; `true` is the fail-open default. */
  private speechState = true;

  constructor(options: VadStreamOptions) {
    this.url = options.url?.trim() ?? "";
    this.logger = options.logger;
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url));
  }

  get enabled(): boolean {
    return this.url.length > 0;
  }

  /** Latest verdict; true when disabled or before the first reply (fail-open). */
  get speech(): boolean {
    return this.speechState;
  }

  connect(): void {
    if (!this.enabled || this.closed || this.socket) return;

    let socket: WebSocketLike;
    try {
      socket = this.createSocket(this.url);
    } catch (error) {
      this.logger?.warn?.({ err: error }, "voice vad stream connect failed; failing open");
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.on("open", () => {
      if (this.socket !== socket) return;
      // A connection that came up resets the budget for its own later drops.
      this.reconnectAttempts = 0;
    });
    socket.on("message", (data) => {
      if (this.socket !== socket) return;
      this.handleMessage(data);
    });
    socket.on("close", () => this.handleDisconnect(socket));
    socket.on("error", (error) => {
      this.logger?.warn?.({ err: error }, "voice vad stream socket error; failing open");
      this.handleDisconnect(socket);
    });
  }

  /** Fire-and-forget: one 20 ms frame. A dropped frame only costs one verdict. */
  send(pcm16: Int16Array): void {
    if (!this.enabled || this.closed) return;
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) return;
    try {
      socket.send(Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
    } catch (error) {
      this.logger?.warn?.({ err: error }, "voice vad stream send failed; failing open");
      this.handleDisconnect(socket);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    this.speechState = true;
    if (!socket) return;
    try {
      socket.close();
    } catch {
      // Closing an already-dead socket is not an error worth logging.
    }
  }

  private handleMessage(data: unknown): void {
    const text = decodeFrame(data);
    if (text === null) return;

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    const speech = (payload as { speech?: unknown } | null)?.speech;
    if (typeof speech === "boolean") this.speechState = speech;
  }

  private handleDisconnect(socket: WebSocketLike): void {
    // Both `error` and `close` can fire for one socket; only the first counts.
    if (this.socket !== socket) return;
    this.socket = null;
    // Fail open until the service speaks again: the relay forwards audio while
    // the verdict is unknown rather than silencing the microphone.
    this.speechState = true;
    if (this.closed) return;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.enabled || this.reconnectTimer) return;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.logger?.warn?.(
        { attempts: this.reconnectAttempts },
        "voice vad stream reconnect budget exhausted; failing open",
      );
      return;
    }
    this.reconnectAttempts += 1;
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** (this.reconnectAttempts - 1),
      RECONNECT_MAX_MS,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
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
