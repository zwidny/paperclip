import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VoiceRealtimeSession,
  buildVoiceAnnouncementText,
  type VoiceRealtimeClientSocket,
  type VoiceRealtimeUpstreamSocket,
} from "./realtime-session.js";
import type { VoiceTaskBridge, VoiceTaskStatusResult } from "./voice-task-bridge.js";
import { VadStream, type WebSocketLike } from "./vad-stream.js";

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

/** Minimal ws-like VAD socket: records binary frames and replays events. */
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
    this.readyState = 3;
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
      commentId: "comment-1",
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
  logger?: { info: () => void; warn: (...args: unknown[]) => void; error: () => void };
  vadStream?: VadStream;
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
    logger: options.logger ?? silentLogger,
    vadStream: options.vadStream,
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

/** Emits the upstream event that commits a tool result as a conversation item. */
function acknowledgeFunctionCallOutput(socket: FakeSocket, callId: string): void {
  sendUpstream(socket, {
    type: "conversation.item.created",
    item: { type: "function_call_output", call_id: callId },
  });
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

describe("realtime session input normalization", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("converts browser PCM16 appends to normalized 16 kHz f32le", () => {
    const { client, upstream, session } = startSession();

    const pcm16 = Buffer.from([0xff, 0x7f]).toString("base64");
    client.emit("message", JSON.stringify({ type: "input_audio_buffer.append", audio: pcm16 }));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const frame = appends[0]!;
    expect(frame.format).toBe("pcm_f32le");
    expect(frame.sample_rate_hz).toBe(16000);

    const bytes = Buffer.from(String(frame.audio), "base64");
    expect(bytes.length).toBe(4);
    expect(bytes.readFloatLE(0)).toBeCloseTo(0.9999, 3);
    session.dispose();
  });

  it("leaves an already normalized f32le append untouched", () => {
    const { client, upstream, session } = startSession();

    const audio = Buffer.from([0x00, 0x00, 0x80, 0x3f]).toString("base64");
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio,
      format: "pcm_f32le",
      sample_rate_hz: 16000,
    }));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    expect(appends[0]!.audio).toBe(audio);
    expect(appends[0]!.format).toBe("pcm_f32le");
    expect(appends[0]!.sample_rate_hz).toBe(16000);
    session.dispose();
  });

  it("passes non-append frames through unchanged", () => {
    const { client, upstream, session } = startSession();

    client.emit("message", JSON.stringify({ type: "session.update", session: { turn_state: "idle" } }));

    const updates = upstream.framesOfType("session.update");
    // The relay's own session.update is first; the client frame follows verbatim.
    expect(updates[updates.length - 1]).toEqual({
      type: "session.update",
      session: { turn_state: "idle" },
    });
    session.dispose();
  });

  it("converts and warns when the append declares a non-16 kHz rate", () => {
    const warns: unknown[] = [];
    const { client, upstream, session } = startSession({
      logger: { info: () => {}, warn: (obj) => { warns.push(obj); }, error: () => {} },
    });

    const audio = Buffer.from([0x00, 0x00]).toString("base64");
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio,
      sample_rate_hz: 24000,
    }));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    expect(appends[0]!.format).toBe("pcm_f32le");
    expect(appends[0]!.sample_rate_hz).toBe(16000);
    expect(warns.some((entry) => JSON.stringify(entry).includes("24000"))).toBe(true);
    session.dispose();
  });
});

describe("realtime session frame VAD", () => {
  const savedVadUrl = process.env.PAPERCLIP_VOICE_VAD_STREAM_URL;
  const savedGate = process.env.PAPERCLIP_VOICE_NOISE_GATE;
  const savedGain = process.env.PAPERCLIP_VOICE_INPUT_GAIN;
  const savedEcho = process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS;

  beforeEach(() => {
    vi.useFakeTimers();
    // Isolate the VAD verdict from gain, noise gate and echo suppression.
    delete process.env.PAPERCLIP_VOICE_VAD_STREAM_URL;
    process.env.PAPERCLIP_VOICE_NOISE_GATE = "0";
    process.env.PAPERCLIP_VOICE_INPUT_GAIN = "1";
    process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS = "off";
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv("PAPERCLIP_VOICE_VAD_STREAM_URL", savedVadUrl);
    restoreEnv("PAPERCLIP_VOICE_NOISE_GATE", savedGate);
    restoreEnv("PAPERCLIP_VOICE_INPUT_GAIN", savedGain);
    restoreEnv("PAPERCLIP_VOICE_ECHO_SUPPRESS", savedEcho);
  });

  function startVadSession(): {
    vadSocket: FakeVadSocket;
    client: FakeSocket;
    upstream: FakeSocket;
    session: VoiceRealtimeSession;
  } {
    const vadSocket = new FakeVadSocket();
    const vadStream = new VadStream({
      url: "ws://paperclip-vad:8010",
      logger: silentLogger,
      createSocket: () => vadSocket,
    });
    const { client, upstream, session } = startSession({ vadStream });
    vadSocket.emit("open");
    return { vadSocket, client, upstream, session };
  }

  /** Assistant playback opens the window in which identity can silence a frame. */
  function enterPlaybackWindow(upstream: FakeSocket): void {
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      delta: encodePcm16(new Int16Array(320).fill(0)),
      sample_rate_hz: 24_000,
    });
  }

  function appendSpeech(client: FakeSocket): Int16Array {
    const pcm = new Int16Array(320).fill(8000);
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));
    return pcm;
  }

  it("sends the frame to the VAD service and zeroes it when speech is false", () => {
    const { vadSocket, client, upstream, session } = startVadSession();
    vadSocket.emit("message", JSON.stringify({ speech: false }));

    const pcm = new Int16Array(320).fill(8000);
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));

    expect(vadSocket.sent).toHaveLength(1);
    expect(vadSocket.sent[0]).toEqual(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(forwarded).toHaveLength(320);
    expect(Array.from(forwarded).every((sample) => sample === 0)).toBe(true);
    session.dispose();
  });

  it("forwards the frame unchanged when the VAD reports speech", () => {
    const { vadSocket, client, upstream, session } = startVadSession();
    vadSocket.emit("message", JSON.stringify({ speech: true }));

    const pcm = new Int16Array(320).fill(8000);
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded)).toEqual(Array.from(pcm, (sample) => sample / 32768));
    session.dispose();
  });

  it("keeps forwarding unchanged when no VAD stream url is configured", () => {
    const { client, upstream, session } = startSession();

    const pcm = new Int16Array(320).fill(8000);
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded)).toEqual(Array.from(pcm, (sample) => sample / 32768));
    session.dispose();
  });

  it("silences a speech frame during playback when the voice is not the owner", () => {
    const { vadSocket, client, upstream, session } = startVadSession();
    enterPlaybackWindow(upstream);
    vadSocket.emit("message", JSON.stringify({ speech: true, owner: false, score: 0.1 }));

    appendSpeech(client);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded).every((sample) => sample === 0)).toBe(true);
    session.dispose();
  });

  it("forwards a speech frame during playback when the owner is unknown", () => {
    const { vadSocket, client, upstream, session } = startVadSession();
    enterPlaybackWindow(upstream);
    // Identity not judged yet: null must fail open, otherwise the first 1.5 s of
    // every call could never barge in.
    vadSocket.emit("message", JSON.stringify({ speech: true, owner: null, score: null }));

    const pcm = appendSpeech(client);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded)).toEqual(Array.from(pcm, (sample) => sample / 32768));
    session.dispose();
  });

  it("forwards a non-owner speech frame outside playback, where identity does not apply", () => {
    const { vadSocket, client, upstream, session } = startVadSession();
    vadSocket.emit("message", JSON.stringify({ speech: true, owner: false, score: 0.1 }));

    const pcm = appendSpeech(client);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded)).toEqual(Array.from(pcm, (sample) => sample / 32768));
    session.dispose();
  });

  it("silences non-speech in every period even when the voice is the owner", () => {
    const { vadSocket, client, upstream, session } = startVadSession();
    enterPlaybackWindow(upstream);
    vadSocket.emit("message", JSON.stringify({ speech: false, owner: true, score: 0.8 }));

    appendSpeech(client);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded).every((sample) => sample === 0)).toBe(true);

    // Same verdict outside playback: speech still governs and silences it.
    vi.advanceTimersByTime(600);
    appendSpeech(client);

    const after = upstream.framesOfType("input_audio_buffer.append");
    expect(after).toHaveLength(2);
    const forwardedAfter = decodeF32le(String(after[1]!.audio));
    expect(Array.from(forwardedAfter).every((sample) => sample === 0)).toBe(true);
    session.dispose();
  });
});

