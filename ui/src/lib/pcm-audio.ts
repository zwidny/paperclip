/**
 * PCM audio plumbing for the realtime voice panel.
 *
 * The Sophon realtime model is asymmetric: microphone input is PCM16 mono at
 * 16 kHz while the assistant audio comes back at 24 kHz. Both directions run
 * through this module so the panel never has to think about sample formats.
 *
 * Nothing here persists audio: captured frames are converted in memory and
 * played back through an AudioContext, then dropped.
 */

export const DEFAULT_MIC_SAMPLE_RATE = 16_000;
export const DEFAULT_PLAYBACK_SAMPLE_RATE = 24_000;
/** Frames are emitted every 20 ms, matching the server's silence keep-alive. */
export const AUDIO_FRAME_MS = 20;

const MIC_WORKLET_NAME = "paperclip-pcm-capture";

const MIC_WORKLET_SOURCE = `
class PaperclipPcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(MIC_WORKLET_NAME)}, PaperclipPcmCapture);
`;

export interface MicrophoneChunk {
  /** base64-encoded little-endian PCM16 at the stream sample rate. */
  base64: string;
  byteLength: number;
  /** 0..1 RMS of the captured frame; always 0 while muted. */
  level: number;
}

export interface MicrophoneStream {
  /** Releases the microphone tracks and closes the AudioContext. */
  stop(): Promise<void>;
  /**
   * Muting keeps the frame clock running: callers still receive zeroed PCM16
   * frames so the server never mistakes a pause for a new utterance.
   */
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  /** Last emitted frame level, 0 while muted. */
  getLevel(): number;
  /**
   * Constraints the browser actually applied to the live track, as reported by
   * `MediaStreamTrack.getSettings()`. Useful for diagnosing echo loops: a
   * browser may silently ignore a requested `echoCancellation`.
   */
  readonly settings: MicrophoneSettings;
}

export interface MicrophoneSettings {
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
  sampleRate?: number;
}

export interface MicrophoneStreamOptions {
  sampleRate?: number;
  frameMs?: number;
  onChunk: (chunk: MicrophoneChunk) => void;
}

export interface PcmPlayer {
  /** Queues one base64 PCM16 frame for seamless playback. */
  enqueue(base64: string): void;
  /** Stops everything currently scheduled and clears the queue. */
  interrupt(): void;
  /** interrupt() plus closes the AudioContext. */
  stop(): Promise<void>;
  isPlaying(): boolean;
}

export interface PcmPlayerOptions {
  sampleRate?: number;
}

function clampSample(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value;
}

/** Float32 [-1, 1] to little-endian PCM16, with clipping. */
export function float32ToPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = clampSample(samples[index]);
    pcm[index] = Math.round(value < 0 ? value * 0x8000 : value * 0x7fff);
  }
  return pcm;
}

/** PCM16 to Float32 [-1, 1] for Web Audio playback. */
export function pcm16ToFloat32(pcm: Int16Array): Float32Array<ArrayBuffer> {
  const samples = new Float32Array(pcm.length);
  for (let index = 0; index < pcm.length; index += 1) {
    samples[index] = pcm[index] / (pcm[index] < 0 ? 0x8000 : 0x7fff);
  }
  return samples;
}

export function encodePcm16Base64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function decodePcm16Base64(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pcm = new Int16Array(Math.floor(bytes.byteLength / 2));
  for (let index = 0; index < pcm.length; index += 1) {
    pcm[index] = view.getInt16(index * 2, true);
  }
  return pcm;
}

/** Linear-interpolation resampler; identity when the rates already match. */
export function resampleFloat32(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  if (fromRate <= 0 || toRate <= 0) return samples;
  const outputLength = Math.max(1, Math.floor((samples.length * toRate) / fromRate));
  const ratio = fromRate / toRate;
  const output = new Float32Array(outputLength);
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const leftIndex = Math.floor(position);
    const rightIndex = Math.min(leftIndex + 1, samples.length - 1);
    const fraction = position - leftIndex;
    output[index] = samples[leftIndex] * (1 - fraction) + samples[rightIndex] * fraction;
  }
  return output;
}

