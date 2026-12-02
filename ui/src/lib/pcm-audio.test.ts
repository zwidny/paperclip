// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeRmsLevel,
  createMicrophoneStream,
  createPcmPlayer,
  decodePcm16Base64,
  encodePcm16Base64,
  float32ToPcm16,
  pcm16ToFloat32,
  resampleFloat32,
  type MicrophoneStream,
} from "./pcm-audio";

class FakeAudioBuffer {
  private readonly data: Float32Array;

  constructor(
    length: number,
    readonly sampleRate: number,
  ) {
    this.data = new Float32Array(length);
  }

  copyToChannel(source: Float32Array): void {
    this.data.set(source.subarray(0, this.data.length));
  }

  getDurationSamples(): Float32Array {
    return this.data;
  }
}

interface FakeProcessor {
  onaudioprocess: ((event: { inputBuffer: { getChannelData: (channel: number) => Float32Array } }) => void) | null;
  connect: () => void;
  disconnect: () => void;
}

interface FakeSource {
  buffer: FakeAudioBuffer | null;
  onended: (() => void) | null;
  connect: () => void;
  disconnect: () => void;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];

  sampleRate: number;
  currentTime = 0;
  destination = {};
  state = "running";
  closed = false;
  audioWorklet: undefined = undefined;
  lastProcessor: FakeProcessor | null = null;
  sources: FakeSource[] = [];

  constructor(options?: AudioContextOptions) {
    this.sampleRate = options?.sampleRate ?? 48_000;
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} };
  }

  createScriptProcessor() {
    const processor: FakeProcessor = {
      onaudioprocess: null,
      connect: () => {},
      disconnect: () => {},
    };
    this.lastProcessor = processor;
    return processor;
  }

  createBuffer(_channels: number, length: number, sampleRate: number) {
    return new FakeAudioBuffer(length, sampleRate);
  }

  createBufferSource() {
    const source: FakeSource = {
      buffer: null,
      onended: null,
      connect: () => {},
      disconnect: () => {},
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.sources.push(source);
    return source;
  }

  resume() {
    return Promise.resolve();
  }

  close() {
    this.closed = true;
    return Promise.resolve();
  }
}

type FakeTrack = {
  stop: ReturnType<typeof vi.fn>;
  getSettings?: () => Record<string, unknown>;
};

const fakeTracks: FakeTrack[] = [];

function installMediaDevices() {
  const getUserMedia = vi.fn(async () => ({
    getTracks: () => fakeTracks,
    getAudioTracks: () => fakeTracks,
  }));
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  return getUserMedia;
}

function feedSamples(context: FakeAudioContext, samples: Float32Array) {
  const processor = context.lastProcessor;
  if (!processor?.onaudioprocess) throw new Error("no script processor installed");
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => samples } });
}

let microphones: MicrophoneStream[] = [];

async function startMicrophone(onChunk: (chunk: { base64: string; byteLength: number; level: number }) => void) {
  const microphone = await createMicrophoneStream({ sampleRate: 16_000, onChunk });
  microphones.push(microphone);
  return microphone;
}

beforeEach(() => {
  FakeAudioContext.instances = [];
  fakeTracks.length = 0;
  fakeTracks.push({ stop: vi.fn() });
  vi.stubGlobal("AudioContext", FakeAudioContext);
  installMediaDevices();
});

afterEach(async () => {
  await Promise.all(microphones.map((microphone) => microphone.stop()));
  microphones = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeAudioContext.instances = [];
});