describe("realtime session uplink noise gate", () => {
  const savedGate = process.env.PAPERCLIP_VOICE_NOISE_GATE;
  const savedGateRms = process.env.PAPERCLIP_VOICE_NOISE_GATE_RMS;
  const savedGain = process.env.PAPERCLIP_VOICE_INPUT_GAIN;

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.PAPERCLIP_VOICE_NOISE_GATE;
    delete process.env.PAPERCLIP_VOICE_NOISE_GATE_RMS;
    // Gain is covered by its own block; with 1.0 the sample-level assertions
    // below describe the gate alone instead of the gate plus a 1.8x scale.
    process.env.PAPERCLIP_VOICE_INPUT_GAIN = "1";
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv("PAPERCLIP_VOICE_NOISE_GATE", savedGate);
    restoreEnv("PAPERCLIP_VOICE_NOISE_GATE_RMS", savedGateRms);
    restoreEnv("PAPERCLIP_VOICE_INPUT_GAIN", savedGain);
  });

  function appendPcm16(client: FakeSocket, pcm: Int16Array): void {
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));
  }

  it("zeroes a low-energy frame before forwarding it upstream", () => {
    const { client, upstream, session } = startSession();

    appendPcm16(client, new Int16Array(320).fill(20));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    expect(appends[0]!.format).toBe("pcm_f32le");
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(forwarded).toHaveLength(320);
    expect(Array.from(forwarded).every((sample) => sample === 0)).toBe(true);
    session.dispose();
  });

  it("forwards a normal speech-level frame sample for sample", () => {
    const { client, upstream, session } = startSession();

    appendPcm16(client, new Int16Array(320).fill(8000));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(forwarded).toHaveLength(320);
    expect(Array.from(forwarded).every((sample) => sample === 8000 / 32768)).toBe(true);
    session.dispose();
  });

  it("forwards low-energy frames unchanged when the gate is disabled", () => {
    process.env.PAPERCLIP_VOICE_NOISE_GATE = "0";
    const { client, upstream, session } = startSession();

    const pcm = new Int16Array(320).fill(20);
    appendPcm16(client, pcm);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const forwarded = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(forwarded)).toEqual(Array.from(pcm, (sample) => sample / 32768));
    session.dispose();
  });

  it("reports gated and total frame counts on speech_stopped", () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { client, upstream, session } = startSession({ logger });

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    for (let index = 0; index < 5; index += 1) appendPcm16(client, new Int16Array(320).fill(20));
    for (let index = 0; index < 3; index += 1) appendPcm16(client, new Int16Array(320).fill(8000));
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });

    const call = logger.info.mock.calls.find((entry: unknown[]) => entry[1] === "voice speech stopped");
    expect(call).toBeDefined();
    expect(call![0]).toMatchObject({ frames: 8, gatedFrames: 5, gateTotal: 8 });
    session.dispose();
  });
});

describe("realtime session uplink input gain", () => {
  const savedGain = process.env.PAPERCLIP_VOICE_INPUT_GAIN;

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.PAPERCLIP_VOICE_INPUT_GAIN;
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv("PAPERCLIP_VOICE_INPUT_GAIN", savedGain);
  });

  function appendPcm16(client: FakeSocket, pcm: Int16Array): void {
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));
  }

  function forwardedSamples(upstream: FakeSocket, index = 0): number[] {
    const appends = upstream.framesOfType("input_audio_buffer.append");
    return Array.from(decodeF32le(String(appends[index]!.audio)));
  }

  it("applies the default 3x gain and clears the noise gate", () => {
    const { client, upstream, session } = startSession();

    // Raw RMS ≈ 0.0092 (typical of a laptop mic). Gained: round(300 * 3) = 900,
    // RMS ≈ 0.0275 > 0.006.
    appendPcm16(client, new Int16Array(320).fill(300));

    const forwarded = forwardedSamples(upstream);
    expect(forwarded).toHaveLength(320);
    expect(forwarded.every((sample) => sample === 900 / 32768)).toBe(true);
    session.dispose();
  });

  it("leaves samples untouched when the gain is 1", () => {
    process.env.PAPERCLIP_VOICE_INPUT_GAIN = "1";
    const { client, upstream, session } = startSession();

    appendPcm16(client, new Int16Array(320).fill(300));

    const forwarded = forwardedSamples(upstream);
    expect(forwarded).toHaveLength(320);
    expect(forwarded.every((sample) => sample === 300 / 32768)).toBe(true);
    session.dispose();
  });

  it("clamps a gained frame at the PCM16 range instead of wrapping", () => {
    const { client, upstream, session } = startSession();

    appendPcm16(client, new Int16Array(320).fill(30_000));
    appendPcm16(client, new Int16Array(320).fill(-30_000));

    const positive = forwardedSamples(upstream, 0);
    const negative = forwardedSamples(upstream, 1);
    expect(positive.every((sample) => sample === 32767 / 32768)).toBe(true);
    expect(negative.every((sample) => sample === -32768 / 32768)).toBe(true);
    session.dispose();
  });

  it("still gates the room floor after gain", () => {
    const { client, upstream, session } = startSession();

    // Raw RMS ≈ 0.0019; gained RMS ≈ 0.0056, still below the 0.006 gate.
    appendPcm16(client, new Int16Array(320).fill(60));

    const forwarded = forwardedSamples(upstream);
    expect(forwarded).toHaveLength(320);
    expect(forwarded.every((sample) => sample === 0)).toBe(true);
    session.dispose();
  });

  it("falls back to the default gain for an invalid or non-positive value", () => {
    for (const raw of ["not-a-number", "0", "-2"]) {
      process.env.PAPERCLIP_VOICE_INPUT_GAIN = raw;
      const { client, upstream, session } = startSession();

      appendPcm16(client, new Int16Array(320).fill(300));

      const forwarded = forwardedSamples(upstream);
      expect(forwarded.every((sample) => sample === 900 / 32768)).toBe(true);
      session.dispose();
    }
  });
});

