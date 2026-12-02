/**
 * Speaker verification gate for the voice uplink.
 *
 * Each 300 ms window of 16 kHz PCM16 is sent to the local speaker service; a
 * window that does not match the registered owner is replaced with silence so
 * other voices, mouse clicks and keyboard noise never reach the upstream
 * duplex engine.
 *
 * The gate fails open: a timeout, a network error or a malformed response
 * forwards the audio unchanged. A broken verification service must not make the
 * microphone unusable.
 */

/** Minimum time between two `logger.warn` calls; one window every 20 ms must
 *  not turn a dead service into a flood of identical warnings. */
const DEFAULT_WARN_THROTTLE_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 800;

export interface SpeakerGateOptions {
  /** Base URL of the speaker service, e.g. http://paperclip-speaker:8009. Empty disables the gate. */
  url?: string | null;
  timeoutMs?: number;
  logger?: { warn?: (obj: unknown, msg?: string) => void };
}

export interface SpeakerVerification {
  /** true → forward the window; false → replace it with silence. */
  pass: boolean;
  /** Similarity score from the service, or null when it was not available. */
  score: number | null;
  /** false → the window carried no speech (mouse, keys, footsteps). Non-speech
   *  has no meaning and must never interrupt a reply, whatever `pass` says. */
  speech: boolean;
}

/** True when `raw` is a non-empty string `new URL()` accepts. */
function parseBaseUrl(raw: string): string | null {
  if (!raw) return null;
  try {
    // The path of the configured URL is not used; `/verify` is always appended.
    new URL(raw);
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export class SpeakerGate {
  private readonly baseUrl: string | null;
  private readonly timeoutMs: number;
  private readonly logger: SpeakerGateOptions["logger"];
  /** Last successful warning time, used to throttle repeated failures. */
  private lastWarnAt = 0;

  constructor(options: SpeakerGateOptions) {
    this.baseUrl = parseBaseUrl(options.url?.trim() ?? "");
    this.timeoutMs =
      typeof options.timeoutMs === "number"
      && Number.isFinite(options.timeoutMs)
      && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.logger = options.logger;
  }

  get enabled(): boolean {
    return this.baseUrl !== null;
  }

  /**
   * true → forward the window; false → replace it with silence.
   * Fails open (true) on timeout/network/parse errors: a broken verification
   * service must not make the microphone unusable. `speech` defaults to true so
   * an older service that does not report it keeps the old behaviour.
   */
  async verify(pcm16: Int16Array): Promise<SpeakerVerification> {
    if (!this.baseUrl) return { pass: true, score: null, speech: true };
    // An empty buffer carries no voice to judge and would only waste a request.
    if (pcm16.length === 0) return { pass: true, score: null, speech: true };

    // Copy the samples. `Buffer.from(arrayBuffer, ...)` is a *view* over the
    // window's memory; the request reads it asynchronously, and a view over an
    // Int16Array that is later reused/collected can reach the socket as zeros
    // (observed in the field: the relay saw 318/320 non-zero samples while the
    // service received an all-zero body).
    const body = Buffer.allocUnsafe(pcm16.byteLength);
    Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).copy(body);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/verify`, {
        method: "POST",
        body: body as unknown as RequestInit["body"],
        headers: { "Content-Type": "application/octet-stream" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      this.warn({ err: error }, "voice speaker verification request failed; failing open");
      return { pass: true, score: null, speech: true };
    }

    if (!response.ok) {
      this.warn(
        { status: response.status },
        "voice speaker verification returned a non-2xx status; failing open",
      );
      return { pass: true, score: null, speech: true };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      this.warn({ err: error }, "voice speaker verification returned invalid JSON; failing open");
      return { pass: true, score: null, speech: true };
    }

    const pass = (payload as { pass?: unknown } | null)?.pass;
    if (typeof pass !== "boolean") {
      this.warn(
        { payload },
        "voice speaker verification returned no boolean `pass`; failing open",
      );
      return { pass: true, score: null, speech: true };
    }
    const rawScore = (payload as { score?: unknown }).score;
    // A service that predates the VAD field reports no `speech`; treat the
    // window as speech so the old pass-only behaviour is preserved.
    const rawSpeech = (payload as { speech?: unknown }).speech;
    return {
      pass,
      score: typeof rawScore === "number" ? rawScore : null,
      speech: typeof rawSpeech === "boolean" ? rawSpeech : true,
    };
  }

  /** Emits at most one warning per throttle window, regardless of how many
   *  windows fail in that time. */
  private warn(obj: unknown, msg: string): void {
    const now = Date.now();
    if (now - this.lastWarnAt < DEFAULT_WARN_THROTTLE_MS) return;
    this.lastWarnAt = now;
    this.logger?.warn?.(obj, msg);
  }
}
