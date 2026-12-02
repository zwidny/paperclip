import { afterEach, describe, expect, it, vi } from "vitest";
import { SpeakerGate } from "./speaker-gate.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response;
}

describe("SpeakerGate", () => {
  it("is disabled without a configured url and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const gate = new SpeakerGate({ url: "" });

    expect(gate.enabled).toBe(false);
    await expect(gate.verify(new Int16Array(320))).resolves.toEqual({
      pass: true,
      score: null,
      speech: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the parsed pass and score from a 200 response", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ pass: false, score: 0.1 }));
    vi.stubGlobal("fetch", fetchMock);

    const gate = new SpeakerGate({ url: "http://paperclip-speaker:8009" });
    const pcm16 = new Int16Array(4_800).fill(1234);

    await expect(gate.verify(pcm16)).resolves.toEqual({ pass: false, score: 0.1, speech: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://paperclip-speaker:8009/verify");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/octet-stream",
    );
    const body = init.body as Buffer;
    expect(body.byteLength).toBe(4_800 * 2);
    expect(body.readInt16LE(0)).toBe(1234);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("fails open on a non-2xx response and throttles the warning", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}, 500));
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.fn();

    const gate = new SpeakerGate({
      url: "http://paperclip-speaker:8009",
      logger: { warn },
    });

    await expect(gate.verify(new Int16Array(320))).resolves.toEqual({
      pass: true,
      score: null,
      speech: true,
    });
    await expect(gate.verify(new Int16Array(320))).resolves.toEqual({
      pass: true,
      score: null,
      speech: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Two failures inside the 10 s throttle window produce one warning.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("fails open when the request aborts with TimeoutError", async () => {
    const timeout = Object.assign(new Error("The operation was aborted"), {
      name: "TimeoutError",
    });
    const fetchMock = vi.fn(async () => {
      throw timeout;
    });
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.fn();

    const gate = new SpeakerGate({
      url: "http://paperclip-speaker:8009",
      timeoutMs: 10,
      logger: { warn },
    });

    await expect(gate.verify(new Int16Array(320))).resolves.toEqual({
      pass: true,
      score: null,
      speech: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("fails open on malformed JSON", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
    } as unknown as Response));
    vi.stubGlobal("fetch", fetchMock);

    const gate = new SpeakerGate({ url: "http://paperclip-speaker:8009" });

    await expect(gate.verify(new Int16Array(320))).resolves.toEqual({
      pass: true,
      score: null,
      speech: true,
    });
  });

  it("forwards a non-speech verdict from the service", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ speech: false, pass: true, score: 0.486, threshold: 0.4 }));
    vi.stubGlobal("fetch", fetchMock);

    const gate = new SpeakerGate({ url: "http://paperclip-speaker:8009" });

    await expect(gate.verify(new Int16Array(4_800))).resolves.toEqual({
      pass: true,
      score: 0.486,
      speech: false,
    });
  });

  it("treats a missing speech field as speech for older services", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ pass: true, score: 0.6 }));
    vi.stubGlobal("fetch", fetchMock);

    const gate = new SpeakerGate({ url: "http://paperclip-speaker:8009" });

    await expect(gate.verify(new Int16Array(4_800))).resolves.toEqual({
      pass: true,
      score: 0.6,
      speech: true,
    });
  });

  it("treats a non-boolean speech field as speech", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ speech: "no", pass: false, score: 0.1 }));
    vi.stubGlobal("fetch", fetchMock);

    const gate = new SpeakerGate({ url: "http://paperclip-speaker:8009" });

    await expect(gate.verify(new Int16Array(4_800))).resolves.toEqual({
      pass: false,
      score: 0.1,
      speech: true,
    });
  });
});