export function computeRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index] * samples[index];
  }
  return Math.min(1, Math.sqrt(sum / samples.length));
}

interface AudioContextCtor {
  new (options?: AudioContextOptions): AudioContext;
}

function resolveAudioContextCtor(): AudioContextCtor | null {
  const ctor = (globalThis as { AudioContext?: AudioContextCtor }).AudioContext;
  return typeof ctor === "function" ? ctor : null;
}

function createAudioContext(sampleRate: number): AudioContext {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) throw new Error("Web Audio is not available in this environment.");
  try {
    return new Ctor({ sampleRate });
  } catch {
    return new Ctor();
  }
}

function concatFloat32(left: Float32Array, right: Float32Array): Float32Array {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const merged = new Float32Array(left.length + right.length);
  merged.set(left, 0);
  merged.set(right, left.length);
  return merged;
}

/**
 * Captures the microphone as PCM16 frames. Prefers AudioWorklet and falls back
 * to the deprecated ScriptProcessorNode when the worklet module cannot load
 * (older browsers, strict CSP without blob:).
 */
export async function createMicrophoneStream(
  options: MicrophoneStreamOptions,
): Promise<MicrophoneStream> {
  const sampleRate = options.sampleRate ?? DEFAULT_MIC_SAMPLE_RATE;
  const frameMs = options.frameMs ?? AUDIO_FRAME_MS;
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));

  const mediaDevices = globalThis.navigator?.mediaDevices;
  if (!mediaDevices?.getUserMedia) {
    throw new Error("Microphone capture is not supported in this environment.");
  }

  const stream = await mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      // Keep echo cancellation (speaker leakage would otherwise feed the model
      // its own voice) but leave noise suppression and AGC off: together they
      // reshape the spectrum enough that the streaming VAD classifies the
      // owner's own speech as noise (measured 3% speech frames vs 76% on the
      // enrolment recording). Level is restored by the relay's input gain.
      // AEC stays on: without it the model hears its own speaker output and
      // interrupts itself. Noise suppression and AGC stay off because they reshape
      // the spectrum and the streaming VAD then reads the owner's speech as noise
      // (3% speech frames with all three on vs 76% on the enrolment recording).
      // The VAD threshold is lowered to compensate for what AEC does suppress.
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });

  const track = stream.getAudioTracks()[0];
  const reported = track?.getSettings?.() ?? {};
  // `getSettings()` is loosely typed and may hand back non-boolean values, so
  // only trust actual booleans/numbers when reporting what the browser applied.
  const asFlag = (value: unknown): boolean | undefined =>
    typeof value === "boolean" ? value : undefined;
  const settings: MicrophoneSettings = {
    echoCancellation: asFlag(reported.echoCancellation),
    noiseSuppression: asFlag(reported.noiseSuppression),
    autoGainControl: asFlag(reported.autoGainControl),
    sampleRate: typeof reported.sampleRate === "number" ? reported.sampleRate : undefined,
  };

  const context = createAudioContext(sampleRate);
  const source = context.createMediaStreamSource(stream);

  let stopped = false;
  let muted = false;
  let lastLevel = 0;
  let pending: Float32Array = new Float32Array(0);
  let workletNode: AudioWorkletNode | null = null;
  let scriptProcessor: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;

  const emitSamples = (rawSamples: Float32Array) => {
    if (stopped) return;
    const level = computeRmsLevel(rawSamples);
    const resampled = resampleFloat32(rawSamples, context.sampleRate, sampleRate);
    pending = concatFloat32(pending, resampled);

    while (pending.length >= frameSamples) {
      const frame = pending.slice(0, frameSamples);
      pending = pending.slice(frameSamples);
      const output = muted ? new Float32Array(frame.length) : frame;
      lastLevel = muted ? 0 : level;
      const pcm = float32ToPcm16(output);
      options.onChunk({
        base64: encodePcm16Base64(pcm),
        byteLength: pcm.byteLength,
        level: lastLevel,
      });
    }
  };

  const connectWorklet = async (): Promise<boolean> => {
    if (!context.audioWorklet?.addModule) return false;
    const moduleUrl = URL.createObjectURL(
      new Blob([MIC_WORKLET_SOURCE], { type: "application/javascript" }),
    );
    try {
      await context.audioWorklet.addModule(moduleUrl);
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    workletNode = new AudioWorkletNode(context, MIC_WORKLET_NAME);
    workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (event.data instanceof Float32Array) emitSamples(event.data);
    };
    silentGain = context.createGain();
    silentGain.gain.value = 0;
    source.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(context.destination);
    return true;
  };

  const connectScriptProcessor = () => {
    scriptProcessor = context.createScriptProcessor(4096, 1, 1);
    scriptProcessor.onaudioprocess = (event: AudioProcessingEvent) => {
      emitSamples(event.inputBuffer.getChannelData(0));
    };
    source.connect(scriptProcessor);
    scriptProcessor.connect(context.destination);
  };

  try {
    const workletReady = await connectWorklet();
    if (!workletReady) connectScriptProcessor();
  } catch {
    connectScriptProcessor();
  }

  await context.resume?.();

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        source.disconnect();
      } catch {
        // already disconnected
      }
      if (workletNode) {
        workletNode.port.onmessage = null;
        try {
          workletNode.disconnect();
        } catch {
          // already disconnected
        }
      }
      if (silentGain) {
        try {
          silentGain.disconnect();
        } catch {
          // already disconnected
        }
      }
      if (scriptProcessor) {
        scriptProcessor.onaudioprocess = null;
        try {
          scriptProcessor.disconnect();
        } catch {
          // already disconnected
        }
      }
      for (const track of stream.getTracks()) track.stop();
      try {
        await context.close();
      } catch {
        // already closed
      }
    },
    setMuted(nextMuted: boolean) {
      muted = nextMuted;
      if (muted) lastLevel = 0;
    },
    isMuted() {
      return muted;
    },
    getLevel() {
      return lastLevel;
    },
    settings,
  };
}

