/**
 * Detects the assistant's own TTS playback inside the uplink microphone stream.
 *
 * The relay plays 24 kHz PCM16 to the browser and receives 16 kHz PCM16 back
 * from the microphone. On a speaker setup the microphone hears that playback
 * again, so the model transcribes itself and interrupts the user. A frame is
 * classified as echo when the normalized cross-correlation between it and the
 * recent playback history (searching a 0..500 ms delay window) is high enough.
 *
 * Only frames classified as echo are replaced with silence. Everything else is
 * forwarded untouched, so a real human interruption still reaches the model on
 * the very first frame.
 *
 * Costs O(frameSamples x delayCount) per frame (320 x 26 for a 20 ms frame at
 * 16 kHz) and keeps no timers or persisted state.
 */

export type EchoSuppressorMode = "off" | "observe" | "on";

export interface EchoSuppressorLogger {
  debug?: (obj: unknown, msg?: string) => void;
}

export interface EchoSuppressorOptions {
  mode: EchoSuppressorMode;
  /** Correlation above which a frame is considered our own playback. */
  threshold?: number;
  /** RMS below which an uplink frame is treated as silence (not speech). */
  energyFloor?: number;
  /** Search window for the playback->microphone delay. */
  maxDelayMs?: number;
  logger?: EchoSuppressorLogger;
}

export interface EchoSuppressorResult {
  /** The frame to forward (a zeroed copy when `withheld`). */
  pcm16: Int16Array;
  withheld: boolean;
  /** Highest normalized cross-correlation found in the delay window. */
  maxNcc: number;
}

/** Uplink frames and the correlation window are always 16 kHz. */
const TARGET_SAMPLE_RATE = 16_000;
/** Delay search resolution; 20 ms matches the relay's frame cadence. */
const DELAY_STEP_MS = 20;
/** Extra history past `maxDelayMs` so a delayed frame still has a full window. */
const TAIL_MARGIN_MS = 40;
const DEFAULT_THRESHOLD = 0.6;
const DEFAULT_ENERGY_FLOOR = 0.005;
const DEFAULT_MAX_DELAY_MS = 500;
/** Guards `ncc` against a zero-variance segment or frame. */
const EPSILON = 1e-12;

/**
 * Linear-interpolation resampler, deliberately kept private to the server:
 * the browser panel owns its own copy and the server must not import `ui/`.
 */
function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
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

function pcm16ToFloat32(pcm16: Int16Array): Float32Array {
  const samples = new Float32Array(pcm16.length);
  for (let index = 0; index < pcm16.length; index += 1) {
    samples[index] = pcm16[index] / 32768;
  }
  return samples;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index] * samples[index];
  }
  return Math.sqrt(sum / samples.length);
}

export class EchoSuppressor {
  private readonly mode: EchoSuppressorMode;
  private readonly threshold: number;
  private readonly energyFloor: number;
  private readonly maxDelayMs: number;
  private readonly logger: EchoSuppressorLogger | null;
  /** Fixed-capacity history of the most recent playback, at 16 kHz. */
  private readonly playback: Float32Array;
  /** Number of valid samples in `playback`; they live at the tail. */
  private length = 0;

  constructor(options: EchoSuppressorOptions) {
    this.mode = options.mode;
    this.threshold = options.threshold ?? DEFAULT_THRESHOLD;
    this.energyFloor = options.energyFloor ?? DEFAULT_ENERGY_FLOOR;
    this.maxDelayMs = Math.max(DELAY_STEP_MS, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
    this.logger = options.logger ?? null;

    const capacityMs = this.maxDelayMs + TAIL_MARGIN_MS;
    this.playback = new Float32Array(
      Math.max(1, Math.round((TARGET_SAMPLE_RATE * capacityMs) / 1000)),
    );
  }

  /** Feed a chunk of played PCM (16-bit mono) as it goes out to the browser. */
  pushPlayback(pcm16: Int16Array, sampleRateHz: number): void {
    if (pcm16.length === 0 || !Number.isFinite(sampleRateHz) || sampleRateHz <= 0) return;
    const floats = pcm16ToFloat32(pcm16);
    const resampled = resampleLinear(floats, sampleRateHz, TARGET_SAMPLE_RATE);
    this.append(resampled);
  }

  /**
   * Decide what to do with one uplink frame (16-bit mono @ 16 kHz).
   * Returns the original frame when `withheld === false`, otherwise a zeroed
   * copy of the same length.
   */
  processUplink(pcm16: Int16Array, sampleRateHz: number): EchoSuppressorResult {
    const unchanged: EchoSuppressorResult = { pcm16, withheld: false, maxNcc: 0 };
    if (this.mode === "off" || this.length === 0 || pcm16.length === 0) return unchanged;

    // A frame at another rate cannot be compared with 16 kHz history; let the
    // caller keep its existing behaviour instead of guessing.
    if (sampleRateHz !== TARGET_SAMPLE_RATE) return unchanged;

    const frame = pcm16ToFloat32(pcm16);
    const rms = computeRms(frame);
    // Silence carries no evidence either way; never suppress it.
    if (rms < this.energyFloor) return unchanged;

    const maxNcc = this.correlationOverDelayWindow(frame);

    if (this.mode === "observe") {
      this.logger?.debug?.(
        { maxNcc, threshold: this.threshold, rms, withheld: maxNcc >= this.threshold },
        "voice echo observation",
      );
      return { pcm16, withheld: false, maxNcc };
    }

    if (maxNcc >= this.threshold) {
      return { pcm16: new Int16Array(pcm16.length), withheld: true, maxNcc };
    }
    return { pcm16, withheld: false, maxNcc };
  }

  /** Appends to the fixed-capacity tail, dropping the oldest samples. */
  private append(samples: Float32Array): void {
    const capacity = this.playback.length;
    const incoming = samples.length >= capacity
      ? samples.subarray(samples.length - capacity)
      : samples;

    const overflow = this.length + incoming.length - capacity;
    if (overflow > 0) {
      this.playback.copyWithin(0, overflow, this.length);
      this.length -= overflow;
    }
    this.playback.set(incoming, this.length);
    this.length += incoming.length;
  }

  /** Max NCC over the 0..maxDelayMs window, 20 ms apart. */
  private correlationOverDelayWindow(frame: Float32Array): number {
    const frameEnergy = sumSquares(frame, 0, frame.length);
    if (frameEnergy <= EPSILON) return 0;

    const frameLength = frame.length;
    const stepSamples = Math.max(1, Math.round((TARGET_SAMPLE_RATE * DELAY_STEP_MS) / 1000));
    const maxDelaySamples = Math.round((TARGET_SAMPLE_RATE * this.maxDelayMs) / 1000);
    let maxNcc = 0;

    for (let delay = 0; delay <= maxDelaySamples; delay += stepSamples) {
      const end = this.length - delay;
      const start = end - frameLength;
      if (start < 0 || end > this.length) continue;

      let dot = 0;
      let segmentEnergy = 0;
      for (let index = 0; index < frameLength; index += 1) {
        const x = this.playback[start + index];
        dot += x * frame[index];
        segmentEnergy += x * x;
      }
      if (segmentEnergy <= EPSILON) continue;

      const ncc = dot / Math.sqrt(segmentEnergy * frameEnergy);
      if (ncc > maxNcc) maxNcc = ncc;
    }
    return maxNcc;
  }
}

function sumSquares(samples: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let index = start; index < end; index += 1) {
    sum += samples[index] * samples[index];
  }
  return sum;
}