describe("realtime session playback-window noise gate", () => {
  const savedEcho = process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS;
  const savedGateRms = process.env.PAPERCLIP_VOICE_NOISE_GATE_RMS;
  const savedPlaybackRms = process.env.PAPERCLIP_VOICE_NOISE_GATE_PLAYBACK_RMS;
  const savedGain = process.env.PAPERCLIP_VOICE_INPUT_GAIN;

  beforeEach(() => {
    vi.useFakeTimers();
    // Isolate the gate: the echo suppressor is covered by its own block.
    process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS = "off";
    delete process.env.PAPERCLIP_VOICE_NOISE_GATE_RMS;
    delete process.env.PAPERCLIP_VOICE_NOISE_GATE_PLAYBACK_RMS;
    // Gain is covered by its own block; keeping it at 1.0 means the levels in
    // this block are the levels the gate actually compares against.
    process.env.PAPERCLIP_VOICE_INPUT_GAIN = "1";
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv("PAPERCLIP_VOICE_ECHO_SUPPRESS", savedEcho);
    restoreEnv("PAPERCLIP_VOICE_NOISE_GATE_RMS", savedGateRms);
    restoreEnv("PAPERCLIP_VOICE_NOISE_GATE_PLAYBACK_RMS", savedPlaybackRms);
    restoreEnv("PAPERCLIP_VOICE_INPUT_GAIN", savedGain);
  });

  function appendPcm16(client: FakeSocket, pcm: Int16Array): void {
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(pcm),
    }));
  }

  /** Emits assistant playback audio, which opens the elevated gate window. */
  function playClip(upstream: FakeSocket): void {
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      delta: encodePcm16(new Int16Array(2_400).fill(1_200)),
      sample_rate_hz: 24_000,
    });
  }

  it("gates below-floor frames during playback and forwards them after the window", () => {
    const { client, upstream, session } = startSession();
    playClip(upstream);

    // RMS ≈ 0.009: above the idle gate (0.006) but below the playback gate
    // (0.010), so it is rejected as leakage while the window is open.
    const leakage = new Int16Array(320).fill(300);
    appendPcm16(client, leakage);

    let appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    const gated = decodeF32le(String(appends[0]!.audio));
    expect(Array.from(gated).every((sample) => sample === 0)).toBe(true);

    // 600 ms > the 500 ms playback window: the same frame is now forwarded.
    vi.advanceTimersByTime(600);
    appendPcm16(client, leakage);

    appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(2);
    expect(Array.from(decodeF32le(String(appends[1]!.audio)))).toEqual(
      Array.from(leakage, (sample) => sample / 32768),
    );
    session.dispose();
  });

  it("forwards normal speech above the playback floor once it lasts 400 ms", () => {
    const { client, upstream, session } = startSession();
    playClip(upstream);

    // RMS ≈ 0.015: the level that the old 0.02 playback gate zeroed in the
    // field (74% of a user's frames). It is above 0.010, so it is confirmed
    // after 400 ms (20 frames) and then passes.
    const speech = new Int16Array(320).fill(490);
    for (let index = 0; index < 20; index += 1) appendPcm16(client, speech);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(20);
    for (let index = 0; index < 19; index += 1) {
      expect(Array.from(decodeF32le(String(appends[index]!.audio))).every((sample) => sample === 0))
        .toBe(true);
    }
    const merged = decodeF32le(String(appends[19]!.audio));
    expect(merged).toHaveLength(6_400);
    expect(Array.from(merged)).toEqual(
      Array.from({ length: 20 }, () => Array.from(speech, (sample) => sample / 32768)).flat(),
    );
    session.dispose();
  });

  it("keeps the playback gate through 500 ms and releases it afterwards", () => {
    const { client, upstream, session } = startSession();
    playClip(upstream);

    // RMS ≈ 0.009 stays gated inside the window.
    const leakage = new Int16Array(320).fill(300);
    vi.advanceTimersByTime(400);
    appendPcm16(client, leakage);

    let appends = upstream.framesOfType("input_audio_buffer.append");
    expect(Array.from(decodeF32le(String(appends[0]!.audio))).every((sample) => sample === 0))
      .toBe(true);

    // Past the 500 ms window the same frame is forwarded.
    vi.advanceTimersByTime(200);
    appendPcm16(client, leakage);

    appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(2);
    expect(Array.from(decodeF32le(String(appends[1]!.audio)))).toEqual(
      Array.from(leakage, (sample) => sample / 32768),
    );
    session.dispose();
  });

  it("still forwards a close-talk barge-in during playback once confirmed", () => {
    const { client, upstream, session } = startSession();
    playClip(upstream);

    // RMS ≈ 0.2: a real interruption must reach the upstream — after the
    // 400 ms confirmation, as one merged frame.
    const bargeIn = new Int16Array(320).fill(6_500);
    for (let index = 0; index < 20; index += 1) appendPcm16(client, bargeIn);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(20);
    const merged = decodeF32le(String(appends[19]!.audio));
    expect(merged).toHaveLength(6_400);
    expect(Array.from(merged)).toEqual(
      Array.from({ length: 20 }, () => Array.from(bargeIn, (sample) => sample / 32768)).flat(),
    );
    session.dispose();
  });

  it("drops a short playback-window transient instead of forwarding it", () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { client, upstream, session } = startSession({ logger });
    playClip(upstream);

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    // 3 x 20 ms = 60 ms of loud audio: far below the 400 ms confirmation, so
    // it is treated as a mouse/step transient.
    for (let index = 0; index < 3; index += 1) appendPcm16(client, new Int16Array(320).fill(6_500));
    appendPcm16(client, new Int16Array(320).fill(20));
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(4);
    for (const frame of appends) {
      expect(Array.from(decodeF32le(String(frame.audio))).every((sample) => sample === 0))
        .toBe(true);
    }
    const stop = logger.info.mock.calls.find(
      (entry: unknown[]) => entry[1] === "voice speech stopped",
    );
    expect(stop![0]).toMatchObject({ burstDroppedFrames: 3 });
    session.dispose();
  });

  it("forwards every frame after a 400 ms burst is confirmed", () => {
    const { client, upstream, session } = startSession();
    playClip(upstream);

    const speech = new Int16Array(320).fill(6_500);
    for (let index = 0; index < 22; index += 1) appendPcm16(client, speech);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(22);
    for (let index = 0; index < 19; index += 1) {
      expect(Array.from(decodeF32le(String(appends[index]!.audio))).every((sample) => sample === 0))
        .toBe(true);
    }
    expect(decodeF32le(String(appends[19]!.audio))).toHaveLength(6_400);
    for (let index = 20; index < 22; index += 1) {
      expect(Array.from(decodeF32le(String(appends[index]!.audio)))).toEqual(
        Array.from(speech, (sample) => sample / 32768),
      );
    }
    session.dispose();
  });

  it("releases a confirmed burst after 10 quiet frames", () => {
    const { client, upstream, session } = startSession();
    playClip(upstream);

    const speech = new Int16Array(320).fill(6_500);
    for (let index = 0; index < 20; index += 1) appendPcm16(client, speech);
    // 10 quiet frames end the confirmed burst.
    for (let index = 0; index < 10; index += 1) appendPcm16(client, new Int16Array(320).fill(20));
    // A new short transient must be dropped again, proving the release reset
    // the latch rather than keeping it open.
    for (let index = 0; index < 3; index += 1) appendPcm16(client, speech);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(33);
    for (let index = 30; index < 33; index += 1) {
      expect(Array.from(decodeF32le(String(appends[index]!.audio))).every((sample) => sample === 0))
        .toBe(true);
    }
    session.dispose();
  });

  it("forwards short loud frames unchanged outside a playback window", () => {
    const { client, upstream, session } = startSession();

    const speech = new Int16Array(320).fill(6_500);
    for (let index = 0; index < 3; index += 1) appendPcm16(client, speech);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(3);
    for (const frame of appends) {
      expect(Array.from(decodeF32le(String(frame.audio)))).toEqual(
        Array.from(speech, (sample) => sample / 32768),
      );
    }
    session.dispose();
  });

  it("keeps the idle threshold outside any playback window", () => {
    const { client, upstream, session } = startSession();

    // RMS ≈ 0.005 → gated at the idle threshold.
    appendPcm16(client, new Int16Array(320).fill(164));
    // RMS ≈ 0.012 → above the idle threshold; no playback window is open, so
    // the idle gate applies and the frame is forwarded.
    appendPcm16(client, new Int16Array(320).fill(393));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(2);
    expect(Array.from(decodeF32le(String(appends[0]!.audio))).every((sample) => sample === 0))
      .toBe(true);
    expect(Array.from(decodeF32le(String(appends[1]!.audio))).every((sample) => sample === 393 / 32768))
      .toBe(true);
    session.dispose();
  });

  it("counts gatedPlaybackFrames per segment and reports it on speech_stopped", () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { client, upstream, session } = startSession({ logger });

    // First segment: two frames below the playback floor are gated.
    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    playClip(upstream);
    appendPcm16(client, new Int16Array(320).fill(300));
    appendPcm16(client, new Int16Array(320).fill(300));
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });

    const stops = logger.info.mock.calls.filter(
      (entry: unknown[]) => entry[1] === "voice speech stopped",
    );
    expect(stops).toHaveLength(1);
    expect(stops[0]![0]).toMatchObject({ frames: 2, gatedFrames: 2, gatedPlaybackFrames: 2 });

    // Second segment starts from zero: one gated frame, not three.
    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    appendPcm16(client, new Int16Array(320).fill(300));
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });
    const stopsAfter = logger.info.mock.calls.filter(
      (entry: unknown[]) => entry[1] === "voice speech stopped",
    );
    expect(stopsAfter[1]![0]).toMatchObject({ gatedPlaybackFrames: 1 });
    session.dispose();
  });
});

