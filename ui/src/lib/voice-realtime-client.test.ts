// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VoiceRealtimeClient,
  type VoiceRealtimeConnectionState,
  type WebSocketConstructorLike,
} from "./voice-realtime-client";

class FakeSocket {
  static instances: FakeSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  serverClose(reason = "bye"): void {
    this.readyState = 3;
    this.onclose?.({ code: 1001, reason });
  }

  sentJson(): Record<string, unknown>[] {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

const created: VoiceRealtimeClient[] = [];

function createClient(
  overrides: Partial<ConstructorParameters<typeof VoiceRealtimeClient>[0]> = {},
) {
  const client = new VoiceRealtimeClient({
    companyId: "company-1",
    issueId: "issue-1",
    url: "ws://localhost/api/companies/company-1/voice/realtime?issueId=issue-1",
    WebSocketImpl: FakeSocket as unknown as WebSocketConstructorLike,
    reconnectBaseDelayMs: 500,
    reconnectMaxDelayMs: 4_000,
    ...overrides,
  });
  created.push(client);
  return client;
}

function latestSocket(): FakeSocket {
  const socket = FakeSocket.instances.at(-1);
  if (!socket) throw new Error("no socket created");
  return socket;
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});

afterEach(() => {
  for (const client of created.splice(0)) client.disconnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("VoiceRealtimeClient", () => {
  it("builds the same-origin relay URL from company and issue", () => {
    const client = new VoiceRealtimeClient({
      companyId: "company 1",
      issueId: "issue/1",
      WebSocketImpl: FakeSocket as unknown as WebSocketConstructorLike,
    });
    created.push(client);

    expect(client.getUrl()).toBe(
      "ws://localhost:3000/api/companies/company%201/voice/realtime?issueId=issue%2F1",
    );
  });

  it("connects, reports connecting until the session is updated, then listening", () => {
    const client = createClient();
    const states: VoiceRealtimeConnectionState[] = [];
    client.onState(({ state }) => states.push(state));

    client.connect();
    expect(FakeSocket.instances).toHaveLength(1);
    expect(latestSocket().url).toBe(client.getUrl());

    latestSocket().open();
    expect(client.getState()).toBe("connecting");

    latestSocket().receive({ type: "session.updated" });
    expect(client.getState()).toBe("listening");
    expect(states).toEqual(["connecting", "listening"]);
  });

  it("drops audio frames until the socket is open", () => {
    const client = createClient();
    client.connect();

    expect(client.sendAudioFrame("AAAA")).toBe(false);
    expect(latestSocket().sent).toHaveLength(0);

    latestSocket().open();
    expect(client.sendAudioFrame("AAAA")).toBe(true);
    expect(latestSocket().sentJson()).toEqual([
      { type: "input_audio_buffer.append", audio: "AAAA" },
    ]);
  });

  it("sends response.cancel for barge-in and session updates", () => {
    const client = createClient();
    client.connect();
    latestSocket().open();

    expect(client.cancelResponse()).toBe(true);
    expect(client.sendSessionUpdate({ instructions: "hi" })).toBe(true);

    expect(latestSocket().sentJson()).toEqual([
      { type: "response.cancel" },
      { type: "session.update", session: { instructions: "hi" } },
    ]);
  });

  it("dispatches audio, transcript, tool and state events", () => {
    const client = createClient();
    const audio: { base64: string; sampleRateHz: number }[] = [];
    const transcripts: { text: string; final: boolean }[] = [];
    const tools: { name: string; callId: string | null }[] = [];
    const states: VoiceRealtimeConnectionState[] = [];
    client.onAudio((event) => audio.push(event));
    client.onTranscript((event) => transcripts.push(event));
    client.onTool((event) => tools.push(event));
    client.onState(({ state }) => states.push(state));

    client.connect();
    latestSocket().open();
    const socket = latestSocket();

    socket.receive({ type: "session.updated" });
    socket.receive({ type: "response.created" });
    expect(client.getState()).toBe("thinking");

    socket.receive({ type: "response.output_audio.delta", delta: "AAA=", sample_rate_hz: 24000 });
    expect(client.getState()).toBe("speaking");
    expect(audio).toEqual([{ base64: "AAA=", sampleRateHz: 24000 }]);

    socket.receive({ type: "response.output_audio_transcript.delta", delta: "你好" });
    socket.receive({ type: "response.output_audio_transcript.delta", delta: "，我是" });
    socket.receive({ type: "response.output_audio_transcript.done" });
    expect(transcripts).toEqual([
      { text: "你好", final: false },
      { text: "你好，我是", final: false },
      { text: "你好，我是", final: true },
    ]);

    socket.receive({ type: "response.output_item.added", item: { type: "function_call", name: "spawn_task", call_id: "c1" } });
    socket.receive({ type: "response.function_call_arguments.done", call_id: "c1", name: "spawn_task", arguments: "{}" });
    expect(tools).toEqual([
      { name: "spawn_task", callId: "c1", arguments: undefined, phase: "call" },
      { name: "spawn_task", callId: "c1", arguments: "{}", phase: "call" },
    ]);

    socket.receive({ type: "response.done" });
    expect(client.getState()).toBe("listening");
    expect(states).toContain("speaking");
  });

  it("reconnects with exponential backoff and resumes listening", () => {
    const client = createClient();
    const states: VoiceRealtimeConnectionState[] = [];
    client.onState(({ state }) => states.push(state));

    client.connect();
    latestSocket().open();
    latestSocket().receive({ type: "session.updated" });
    latestSocket().serverClose();

    expect(client.getState()).toBe("reconnecting");
    expect(client.getReconnectAttemptCount()).toBe(1);
    expect(FakeSocket.instances).toHaveLength(1);

    vi.advanceTimersByTime(499);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);

    latestSocket().open();
    latestSocket().receive({ type: "session.updated" });
    expect(client.getState()).toBe("listening");
    expect(states).toContain("reconnecting");
  });

  it("gives up after three reconnect attempts", () => {
    const client = createClient();
    const errors: { type: string; fatal: boolean }[] = [];
    client.onError((error) => errors.push(error));

    client.connect();
    // Every retry socket closes before it opens, so the retry budget is not
    // reset by a successful handshake. Attempts 1..3 then exhaust it.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      latestSocket().serverClose();
      vi.advanceTimersByTime(500 * 2 ** attempt);
    }

    latestSocket().serverClose();

    expect(client.getState()).toBe("error");
    expect(errors.at(-1)).toMatchObject({ type: "reconnect_exhausted", fatal: true });
  });

  it("does not reconnect after an explicit disconnect", () => {
    const client = createClient();
    client.connect();
    latestSocket().open();
    client.disconnect();

    vi.advanceTimersByTime(10_000);

    expect(client.getState()).toBe("closed");
    expect(FakeSocket.instances).toHaveLength(1);
  });
});
