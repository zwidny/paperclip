import express from "express";
import request from "supertest";
import type { Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import type { VoiceSessionService } from "../services/voice/voice-session-service.js";
import { voiceSessionRoutes } from "./voice-sessions.js";

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimental: async () => ({ enableChatConnectors: true }) }),
}));

const companyId = "11111111-1111-4111-8111-111111111111";
const speakerUrl = "http://speaker.test:8009";
const actor: Express.Request["actor"] = {
  type: "board",
  source: "session",
  userId: "signed-in-user",
  companyIds: [companyId],
};

function app() {
  const server = express();
  server.use(express.json({ limit: "10mb" }));
  server.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  server.use("/api", voiceSessionRoutes({} as Db, {} as VoiceSessionService));
  server.use(errorHandler);
  return server;
}

/** 20 ms of 16 kHz mono PCM16. */
function frame(bytes = 640): string {
  return Buffer.alloc(bytes, 1).toString("base64");
}

function enroll(chunks: string[]) {
  return request(app())
    .post(`/api/companies/${companyId}/voice-speaker/enroll`)
    .send({ audioChunks: chunks });
}

const originalSpeakerUrl = process.env.PAPERCLIP_VOICE_SPEAKER_URL;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, dim: 192 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalSpeakerUrl === undefined) delete process.env.PAPERCLIP_VOICE_SPEAKER_URL;
  else process.env.PAPERCLIP_VOICE_SPEAKER_URL = originalSpeakerUrl;
});

describe("POST /companies/:companyId/voice-speaker/enroll", () => {
  it("returns 503 when the speaker service is not configured", async () => {
    delete process.env.PAPERCLIP_VOICE_SPEAKER_URL;
    const response = await enroll([frame()]);
    expect(response.status).toBe(503);
    expect(response.body.error).toContain("not configured");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a recording shorter than one second", async () => {
    process.env.PAPERCLIP_VOICE_SPEAKER_URL = speakerUrl;
    const response = await enroll([frame()]);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain("at least one second");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forwards 250 frames as raw PCM to /enroll and returns the upstream body", async () => {
    process.env.PAPERCLIP_VOICE_SPEAKER_URL = speakerUrl;
    const chunks = Array.from({ length: 250 }, () => frame());
    const response = await enroll(chunks);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, dim: 192 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${speakerUrl}/enroll`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/octet-stream");
    expect(Buffer.isBuffer(init.body)).toBe(true);
    expect((init.body as Buffer).byteLength).toBe(250 * 640);
  });

  it("returns 502 when the upstream speaker service fails", async () => {
    process.env.PAPERCLIP_VOICE_SPEAKER_URL = speakerUrl;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const response = await enroll(Array.from({ length: 50 }, () => frame()));
    expect(response.status).toBe(502);
    expect(response.body.error).toContain("rejected the enrollment");
  });
});
