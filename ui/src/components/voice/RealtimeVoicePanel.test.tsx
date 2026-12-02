// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RealtimeVoicePanel } from "./RealtimeVoicePanel";

const mocks = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class FakeClient {
    static instances: FakeClient[] = [];

    readonly listeners = {
      state: [] as ((payload: { state: string; detail?: Record<string, unknown> }) => void)[],
      transcript: [] as ((payload: { text: string; final: boolean }) => void)[],
      audio: [] as ((payload: { base64: string }) => void)[],
      tool: [] as ((payload: { name: string }) => void)[],
      error: [] as ((payload: { type: string; message: string; fatal: boolean }) => void)[],
    };

    connect = vi.fn();
    disconnect = vi.fn();
    sendAudioFrame = vi.fn(() => true);
    cancelResponse = vi.fn(() => true);
    sendSessionUpdate = vi.fn(() => true);

    constructor(readonly options: { companyId: string; issueId: string }) {
      FakeClient.instances.push(this);
    }

    private subscribe<T>(bucket: ((payload: T) => void)[], listener: (payload: T) => void) {
      bucket.push(listener);
      return () => {
        const index = bucket.indexOf(listener);
        if (index >= 0) bucket.splice(index, 1);
      };
    }

    onState(listener: (payload: { state: string; detail?: Record<string, unknown> }) => void) {
      return this.subscribe(this.listeners.state, listener);
    }
    onTranscript(listener: (payload: { text: string; final: boolean }) => void) {
      return this.subscribe(this.listeners.transcript, listener);
    }
    onAudio(listener: (payload: { base64: string }) => void) {
      return this.subscribe(this.listeners.audio, listener);
    }
    onTool(listener: (payload: { name: string }) => void) {
      return this.subscribe(this.listeners.tool, listener);
    }
    onError(listener: (payload: { type: string; message: string; fatal: boolean }) => void) {
      return this.subscribe(this.listeners.error, listener);
    }

    emitState(state: string) {
      for (const listener of this.listeners.state) listener({ state, detail: {} });
    }
    emitTranscript(text: string, final: boolean) {
      for (const listener of this.listeners.transcript) listener({ text, final });
    }
    emitTool(name: string) {
      for (const listener of this.listeners.tool) listener({ name });
    }
    emitError(message: string) {
      for (const listener of this.listeners.error) listener({ type: "test", message, fatal: false });
    }
  }

  type MicSettings = {
    echoCancellation?: boolean;
    noiseSuppression?: boolean;
    autoGainControl?: boolean;
    sampleRate?: number;
  };

  const micState: { settings: MicSettings } = {
    settings: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      sampleRate: 16_000,
    },
  };

  const microphone = () => ({
    stop: vi.fn(async () => {}),
    setMuted: vi.fn(),
    isMuted: () => false,
    getLevel: () => 0,
    get settings() {
      return micState.settings;
    },
  });

  type ChunkOptions = {
    onChunk: (chunk: { base64: string; byteLength: number; level: number }) => void;
  };

  const player = () => ({
    enqueue: vi.fn(),
    interrupt: vi.fn(),
    stop: vi.fn(async () => {}),
    isPlaying: () => false,
  });

  return {
    FakeClient,
    micState,
    createMicrophoneStream: vi.fn(async (_options: ChunkOptions) => microphone()),
    createPcmPlayer: vi.fn(() => player()),
  };
});

const enrollMocks = vi.hoisted(() => ({
  enrollVoiceSpeaker: vi.fn(async () => ({ ok: true, dim: 192 })),
}));

vi.mock("@/api/voiceSessions", () => ({
  enrollVoiceSpeaker: enrollMocks.enrollVoiceSpeaker,
}));

vi.mock("@/lib/voice-realtime-client", () => ({
  VoiceRealtimeClient: mocks.FakeClient,
}));

vi.mock("@/lib/pcm-audio", () => ({
  DEFAULT_MIC_SAMPLE_RATE: 16_000,
  DEFAULT_PLAYBACK_SAMPLE_RATE: 24_000,
  createMicrophoneStream: mocks.createMicrophoneStream,
  createPcmPlayer: mocks.createPcmPlayer,
}));

type Rendered = { container: HTMLDivElement; root: Root };

const rendered: Rendered[] = [];