describe("realtime session turn diagnostics", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function recordingLogger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  function infoCall(
    logger: ReturnType<typeof recordingLogger>,
    message: string,
  ): { obj: Frame; msg: string } | undefined {
    const call = logger.info.mock.calls.find(
      (entry: unknown[]) => entry[1] === message,
    );
    return call ? { obj: call[0] as Frame, msg: String(call[1]) } : undefined;
  }

  const appendedAudio = Buffer.from([0x00, 0x00]).toString("base64");

  function appendFrame(client: FakeSocket): void {
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: appendedAudio,
    }));
  }

  it("logs voice speech started with the current turn state", () => {
    const logger = recordingLogger();
    const { upstream, session } = startSession({ logger });

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });

    const entry = infoCall(logger, "voice speech started");
    expect(entry).toBeDefined();
    expect(entry!.obj).toMatchObject({
      companyId: "company-1",
      activeResponseId: null,
      turnState: null,
      msSinceLastResponseDone: null,
    });
    session.dispose();
  });

  it("logs the segment length as 20 ms per uplink append frame", () => {
    const logger = recordingLogger();
    const { client, upstream, session } = startSession({ logger });

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    for (let index = 0; index < 50; index += 1) appendFrame(client);
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });

    const entry = infoCall(logger, "voice speech stopped");
    expect(entry).toBeDefined();
    expect(entry!.obj).toMatchObject({ segmentMs: 1000, frames: 50 });
    session.dispose();
  });

  it("logs how long after speech_stopped a response was created", async () => {
    const logger = recordingLogger();
    const { client, upstream, session } = startSession({ logger });

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    for (let index = 0; index < 10; index += 1) appendFrame(client);
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });
    await vi.advanceTimersByTimeAsync(300);
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });

    const entry = infoCall(logger, "voice response created");
    expect(entry).toBeDefined();
    expect(entry!.obj).toMatchObject({
      companyId: "company-1",
      responseId: "resp-1",
      msSinceSpeechStopped: 300,
      lastSegmentMs: 200,
    });
    expect(typeof entry!.obj.msSinceSpeechStopped).toBe("number");
    session.dispose();
  });

  it("logs voice response done with the upstream status", () => {
    const logger = recordingLogger();
    const { upstream, session } = startSession({ logger });

    sendUpstream(upstream, {
      type: "response.done",
      response: { id: "resp-1", status: "completed" },
    });

    const entry = infoCall(logger, "voice response done");
    expect(entry).toBeDefined();
    expect(entry!.obj).toMatchObject({
      companyId: "company-1",
      responseId: "resp-1",
      status: "completed",
    });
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

  it("executes the tool, returns a function_call_output, and requests one follow-up response", async () => {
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

    // The upstream may answer the tool result on its own, so the relay waits
    // for the upstream to acknowledge the item before observing at all.
    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(599);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    await tick(1);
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
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(600);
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

describe("realtime session follow-up window", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for the active response to finish before requesting the follow-up", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });

    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(400);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // Exactly one nudge, even after more time passes.
    await tick(2_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("waits for the user to stop speaking", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });

    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(400);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("drops the follow-up when the window never opens", async () => {
    const warns: unknown[] = [];
    const { upstream, session } = startSession({
      logger: { info: () => {}, warn: (obj) => { warns.push(obj); }, error: () => {} },
    });

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");

    await tick(4_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    // Budget is measured from `requestFollowUp` (the acknowledgement), so it
    // already includes the 600 ms observation period. Past the 5s cap the
    // follow-up is dropped, not sent later.
    await tick(1_500);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    expect(warns.some((entry) => JSON.stringify(entry).includes("waitedMs"))).toBe(true);

    // The pending follow-up is gone: finishing the stale response does not revive it.
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick(1_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    session.dispose();
  });

  it("merges several tool results in one turn into one follow-up response", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    await emitFunctionCall(upstream, {
      callId: "call_2",
      name: "get_task_status",
      args: { taskId: "run-2" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_2");

    await tick(400);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("does not retry a follow-up after the session is disposed", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    session.dispose();
    await tick(2_000);

    expect(upstream.framesOfType("response.create")).toHaveLength(0);
  });

  it("drops a pending follow-up when the upstream starts its own response", async () => {
    const { upstream, session } = startSession();

    // A user turn keeps the follow-up pending instead of flushing it.
    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    // The upstream starts a response on its own; that response owns the turn.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-auto" } });
    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-auto" } });
    await tick(400);

    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    session.dispose();
  });

  it("dispatches only the follow-up when a follow-up and an announcement share a window", async () => {
    const fixture = startSession();
    const { upstream, session } = fixture;

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    fixture.bridge.getTaskStatus.mockResolvedValue({
      taskId: "run-1",
      state: "succeeded",
      summary: "三条任务",
      title: "今日任务",
      approvalId: null,
    });
    await tick(12);
    expect(session.getPendingAnnouncementCount()).toBe(1);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    // One window opens: the follow-up wins, the announcement waits.
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);
    expect(session.getPendingAnnouncementCount()).toBe(1);

    // The follow-up response finishes: the announcement gets the next window.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-2" } });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-2" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(2);
    expect(upstream.itemsOfKind("message")).toHaveLength(1);
    session.dispose();
  });

  it("suppresses a second speak request until the dispatch timeout elapses", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // A second result wants to speak while our first dispatch is unacknowledged.
    await emitFunctionCall(upstream, {
      callId: "call_2",
      name: "get_task_status",
      args: { taskId: "run-2" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_2");
    await tick(1_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // Past the 2s guard the window opens again even without a response event.
    await tick(1_200);
    expect(upstream.framesOfType("response.create")).toHaveLength(2);
    session.dispose();
  });

  it("clears the dispatch gate as soon as the upstream creates a response", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // The upstream acknowledges the dispatch; the gate clears immediately.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-2" } });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-2" } });
    await emitFunctionCall(upstream, {
      callId: "call_2",
      name: "get_task_status",
      args: { taskId: "run-2" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_2");

    // Still inside the observe window: no nudge yet.
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // No 2s dispatch-gate wait: response.created already cleared the gate, so the
    // follow-up goes out as soon as the observation from the ack ends.
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(2);
    session.dispose();
  });

  it("waits for the upstream to acknowledge the tool output before nudging", async () => {
    const { upstream, session } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });

    // The item was sent, but the upstream has not committed it yet: no nudge,
    // even once the short observation period would have elapsed.
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(599);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    await tick(1);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("falls back to the long observation when the acknowledgement never arrives", async () => {
    const { upstream, session } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });

    // No ack: after the 3s ack timeout the relay arms the longer observation.
    await tick(3_100);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    // It is the 2600 ms fallback, not the 600 ms ack observation: still silent.
    await tick(2_400);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    await tick(200);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("does not nudge when the upstream starts its own response during the observe window", async () => {
    const { upstream, session } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");

    // auto_response wins while we are still observing: the follow-up is voided.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-auto" } });
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    // And finishing that reply does not revive the dropped nudge.
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-auto" } });
    await tick(400);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);
    session.dispose();
  });

  it("waits for the window to open when it is still closed after the observe period", async () => {
    const { upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");

    // The observe period ends with the response still active: stay silent.
    await tick(700);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("merges several tool results into one follow-up", async () => {
    const { upstream, session } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    await emitFunctionCall(upstream, {
      callId: "call_2",
      name: "get_task_status",
      args: { taskId: "run-2" },
    });

    // A stale ack for the first result must not start the observe cycle.
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(0);

    // The second result is the one the upstream committed: one single nudge.
    acknowledgeFunctionCallOutput(upstream, "call_2");
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    await tick(2_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });

  it("never nudges when the session is disposed during the observe window", async () => {
    const { upstream, session } = startSession();

    // The window is open the whole time: only the timer cleanup can stop the nudge.
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    session.dispose();
    await tick(2_000);

    expect(upstream.framesOfType("response.create")).toHaveLength(0);
  });

  it("nudges again when the follow-up produced no audio", async () => {
    const { upstream, session } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // The upstream answers, but completes the response without any audio: the
    // empty reply the field log showed. It is retried once.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-empty" } });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-empty" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // The empty-reply timeout, then the observe period before the second nudge.
    await tick(2_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(2);
    session.dispose();
  });

  it("does not retry after the follow-up produced audio", async () => {
    const { upstream, session } = startSession();

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "get_task_status",
      args: { taskId: "run-1" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-live" } });
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      response_id: "resp-live",
      delta: Buffer.from([0x00, 0x00]).toString("base64"),
      sample_rate_hz: 24_000,
    });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-live" } });
    await tick();
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    // Audio was spoken, so the empty-reply retry is cancelled for good.
    await tick(5_000);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    session.dispose();
  });
});

describe("realtime session upstream error forwarding", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("swallows the cancel-after-done race error", async () => {
    const { upstream, client, session } = startSession();

    sendUpstream(upstream, {
      type: "error",
      error: { type: "invalid_request_error", message: "Response is not active: resp-1" },
    });

    expect(client.framesOfType("error")).toHaveLength(0);
    session.dispose();
  });

  it("still forwards unrelated upstream errors", async () => {
    const { upstream, client, session } = startSession();

    sendUpstream(upstream, {
      type: "error",
      error: { type: "server_error", message: "something broke" },
    });

    expect(client.framesOfType("error")).toHaveLength(1);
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
    acknowledgeFunctionCallOutput(fixture.upstream, "call_1");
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

  /** Opens an empty speak window so a queued announcement can flush. */
  async function flushViaWindow(upstream: FakeSocket): Promise<void> {
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-window" } });
    await tick();
  }

  it("queues the announcement while a response is active and injects it after the follow-up response", async () => {
    const fixture = startSession();
    const { upstream, session } = fixture;

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    await spawnAndFinish(fixture, {});

    expect(session.getState().activeResponseId).toBe("resp-1");
    expect(session.getPendingAnnouncementCount()).toBe(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);

    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1" } });
    await tick();

    // The follow-up (from spawn_task) owns this window; the announcement waits.
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);
    expect(session.getPendingAnnouncementCount()).toBe(1);

    // The follow-up response completes; the announcement speaks next.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-2" } });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-2" } });
    await tick();

    const messages = upstream.itemsOfKind("message");
    expect(messages).toHaveLength(1);
    expect((messages[0]!.item as Frame).role).toBe("user");
    expect(JSON.stringify((messages[0]!.item as Frame).content)).toContain("任务「今日任务」已完成");
    expect(session.getPendingAnnouncementCount()).toBe(0);
    session.dispose();
  });

  it("waits for the user turn to end, letting the follow-up speak first", async () => {
    const fixture = startSession();
    const { upstream, session } = fixture;

    sendUpstream(upstream, { type: "input_audio_buffer.speech_started" });
    await spawnAndFinish(fixture, {});

    expect(session.getPendingAnnouncementCount()).toBe(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);

    sendUpstream(upstream, { type: "input_audio_buffer.speech_stopped" });
    await tick();

    // Only one speak request per window: the follow-up wins, the announcement waits.
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    expect(upstream.itemsOfKind("message")).toHaveLength(0);

    // The follow-up response completes; the announcement speaks next.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-2" } });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-2" } });
    await tick();
    expect(upstream.itemsOfKind("message")).toHaveLength(1);

    // A following `response.done` must not announce the same turn twice.
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-3" } });
    await tick();
    expect(upstream.itemsOfKind("message")).toHaveLength(1);
    session.dispose();
  });

  it("announces a finished task only once", async () => {
    const fixture = startSession();
    const { upstream, session, bridge } = fixture;

    await spawnAndFinish(fixture, {});
    await flushViaWindow(upstream);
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

  it("does not poll a spawn result that has no run id", async () => {
    const fixture = startSession();
    const { upstream, bridge, session } = fixture;
    bridge.spawnTask.mockResolvedValue({
      accepted: true,
      taskId: null,
      commentId: "comment-1",
      state: "queued",
      title: "今日任务",
      issueIdentifier: "PAP-12",
    });

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });
    // Well past one poll interval: a null task id must never start a timer.
    await tick(100);

    expect(bridge.getTaskStatus).not.toHaveBeenCalled();
    session.dispose();
  });

  it("polls a spawn result that carries a run id", async () => {
    const fixture = startSession();
    const { upstream, bridge, session } = fixture;

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });
    await tick(12);

    expect(bridge.getTaskStatus).toHaveBeenCalledTimes(1);
    expect(bridge.getTaskStatus).toHaveBeenCalledWith({ taskId: "run-1" });
    session.dispose();
  });

  it("stops polling a vanished task without warning", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fixture = startSession({ logger });
    const { upstream, bridge, session } = fixture;
    bridge.getTaskStatus.mockResolvedValue({ error: "找不到这个任务" });

    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });
    await tick(12);
    expect(bridge.getTaskStatus).toHaveBeenCalledTimes(1);

    // The session stopped the interval: no second poll, and no warn was raised.
    await tick(100);
    expect(bridge.getTaskStatus).toHaveBeenCalledTimes(1);
    expect(
      logger.warn.mock.calls.some((entry: unknown[]) =>
        entry[1] === "voice task status unavailable"),
    ).toBe(false);
    session.dispose();
  });

  it("words failures and approvals differently", async () => {
    for (const [status, expected] of [
      [{ state: "failed", summary: "权限不足" }, "没有成功"],
      [{ state: "needs_approval", summary: "要部署" }, "需要你确认"],
      [{ state: "cancelled", summary: null }, "已取消"],
    ] as const) {
      const fixture = startSession();
      await spawnAndFinish(fixture, status as Partial<VoiceTaskStatusResult>);
      await flushViaWindow(fixture.upstream);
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
    await flushViaWindow(upstream);
    expect(upstream.itemsOfKind("message")).toHaveLength(1);

    // Let the dispatch gate expire so the retry is not blocked as a race.
    await tick(2_001);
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

describe("realtime session duplicate response suppression", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const appendedAudio = Buffer.from([0x00, 0x00]).toString("base64");
  const TURN0 = "resp-duplex-2f618b6e-0";
  const R1 = `${TURN0}-e763b4b7`;
  const R2 = `${TURN0}-3d8a10a3`;

  function recordingLogger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  function completeTurn(
    socket: FakeSocket,
    responseId: string,
    status: "completed" | "cancelled" = "completed",
  ): void {
    sendUpstream(socket, { type: "response.done", response: { id: responseId, status } });
  }

  function created(socket: FakeSocket, responseId: string): void {
    sendUpstream(socket, { type: "response.created", response: { id: responseId } });
  }

  function speak(socket: FakeSocket, responseId: string): void {
    sendUpstream(socket, {
      type: "response.output_audio.delta",
      response_id: responseId,
      delta: appendedAudio,
      sample_rate_hz: 24_000,
    });
    sendUpstream(socket, {
      type: "response.output_audio_transcript.delta",
      response_id: responseId,
      delta: "第二份草稿",
    });
    sendUpstream(socket, { type: "response.output_audio.done", response_id: responseId });
    sendUpstream(socket, { type: "response.output_audio_transcript.done", response_id: responseId });
  }

  it("drops a second response for a turn that already completed", () => {
    const logger = recordingLogger();
    const { client, upstream, session } = startSession({ logger });

    completeTurn(upstream, R1);
    created(upstream, R2);
    speak(upstream, R2);

    expect(client.framesOfType("response.output_audio.delta")).toHaveLength(0);
    expect(client.framesOfType("response.output_audio.done")).toHaveLength(0);
    expect(client.framesOfType("response.output_audio_transcript.delta")).toHaveLength(0);
    expect(client.framesOfType("response.output_audio_transcript.done")).toHaveLength(0);

    const drop = logger.info.mock.calls.find(
      (entry: unknown[]) => entry[1] === "voice duplicate response dropped",
    );
    expect(drop).toBeDefined();
    expect(drop![0]).toMatchObject({ companyId: "company-1", responseId: R2, turnKey: TURN0 });
    session.dispose();
  });

  it("recovers the duplex window once a dropped duplicate completes", () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, R1);
    created(upstream, R2);
    completeTurn(upstream, R2);

    created(upstream, "resp-duplex-2f618b6e-1-3d8a10a3");
    speak(upstream, "resp-duplex-2f618b6e-1-3d8a10a3");

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe("resp-duplex-2f618b6e-1-3d8a10a3");
    session.dispose();
  });

  it("keeps forwarding a response from a different turn", () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, R1);
    created(upstream, "resp-duplex-2f618b6e-1-3d8a10a3");
    speak(upstream, "resp-duplex-2f618b6e-1-3d8a10a3");

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe("resp-duplex-2f618b6e-1-3d8a10a3");
    session.dispose();
  });

  it("treats ids that differ only in the trailing hash as the same turn", () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, "resp-duplex-sess-7f3a-0-abcdef12");
    created(upstream, "resp-duplex-sess-7f3a-0-12345678");
    speak(upstream, "resp-duplex-sess-7f3a-0-12345678");

    expect(client.framesOfType("response.output_audio.delta")).toHaveLength(0);
    session.dispose();
  });

  it("never drops the response we asked for with response.create", async () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, R1);
    // A tool result in the same turn schedules our own follow-up.
    await emitFunctionCall(upstream, {
      callId: "call_1",
      name: "spawn_task",
      args: { instruction: "列出今天的任务" },
    });
    acknowledgeFunctionCallOutput(upstream, "call_1");
    // Past the observe window, so the relay really sends response.create.
    await tick(600);
    expect(upstream.framesOfType("response.create")).toHaveLength(1);

    created(upstream, R2);
    speak(upstream, R2);

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe(R2);
    session.dispose();
  });

  it("does not deduplicate after the 15 s window", async () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, R1);
    await tick(15_001);
    created(upstream, R2);
    speak(upstream, R2);

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe(R2);
    session.dispose();
  });

  it("never deduplicates tool-call response ids", () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, "resp_abc123");
    created(upstream, "resp_def456");
    speak(upstream, "resp_def456");

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe("resp_def456");
    session.dispose();
  });

  it("does not treat a cancelled response as the turn baseline", () => {
    const { client, upstream, session } = startSession();

    completeTurn(upstream, R1, "cancelled");
    created(upstream, R2);
    speak(upstream, R2);

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe(R2);
    session.dispose();
  });
});

describe("realtime session barge-in cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const appendedAudio = Buffer.from([0x00, 0x00]).toString("base64");

  it("drops the audio of the response that was cancelled", () => {
    const { client, upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    client.emit("message", JSON.stringify({ type: "response.cancel" }));
    expect(upstream.framesOfType("response.cancel")).toHaveLength(1);

    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      response_id: "resp-1",
      delta: appendedAudio,
      sample_rate_hz: 24_000,
    });
    sendUpstream(upstream, {
      type: "response.output_audio_transcript.delta",
      response_id: "resp-1",
      delta: "我帮你查一下今天的天气",
    });

    expect(client.framesOfType("response.output_audio.delta")).toHaveLength(0);
    expect(client.framesOfType("response.output_audio_transcript.delta")).toHaveLength(0);
    session.dispose();
  });

  it("still forwards the next response after a cancellation", () => {
    const { client, upstream, session } = startSession();

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-1" } });
    client.emit("message", JSON.stringify({ type: "response.cancel" }));
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      response_id: "resp-1",
      delta: appendedAudio,
      sample_rate_hz: 24_000,
    });
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-1", status: "cancelled" } });

    sendUpstream(upstream, { type: "response.created", response: { id: "resp-2" } });
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      response_id: "resp-2",
      delta: appendedAudio,
      sample_rate_hz: 24_000,
    });

    const deltas = client.framesOfType("response.output_audio.delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.response_id).toBe("resp-2");
    session.dispose();
  });

  it("never replays an announcement that a barge-in interrupted", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fixture = startSession({ logger });
    const { client, upstream, session } = fixture;

    await emitFunctionCall(upstream, {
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
    });
    await tick(12);

    // An open window injects the announcement; it is pending until response.created.
    sendUpstream(upstream, { type: "response.done", response: { id: "resp-window" } });
    await tick();
    expect(upstream.itemsOfKind("message")).toHaveLength(1);

    // The user barges in before the upstream acknowledges the announcement.
    client.emit("message", JSON.stringify({ type: "response.cancel" }));
    await tick(2_001);
    sendUpstream(upstream, {
      type: "error",
      error: { type: "response_create_without_input", message: "no input" },
    });
    await tick(60);

    // No retry was scheduled, so the interrupted announcement is never replayed.
    expect(upstream.itemsOfKind("message")).toHaveLength(1);
    expect(
      logger.warn.mock.calls.some((entry: unknown[]) =>
        entry[1] === "voice announcement rejected twice; dropping it"),
    ).toBe(false);
    session.dispose();
  });
});