/**
 * Plays base64 PCM16 frames back-to-back. Frames are scheduled against the
 * AudioContext clock so a burst of `audio.delta` messages does not stutter.
 */
export function createPcmPlayer(options: PcmPlayerOptions = {}): PcmPlayer {
  const sampleRate = options.sampleRate ?? DEFAULT_PLAYBACK_SAMPLE_RATE;
  let context: AudioContext | null = null;
  let nextStartTime = 0;
  const sources = new Set<AudioBufferSourceNode>();

  const ensureContext = (): AudioContext => {
    if (!context) context = createAudioContext(sampleRate);
    return context;
  };

  const interrupt = () => {
    for (const source of sources) {
      try {
        source.stop();
      } catch {
        // already stopped
      }
      source.disconnect();
    }
    sources.clear();
    nextStartTime = 0;
  };

  return {
    enqueue(base64: string) {
      if (!base64) return;
      let pcm: Int16Array;
      try {
        pcm = decodePcm16Base64(base64);
      } catch {
        return;
      }
      if (pcm.length === 0) return;
      const ctx = ensureContext();
      // The context is usually created outside a user gesture (on the first
      // audio delta), which Chrome starts suspended.
      if (ctx.state === "suspended") void ctx.resume?.();
      const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
      buffer.copyToChannel(pcm16ToFloat32(pcm), 0);

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.02, nextStartTime);
      source.start(startAt);
      nextStartTime = startAt + pcm.length / sampleRate;
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        try {
          source.disconnect();
        } catch {
          // already disconnected
        }
      };
    },
    interrupt,
    async stop() {
      interrupt();
      if (context) {
        try {
          await context.close();
        } catch {
          // already closed
        }
        context = null;
      }
    },
    isPlaying() {
      return sources.size > 0;
    },
  };
}
