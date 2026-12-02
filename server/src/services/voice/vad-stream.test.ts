import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VadStream, type WebSocketLike } from "./vad-stream.js";

const OPEN = 1;
const CLOSED = 3;

/** Minimal ws-like socket: records the binary frames it is sent. */
class FakeVadSocket implements WebSocketLike {
  readyState = OPEN;
  readonly sent: Buffer[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: Buffer | string): void {
    this.sent.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  close(): void {
    this.closed = true;
    this.readyState = CLOSED;
  }

  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }
}

function pcmFrame(sample = 8000): Int16Array {
  return new Int16Array(320).fill(sample);
}

function expectedBuffer(pcm16: Int16Array): Buffer {
  return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
}

describe("vad stream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is disabled and fails open when no url is configured", () => {
    const createSocket = vi.fn(() => new FakeVadSocket());
    const stream = new VadStream({ url: "", createSocket });

    expect(stream.enabled).toBe(false);
    expect(stream.speech).toBe(true);

    stream.connect();
    stream.send(pcmFrame());

    expect(createSocket).not.toHaveBeenCalled();
  });

  it("sends a frame as the raw PCM16 bytes", () => {
    const socket = new FakeVadSocket();
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket: () => socket });
    stream.connect();
    socket.emit("open");

    const pcm16 = pcmFrame();
    stream.send(pcm16);

    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toEqual(expectedBuffer(pcm16));
  });

  it("tracks the latest speech verdict from the service", () => {
    const socket = new FakeVadSocket();
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket: () => socket });
    stream.connect();
    socket.emit("open");
    expect(stream.speech).toBe(true);

    socket.emit("message", JSON.stringify({ speech: false }));
    expect(stream.speech).toBe(false);

    socket.emit("message", JSON.stringify({ speech: true }));
    expect(stream.speech).toBe(true);
  });

  it("adopts a true owner verdict and its score", () => {
    const socket = new FakeVadSocket();
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket: () => socket });
    stream.connect();
    socket.emit("open");
    // Unknown until the service has judged a window.
    expect(stream.owner).toBeNull();
    expect(stream.score).toBeNull();

    socket.emit("message", JSON.stringify({ speech: true, owner: true, score: 0.53 }));
    expect(stream.owner).toBe(true);
    expect(stream.score).toBe(0.53);
  });

  it("adopts a false owner verdict without touching speech", () => {
    const socket = new FakeVadSocket();
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket: () => socket });
    stream.connect();
    socket.emit("open");

    socket.emit("message", JSON.stringify({ speech: true, owner: false, score: 0.12 }));
    expect(stream.speech).toBe(true);
    expect(stream.owner).toBe(false);
    expect(stream.score).toBe(0.12);
  });

  it("treats a missing or non-boolean owner as unknown", () => {
    const socket = new FakeVadSocket();
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket: () => socket });
    stream.connect();
    socket.emit("open");

    socket.emit("message", JSON.stringify({ speech: true, owner: true, score: 0.7 }));
    expect(stream.owner).toBe(true);

    // A speech-only reply (older service, or identity not ready) is "unknown",
    // not "not the owner", so the relay keeps failing open.
    socket.emit("message", JSON.stringify({ speech: true }));
    expect(stream.owner).toBeNull();
    expect(stream.score).toBeNull();

    socket.emit("message", JSON.stringify({ speech: true, owner: "yes", score: "0.9" }));
    expect(stream.owner).toBeNull();
    expect(stream.score).toBeNull();
  });

  it("fails open and reconnects with exponential backoff after a disconnect", () => {
    const sockets: FakeVadSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new FakeVadSocket();
      sockets.push(socket);
      return socket;
    });
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket });
    stream.connect();
    sockets[0]!.emit("open");
    sockets[0]!.emit("message", JSON.stringify({ speech: false }));
    expect(stream.speech).toBe(false);

    sockets[0]!.emit("close");
    expect(stream.speech).toBe(true);

    // First retry: 500 ms.
    vi.advanceTimersByTime(499);
    expect(createSocket).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(createSocket).toHaveBeenCalledTimes(2);

    // Second retry: 1 s.
    sockets[1]!.emit("close");
    vi.advanceTimersByTime(999);
    expect(createSocket).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(createSocket).toHaveBeenCalledTimes(3);

    // Third retry: 2 s, then the budget is spent.
    sockets[2]!.emit("close");
    vi.advanceTimersByTime(1_999);
    expect(createSocket).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(createSocket).toHaveBeenCalledTimes(4);

    sockets[3]!.emit("close");
    vi.advanceTimersByTime(60_000);
    expect(createSocket).toHaveBeenCalledTimes(4);
    expect(stream.speech).toBe(true);
  });

  it("does not reconnect after close()", () => {
    const sockets: FakeVadSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new FakeVadSocket();
      sockets.push(socket);
      return socket;
    });
    const stream = new VadStream({ url: "ws://paperclip-vad:8010", createSocket });
    stream.connect();
    sockets[0]!.emit("open");

    stream.close();

    expect(sockets[0]!.closed).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(createSocket).toHaveBeenCalledTimes(1);
    expect(stream.speech).toBe(true);
  });
});