describe("realtime session speaker gate", () => {
  const savedUrl = process.env.PAPERCLIP_VOICE_SPEAKER_URL;
  const savedTimeout = process.env.PAPERCLIP_VOICE_SPEAKER_TIMEOUT_MS;
  const savedGain = process.env.PAPERCLIP_VOICE_INPUT_GAIN;
  const savedEcho = process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS;
  const savedNoiseGate = process.env.PAPERCLIP_VOICE_NOISE_GATE;

  const FRAME_SAMPLES = 320;
  const WINDOW_FRAMES = 50;

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.PAPERCLIP_VOICE_SPEAKER_URL = "http://paperclip-speaker:8009";
    delete process.env.PAPERCLIP_VOICE_SPEAKER_TIMEOUT_MS;
    // Lossless sample-level assertions: gain and echo suppression have their own
    // blocks and would otherwise rescale or withhold frames.
    process.env.PAPERCLIP_VOICE_INPUT_GAIN = "1";
    process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS = "off";
    // Playback-window burst confirmation merges the first 400 ms into one frame,
    // which would break the one-append-one-frame assertions below. The gate has
    // its own block; here only the speaker verdict matters.
    process.env.PAPERCLIP_VOICE_NOISE_GATE = "0";
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    restoreEnv("PAPERCLIP_VOICE_SPEAKER_URL", savedUrl);
    restoreEnv("PAPERCLIP_VOICE_SPEAKER_TIMEOUT_MS", savedTimeout);
    restoreEnv("PAPERCLIP_VOICE_INPUT_GAIN", savedGain);
    restoreEnv("PAPERCLIP_VOICE_ECHO_SUPPRESS", savedEcho);
    restoreEnv("PAPERCLIP_VOICE_NOISE_GATE", savedNoiseGate);
  });

  function appendFrames(client: FakeSocket, count: number, value = 8000): void {
    for (let index = 0; index < count; index += 1) {
      client.emit("message", JSON.stringify({
        type: "input_audio_buffer.append",
        audio: encodePcm16(new Int16Array(FRAME_SAMPLES).fill(value)),
      }));
    }
  }

  /**
   * Opens a playback window: `response.output_audio.delta` sets `lastPlaybackAt`.
   * Inside this window appends are forwarded immediately and never verified; only
   * after it expires are they buffered into 1 s windows.
   */
  function enterPlaybackWindow(upstream: FakeSocket): void {
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      delta: encodePcm16(new Int16Array(FRAME_SAMPLES).fill(0)),
      sample_rate_hz: 24_000,
    });
  }

  /** One `{ pass, speech }` verdict per 1 s window; the last repeats. */
  function stubSpeakerVerdicts(
    ...verdicts: Array<{ pass: boolean; speech: boolean }>
  ) {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      const verdict = verdicts[Math.min(call, verdicts.length - 1)]!;
      call += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pass: verdict.pass,
          speech: verdict.speech,
          score: verdict.pass ? 1 : 0.1,
        }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function expectForwarded(upstream: FakeSocket, start: number, end: number, value: number): void {
    const appends = upstream.framesOfType("input_audio_buffer.append");
    for (let index = start; index < end; index += 1) {
      const samples = decodeF32le(String(appends[index]!.audio));
      expect(samples).toHaveLength(FRAME_SAMPLES);
      expect(
        Array.from(samples).every((sample) => Math.abs(sample - value / 32768) < 1e-6),
      ).toBe(true);
    }
  }

  function expectSilent(upstream: FakeSocket, start: number, end: number): void {
    const appends = upstream.framesOfType("input_audio_buffer.append");
    for (let index = start; index < end; index += 1) {
      const samples = decodeF32le(String(appends[index]!.audio));
      expect(samples).toHaveLength(FRAME_SAMPLES);
      expect(Array.from(samples).every((sample) => sample === 0)).toBe(true);
    }
  }

  it("verifies one 1 s window outside playback then forwards all 50 frames in order", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: true, speech: true });
    const { client, upstream, session } = startSession();

    appendFrames(client, WINDOW_FRAMES);
    await tick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://paperclip-speaker:8009/verify");
    expect((init.body as Buffer).byteLength).toBe(16_000 * 2);
    // The body must carry the actual samples, not zeros: a silent verify body
    // would reject every window.
    const bodyBytes = init.body as Buffer;
    const bodySamples = new Int16Array(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength / 2);
    expect(bodySamples[0]).toBe(8000);
    expect(bodySamples[bodySamples.length - 1]).toBe(8000);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(WINDOW_FRAMES);
    for (const frame of appends) {
      const samples = decodeF32le(String(frame.audio));
      expect(samples).toHaveLength(FRAME_SAMPLES);
      expect(
        Array.from(samples).every((sample) => Math.abs(sample - 8000 / 32768) < 1e-6),
      ).toBe(true);
    }
    session.dispose();
  });

  it("forwards a speech window outside playback whatever the identity verdict says", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: false, speech: true });
    const { client, upstream, session } = startSession();

    appendFrames(client, WINDOW_FRAMES);
    await tick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Outside the playback window only "speech" matters; a rejected identity
    // score must never silence the owner.
    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(WINDOW_FRAMES);
    expectForwarded(upstream, 0, WINDOW_FRAMES, 8000);
    session.dispose();
  });

  it("holds frames and skips verification until a full window is buffered", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: true, speech: true });
    const { client, upstream, session } = startSession();

    appendFrames(client, WINDOW_FRAMES - 1);
    await tick();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(0);
    session.dispose();
  });

  it("forwards every append immediately when the gate is disabled", () => {
    delete process.env.PAPERCLIP_VOICE_SPEAKER_URL;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { client, upstream, session } = startSession();

    appendFrames(client, 1);

    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    session.dispose();
  });

  it("forwards a response.create immediately while a window is still buffering", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: true, speech: true });
    const { client, upstream, session } = startSession();

    appendFrames(client, 10);
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(0);

    client.emit("message", JSON.stringify({ type: "response.create" }));

    // The non-append frame must not wait for the 1 s window.
    expect(upstream.framesOfType("response.create")).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();

    appendFrames(client, WINDOW_FRAMES - 10);
    await tick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(WINDOW_FRAMES);

    // response.create reached the upstream before the window's appends.
    const types = upstream.frames().map((frame) => frame.type);
    const responseCreateIndex = types.indexOf("response.create");
    const firstAppendIndex = types.indexOf("input_audio_buffer.append");
    expect(responseCreateIndex).toBeGreaterThanOrEqual(0);
    expect(responseCreateIndex).toBeLessThan(firstAppendIndex);
    session.dispose();
  });

  it("buffers and verifies appends outside a playback window", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: true, speech: true });
    const { client, upstream, session } = startSession();

    // No playback has happened, but VAD still runs for the whole session: the
    // frames are held until a full 1 s window exists.
    appendFrames(client, 3);
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    appendFrames(client, WINDOW_FRAMES - 3);
    await tick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(WINDOW_FRAMES);
    expectForwarded(upstream, 0, WINDOW_FRAMES, 8000);
    session.dispose();
  });

  it("silences a non-speech window outside a playback window", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: true, speech: false });
    const { client, upstream, session } = startSession();

    appendFrames(client, WINDOW_FRAMES);
    await tick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(WINDOW_FRAMES);
    // Mouse/keyboard noise has no meaning at any time of the session.
    expectSilent(upstream, 0, WINDOW_FRAMES);
    session.dispose();
  });

  it("forwards appends immediately inside the playback window without buffering or verifying", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { client, upstream, session } = startSession();

    enterPlaybackWindow(upstream);
    appendFrames(client, WINDOW_FRAMES);

    // The playback window forwards every append at once: no 1 s buffer and no
    // /verify call, so a short "停" can interrupt right away.
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(WINDOW_FRAMES);
    expect(fetchMock).not.toHaveBeenCalled();
    expectForwarded(upstream, 0, WINDOW_FRAMES, 8000);
    session.dispose();
  });

  it("opens the playback window on response.created and forwards appends immediately", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { client, upstream, session } = startSession();

    // The reply has started but has not produced audio yet. `response.created`
    // must open the playback window too, so appends in this gap are forwarded
    // immediately instead of being buffered for a 1 s verification.
    sendUpstream(upstream, { type: "response.created", response: { id: "resp-gap" } });
    appendFrames(client, WINDOW_FRAMES);

    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(WINDOW_FRAMES);
    expect(fetchMock).not.toHaveBeenCalled();
    expectForwarded(upstream, 0, WINDOW_FRAMES, 8000);
    session.dispose();
  });

  it("buffers and verifies appends once the playback window has expired", async () => {
    const fetchMock = stubSpeakerVerdicts({ pass: false, speech: true });
    const { client, upstream, session } = startSession();

    enterPlaybackWindow(upstream);
    // Past PLAYBACK_GATE_WINDOW_MS the reply is over and appends are buffered
    // again. The identity verdict never silences; only `speech` decides.
    await tick(600);
    appendFrames(client, 2);

    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    appendFrames(client, WINDOW_FRAMES - 2);
    await tick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(upstream.framesOfType("input_audio_buffer.append")).toHaveLength(WINDOW_FRAMES);
    expectForwarded(upstream, 0, WINDOW_FRAMES, 8000);
    session.dispose();
  });
});