describe("PCM conversion helpers", () => {
  it("converts Float32 to PCM16 with clipping", () => {
    const pcm = float32ToPcm16(new Float32Array([-1, 0, 0.5, 2, -2]));
    expect(Array.from(pcm)).toEqual([-32768, 0, 16384, 32767, -32768]);
  });

  it("round-trips PCM16 through Float32 and base64", () => {
    const source = new Int16Array([-32768, -1, 0, 1, 32767]);
    const float = pcm16ToFloat32(source);
    expect(float[0]).toBeCloseTo(-1);
    expect(float[4]).toBeCloseTo(1);

    const encoded = encodePcm16Base64(source);
    expect(Array.from(decodePcm16Base64(encoded))).toEqual(Array.from(source));
  });

  it("resamples 48 kHz to 16 kHz", () => {
    const input = new Float32Array(480).fill(0.25);
    const resampled = resampleFloat32(input, 48_000, 16_000);
    expect(resampled).toHaveLength(160);
    expect(resampled[0]).toBeCloseTo(0.25);
  });

  it("computes RMS level", () => {
    expect(computeRmsLevel(new Float32Array([0, 0, 0]))).toBe(0);
    expect(computeRmsLevel(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5);
  });
});

describe("createMicrophoneStream", () => {
  it("emits one 20 ms PCM16 frame (320 samples @ 16 kHz)", async () => {
    const chunks: { base64: string; byteLength: number; level: number }[] = [];
    await startMicrophone((chunk) => chunks.push(chunk));
    const context = FakeAudioContext.instances[0];

    feedSamples(context, new Float32Array(320).fill(0.5));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].byteLength).toBe(640);
    expect(chunks[0].level).toBeCloseTo(0.5);
    expect(decodePcm16Base64(chunks[0].base64)).toHaveLength(320);
  });

  it("splits arbitrary blocks into 20 ms frames and keeps the remainder", async () => {
    const chunks: { base64: string; byteLength: number; level: number }[] = [];
    await startMicrophone((chunk) => chunks.push(chunk));
    const context = FakeAudioContext.instances[0];

    feedSamples(context, new Float32Array(640).fill(0.1));
    expect(chunks).toHaveLength(2);

    feedSamples(context, new Float32Array(100).fill(0.1));
    expect(chunks).toHaveLength(2);

    feedSamples(context, new Float32Array(220).fill(0.1));
    expect(chunks).toHaveLength(3);
  });

  it("keeps sending zeroed frames while muted", async () => {
    const chunks: { base64: string; byteLength: number; level: number }[] = [];
    const microphone = await startMicrophone((chunk) => chunks.push(chunk));
    const context = FakeAudioContext.instances[0];

    microphone.setMuted(true);
    feedSamples(context, new Float32Array(320).fill(0.8));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].level).toBe(0);
    expect(chunks[0].base64).toBe(encodePcm16Base64(new Int16Array(320)));
  });

  it("stops tracks and closes the context", async () => {
    const microphone = await startMicrophone(() => {});
    const context = FakeAudioContext.instances[0];

    await microphone.stop();

    expect(fakeTracks[0].stop).toHaveBeenCalledTimes(1);
    expect(context.closed).toBe(true);
  });

  it("reports the settings the browser applied to the live track", async () => {
    const getSettings = vi.fn(() => ({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      sampleRate: 48_000,
    }));
    fakeTracks[0] = { stop: vi.fn(), getSettings };

    const microphone = await startMicrophone(() => {});

    expect(getSettings).toHaveBeenCalled();
    expect(microphone.settings).toEqual({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      sampleRate: 48_000,
    });
  });

  it("leaves settings undefined when the track cannot report them", async () => {
    fakeTracks[0] = { stop: vi.fn() };

    const microphone = await startMicrophone(() => {});

    expect(microphone.settings).toEqual({
      echoCancellation: undefined,
      noiseSuppression: undefined,
      autoGainControl: undefined,
      sampleRate: undefined,
    });
  });
});

describe("createPcmPlayer", () => {
  it("queues PCM16 frames on the audio context clock", () => {
    const player = createPcmPlayer({ sampleRate: 24_000 });
    const frame = encodePcm16Base64(new Int16Array(480).fill(1000));

    player.enqueue(frame);

    const context = FakeAudioContext.instances[0];
    expect(context.sampleRate).toBe(24_000);
    expect(context.sources).toHaveLength(1);
    expect(context.sources[0].start).toHaveBeenCalledTimes(1);
    expect(player.isPlaying()).toBe(true);
  });

  it("interrupt stops scheduled sources and clears playback", () => {
    const player = createPcmPlayer({ sampleRate: 24_000 });
    const frame = encodePcm16Base64(new Int16Array(240));
    player.enqueue(frame);
    player.enqueue(frame);

    const context = FakeAudioContext.instances[0];
    expect(context.sources).toHaveLength(2);

    player.interrupt();

    expect(context.sources[0].stop).toHaveBeenCalledTimes(1);
    expect(context.sources[1].stop).toHaveBeenCalledTimes(1);
    expect(player.isPlaying()).toBe(false);
  });

  it("closes the context on stop", async () => {
    const player = createPcmPlayer({ sampleRate: 24_000 });
    player.enqueue(encodePcm16Base64(new Int16Array(100)));
    const context = FakeAudioContext.instances[0];

    await player.stop();

    expect(context.closed).toBe(true);
  });
});
