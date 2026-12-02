import { describe, expect, it, vi } from "vitest";
import {
  EchoSuppressor,
  type EchoSuppressorMode,
  type EchoSuppressorOptions,
} from "./echo-suppressor.js";

const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
const DELAY_100MS = 1_600;

function clampSample(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value;
}

function toPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = clampSample(samples[index]);
    pcm[index] = Math.round(value < 0 ? value * 0x8000 : value * 0x7fff);
  }
  return pcm;
}

/** Deterministic uniform noise in [-amplitude, amplitude]. */
function noise(length: number, seed: number, amplitude = 0.5): Float32Array {
  const out = new Float32Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    out[index] = ((state / 0x1_0000_0000) * 2 - 1) * amplitude;
  }
  return out;
}

/** Band-limited multi-tone signal; survives interpolation with little loss. */
function tones(length: number, rate: number): Float32Array {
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

function scale(samples: Float32Array, factor: number): Float32Array {
  const out = new Float32Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    out[index] = samples[index] * factor;
  }
  return out;
}

function slice(samples: Float32Array, start: number, end: number): Float32Array {
  return samples.slice(start, end);
}

/** Same linear interpolation the suppressor uses, kept independent here. */
function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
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

/** Uplink frame that is the playback segment ending 100 ms before the frame. */
function echoFrame(history: Float32Array, amplitude = 0.3): Int16Array {
  const end = history.length - DELAY_100MS;
  return toPcm16(scale(slice(history, end - FRAME_SAMPLES, end), amplitude));
}

function makeSuppressor(mode: EchoSuppressorMode, extra: Pick<EchoSuppressorOptions, "logger"> = {}) {
  return new EchoSuppressor({ mode, ...extra });
}

describe("EchoSuppressor", () => {
  it("flags a delayed, attenuated copy of the playback as echo", () => {
    const history = noise(3_000, 1);
    const suppressor = makeSuppressor("on");
    suppressor.pushPlayback(toPcm16(history), 16_000);

    const frame = echoFrame(history);
    const result = suppressor.processUplink(frame, 16_000);

    expect(result.maxNcc).toBeGreaterThan(0.9);
    expect(result.withheld).toBe(true);
    expect(result.pcm16).not.toBe(frame);
    expect(result.pcm16.length).toBe(frame.length);
    expect(Array.from(result.pcm16).every((sample) => sample === 0)).toBe(true);
  });

  it("forwards uncorrelated speech untouched", () => {
    const suppressor = makeSuppressor("on");
    suppressor.pushPlayback(toPcm16(noise(3_000, 1)), 16_000);

    const frame = toPcm16(scale(noise(FRAME_SAMPLES, 2), 0.3));
    const result = suppressor.processUplink(frame, 16_000);

    expect(result.maxNcc).toBeLessThan(0.3);
    expect(result.withheld).toBe(false);
    expect(result.pcm16).toBe(frame);
  });

  it("never withholds a frame below the energy floor", () => {
    const history = noise(3_000, 1);
    const suppressor = makeSuppressor("on");
    suppressor.pushPlayback(toPcm16(history), 16_000);

    const quiet = toPcm16(scale(slice(history, 0, FRAME_SAMPLES), 0.002));
    const result = suppressor.processUplink(quiet, 16_000);

    expect(result.withheld).toBe(false);
    expect(result.pcm16).toBe(quiet);
  });

  it("never withholds when the playback history is empty", () => {
    const suppressor = makeSuppressor("on");
    const frame = toPcm16(scale(noise(FRAME_SAMPLES, 3), 0.3));
    const result = suppressor.processUplink(frame, 16_000);

    expect(result.maxNcc).toBe(0);
    expect(result.withheld).toBe(false);
    expect(result.pcm16).toBe(frame);
  });

  it("only observes in observe mode, even on a perfect match", () => {
    const history = noise(3_000, 1);
    const debug = vi.fn();
    const suppressor = makeSuppressor("observe", { logger: { debug } });
    suppressor.pushPlayback(toPcm16(history), 16_000);

    const frame = echoFrame(history);
    const result = suppressor.processUplink(frame, 16_000);

    expect(result.maxNcc).toBeGreaterThan(0.9);
    expect(result.withheld).toBe(false);
    expect(result.pcm16).toBe(frame);
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0]![0]).toMatchObject({ withheld: true, threshold: 0.6 });
  });

  it("still matches when the playback arrives at 24 kHz", () => {
    const source = tones(4_000, 16_000);
    const playback24k = resample(source, 16_000, 24_000);

    const suppressor = makeSuppressor("on");
    suppressor.pushPlayback(toPcm16(playback24k), 24_000);

    const end = source.length - DELAY_100MS;
    const frame = toPcm16(scale(slice(source, end - FRAME_SAMPLES, end), 0.3));
    const result = suppressor.processUplink(frame, 16_000);

    expect(result.maxNcc).toBeGreaterThan(0.7);
    expect(result.withheld).toBe(true);
  });
});