function encodePcm16(pcm: Int16Array): string {
  const bytes = Buffer.alloc(pcm.length * 2);
  for (let index = 0; index < pcm.length; index += 1) {
    bytes.writeInt16LE(pcm[index], index * 2);
  }
  return bytes.toString("base64");
}

function decodeF32le(base64: string): Float32Array {
  const bytes = Buffer.from(base64, "base64");
  const samples = new Float32Array(Math.floor(bytes.length / 4));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = bytes.readFloatLE(index * 4);
  }
  return samples;
}

function toPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index]));
    pcm[index] = Math.round(value < 0 ? value * 0x8000 : value * 0x7fff);
  }
  return pcm;
}

/** Deterministic uniform noise in [-amplitude, amplitude]. */
function noiseSamples(length: number, seed: number, amplitude = 0.5): Float32Array {
  const out = new Float32Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    out[index] = ((state / 0x1_0000_0000) * 2 - 1) * amplitude;
  }
  return out;
}

/** Band-limited multi-tone signal; survives interpolation with little loss. */
function toneSamples(length: number, rate: number): Float32Array {
  const out = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const t = index / rate;
    out[index] =
      0.4 * Math.sin(2 * Math.PI * 300 * t)
      + 0.25 * Math.sin(2 * Math.PI * 1_130 * t + 0.7)
      + 0.1 * Math.sin(2 * Math.PI * 47 * t);
  }
  return out;
}