async function flushMicrophone() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderPanel(onClose = vi.fn()): Rendered {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<RealtimeVoicePanel companyId="company-1" issueId="issue-1" onClose={onClose} />);
  });
  const entry = { container, root };
  rendered.push(entry);
  return entry;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!element) throw new Error(`button not found: ${label}`);
  return element;
}

beforeEach(() => {
  mocks.FakeClient.instances = [];
  mocks.micState.settings = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    sampleRate: 16_000,
  };
  mocks.createMicrophoneStream.mockClear();
  mocks.createPcmPlayer.mockClear();
  enrollMocks.enrollVoiceSpeaker.mockReset();
  enrollMocks.enrollVoiceSpeaker.mockResolvedValue({ ok: true, dim: 192 });
});

afterEach(() => {
  vi.useRealTimers();
  for (const entry of rendered.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.clearAllMocks();
});

describe("RealtimeVoicePanel", () => {
  it("renders the connecting state and its accessible controls", async () => {
    const { container } = renderPanel();
    await flushMicrophone();

    const dialog = container.querySelector('[role="dialog"][aria-label="实时语音对话"]');
    expect(dialog).not.toBeNull();
    expect(container.textContent).toContain("连接中…");
    expect(button(container, "静音麦克风")).toBeTruthy();
    expect(button(container, "停止播报")).toBeTruthy();
    expect(button(container, "结束语音对话")).toBeTruthy();
    expect(button(container, "关闭语音面板")).toBeTruthy();
    expect(mocks.FakeClient.instances[0].connect).toHaveBeenCalledTimes(1);
  });

  it("calls onClose from the close button and Escape", async () => {
    const onClose = vi.fn();
    const { container } = renderPanel(onClose);
    await flushMicrophone();

    act(() => button(container, "关闭语音面板").click());
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows a microphone permission error", async () => {
    mocks.createMicrophoneStream.mockRejectedValueOnce(new Error("Permission denied"));
    const { container } = renderPanel();
    await flushMicrophone();

    const error = container.querySelector('[data-testid="realtime-voice-error"]');
    expect(error?.textContent).toContain("Permission denied");
    expect(container.textContent).toContain("连接出错");
  });

  it("reflects connection, tool and transcript events", async () => {
    const { container } = renderPanel();
    await flushMicrophone();
    const client = mocks.FakeClient.instances[0];

    act(() => client.emitState("listening"));
    expect(container.textContent).toContain("正在聆听…");

    act(() => client.emitTool("spawn_task"));
    const toolNote = container.querySelector('[data-testid="realtime-voice-tool-note"]');
    expect(toolNote?.textContent).toContain("正在创建任务…");

    act(() => client.emitTranscript("任务已经建好了。", true));
    expect(container.textContent).toContain("任务已经建好了。");
    expect(container.querySelector('[data-testid="realtime-voice-tool-note"]')).toBeNull();
  });

  it("surfaces relay errors from the client", async () => {
    const { container } = renderPanel();
    await flushMicrophone();
    const client = mocks.FakeClient.instances[0];

    act(() => client.emitError("语音服务暂不可用"));
    expect(container.querySelector('[data-testid="realtime-voice-error"]')?.textContent).toContain(
      "语音服务暂不可用",
    );
  });

  it("mutes the microphone without stopping the frame stream", async () => {
    const { container } = renderPanel();
    await flushMicrophone();
    const microphone = await mocks.createMicrophoneStream.mock.results[0].value;

    act(() => button(container, "静音麦克风").click());
    expect(microphone.setMuted).toHaveBeenCalledWith(true);
    expect(button(container, "取消静音").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows echo cancellation as on when the browser enabled it", async () => {
    const { container } = renderPanel();
    await flushMicrophone();

    const aec = container.querySelector('[data-testid="realtime-voice-aec"]');
    expect(aec?.textContent).toContain("回声消除：开");
  });

  it("shows echo cancellation as off when the browser disabled it", async () => {
    mocks.micState.settings = { echoCancellation: false };
    const { container } = renderPanel();
    await flushMicrophone();

    const aec = container.querySelector('[data-testid="realtime-voice-aec"]');
    expect(aec?.textContent).toContain("回声消除：关");
  });

  it("keeps uploading real microphone frames while the reply plays", async () => {
    renderPanel();
    await flushMicrophone();
    const client = mocks.FakeClient.instances[0];
    const options = mocks.createMicrophoneStream.mock.calls[0][0];

    act(() => {
      for (const listener of client.listeners.audio) listener({ base64: "assistant-frame" });
    });
    act(() => options.onChunk({ base64: "real-mic-frame", byteLength: 640, level: 0.5 }));

    expect(client.sendAudioFrame).toHaveBeenLastCalledWith("real-mic-frame");
    expect(client.sendAudioFrame).toHaveBeenCalledTimes(1);
  });

  it("records voiceprint frames without streaming them to the model", async () => {
    const { container } = renderPanel();
    await flushMicrophone();
    const client = mocks.FakeClient.instances[0];
    const options = mocks.createMicrophoneStream.mock.calls[0][0];

    // Frames before enrolling are streamed as usual.
    act(() => options.onChunk({ base64: "before", byteLength: 640, level: 0.4 }));
    expect(client.sendAudioFrame).toHaveBeenCalledTimes(1);

    act(() => button(container, "注册我的声音").click());
    expect(button(container, "注册我的声音").textContent).toContain("录制中");

    act(() => {
      for (const base64 of ["frame-1", "frame-2", "frame-3"]) {
        options.onChunk({ base64, byteLength: 640, level: 0.4 });
      }
    });

    // Enrollment speech must not open a turn: nothing more reaches the model.
    expect(client.sendAudioFrame).toHaveBeenCalledTimes(1);
    expect(client.sendAudioFrame).toHaveBeenNthCalledWith(1, "before");
  });

  it("uploads the recorded frames after five seconds and reports success", async () => {
    vi.useFakeTimers();
    const { container } = renderPanel();
    await flushMicrophone();
    const options = mocks.createMicrophoneStream.mock.calls[0][0];

    act(() => button(container, "注册我的声音").click());
    act(() => {
      for (const base64 of ["frame-1", "frame-2", "frame-3"]) {
        options.onChunk({ base64, byteLength: 640, level: 0.4 });
      }
      vi.advanceTimersByTime(5_000);
    });
    await flushMicrophone();

    expect(enrollMocks.enrollVoiceSpeaker).toHaveBeenCalledTimes(1);
    expect(enrollMocks.enrollVoiceSpeaker).toHaveBeenCalledWith("company-1", [
      "frame-1",
      "frame-2",
      "frame-3",
    ]);
    expect(button(container, "注册我的声音").textContent).toContain("已注册");
  });

  it("surfaces an enrollment upload failure", async () => {
    enrollMocks.enrollVoiceSpeaker.mockRejectedValueOnce(new Error("声纹服务不可用"));
    vi.useFakeTimers();
    const { container } = renderPanel();
    await flushMicrophone();
    const options = mocks.createMicrophoneStream.mock.calls[0][0];

    act(() => button(container, "注册我的声音").click());
    act(() => {
      options.onChunk({ base64: "frame-1", byteLength: 640, level: 0.4 });
      vi.advanceTimersByTime(5_000);
    });
    await flushMicrophone();

    expect(container.querySelector('[data-testid="realtime-voice-enroll-error"]')?.textContent).toContain(
      "声纹服务不可用",
    );
  });

  it("ignores audio arriving right after a barge-in", async () => {
    vi.useFakeTimers();
    renderPanel();
    await flushMicrophone();
    const client = mocks.FakeClient.instances[0];
    const player = await mocks.createPcmPlayer.mock.results[0].value;
    const options = mocks.createMicrophoneStream.mock.calls[0][0];

    // A reply is playing, so the barge-in detector is armed.
    act(() => {
      for (const listener of client.listeners.audio) listener({ base64: "first-reply" });
    });
    expect(player.enqueue).toHaveBeenCalledTimes(1);

    act(() => {
      for (let index = 0; index < 3; index += 1) {
        options.onChunk({ base64: "barge-in", byteLength: 640, level: 0.5 });
      }
    });
    expect(client.cancelResponse).toHaveBeenCalledTimes(1);

    // In-flight frames of the cancelled reply must not be queued.
    act(() => {
      for (const listener of client.listeners.audio) listener({ base64: "stale-reply" });
    });
    expect(player.enqueue).toHaveBeenCalledTimes(1);

    // Past the guard, the new reply is played normally.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    act(() => {
      for (const listener of client.listeners.audio) listener({ base64: "fresh-reply" });
    });
    expect(player.enqueue).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