function resampleSamples(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  const outputLength = Math.max(1, Math.floor((samples.length * toRate) / fromRate));
  const ratio = fromRate / toRate;
  const output = new Float32Array(outputLength);
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, samples.length - 1);
    const fraction = position - left;
    output[index] = samples[left] * (1 - fraction) + samples[right] * fraction;
  }
  return output;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("realtime session echo suppression", () => {
  const savedMode = process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS;
  const savedThreshold = process.env.PAPERCLIP_VOICE_ECHO_THRESHOLD;
  const savedGain = process.env.PAPERCLIP_VOICE_INPUT_GAIN;

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS;
    delete process.env.PAPERCLIP_VOICE_ECHO_THRESHOLD;
    // These cases compare the forwarded frame against the echo corpus sample
    // for sample; a 1.8x uplink gain would rescale every expectation and has
    // its own block, so pin it off here.
    process.env.PAPERCLIP_VOICE_INPUT_GAIN = "1";
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv("PAPERCLIP_VOICE_ECHO_SUPPRESS", savedMode);
    restoreEnv("PAPERCLIP_VOICE_ECHO_THRESHOLD", savedThreshold);
    restoreEnv("PAPERCLIP_VOICE_INPUT_GAIN", savedGain);
  });

  /** Plays 250 ms of assistant audio and returns the matching 16 kHz echo frame. */
  function playAndBuildEcho(
    client: FakeSocket,
    upstream: FakeSocket,
    amplitude = 0.3,
    delayBeforeAppendMs = 0,
  ): Int16Array {
    const playback24k = toneSamples(6_000, 24_000);
    sendUpstream(upstream, {
      type: "response.output_audio.delta",
      delta: encodePcm16(toPcm16(playback24k)),
      sample_rate_hz: 24_000,
    });
    // Past the playback window the burst-confirmation branch does not apply, so
    // the probe frame reaches the echo suppressor directly.
    if (delayBeforeAppendMs > 0) vi.advanceTimersByTime(delayBeforeAppendMs);

    const uplink16k = resampleSamples(playback24k, 24_000, 16_000);
    const end = uplink16k.length - 1_600; // 100 ms delay
    const echoed = uplink16k.slice(end - 320, end);
    for (let index = 0; index < echoed.length; index += 1) echoed[index] *= amplitude;

    const frame = toPcm16(echoed);
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(frame),
    }));
    return frame;
  }

  it("zeroes an append that matches the audio just played by default", () => {
    const { client, upstream, session } = startSession();

    const echo = playAndBuildEcho(client, upstream);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    expect(appends[0]!.format).toBe("pcm_f32le");
    expect(appends[0]!.sample_rate_hz).toBe(16000);

    const suppressed = decodeF32le(String(appends[0]!.audio));
    expect(suppressed).toHaveLength(echo.length);
    expect(Array.from(suppressed).every((sample) => sample === 0)).toBe(true);
    session.dispose();
  });

  it("forwards unrelated speech in the same session unchanged", () => {
    process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS = "on";
    const { client, upstream, session } = startSession();

    playAndBuildEcho(client, upstream, 0.3, 600);

    const speech = toPcm16(noiseSamples(320, 7, 0.3));
    client.emit("message", JSON.stringify({
      type: "input_audio_buffer.append",
      audio: encodePcm16(speech),
    }));

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(2);
    const forwarded = decodeF32le(String(appends[1]!.audio));
    expect(Array.from(forwarded)).toEqual(
      Array.from(speech, (sample) => sample / 32768),
    );
    session.dispose();
  });

  it("forwards everything unchanged in observe mode", () => {
    process.env.PAPERCLIP_VOICE_ECHO_SUPPRESS = "observe";
    const { client, upstream, session } = startSession();

    const echo = playAndBuildEcho(client, upstream, 0.3, 600);

    const appends = upstream.framesOfType("input_audio_buffer.append");
    expect(appends).toHaveLength(1);
    expect(Array.from(decodeF32le(String(appends[0]!.audio)))).toEqual(
      Array.from(echo, (sample) => sample / 32768),
    );
    session.dispose();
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
