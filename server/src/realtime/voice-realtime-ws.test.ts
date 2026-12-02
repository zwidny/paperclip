import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { Db } from "@paperclipai/db";
import { setupVoiceRealtimeWebSocketServer } from "./voice-realtime-ws.js";

const COMPANY_ID = "company-1";
const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

interface ParsedMessage {
  raw: string;
  json: Record<string, unknown> | null;
}

type MessagePredicate = (message: ParsedMessage) => boolean;

/** Buffers frames so a test can await one even if it arrived first. */
function messageQueue(ws: WebSocket) {
  const queue: ParsedMessage[] = [];
  const waiters: Array<{ predicate: MessagePredicate; resolve: (message: ParsedMessage) => void }> = [];

  ws.on("message", (data) => {
    const raw = data.toString();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }
    const message: ParsedMessage = { raw, json };
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      waiter!.resolve(message);
      return;
    }
    queue.push(message);
  });

  return {
    next(predicate: MessagePredicate = () => true, timeoutMs = 4000): Promise<ParsedMessage> {
      const queuedIndex = queue.findIndex(predicate);
      if (queuedIndex >= 0) {
        const [message] = queue.splice(queuedIndex, 1);
        return Promise.resolve(message!);
      }
      return new Promise<ParsedMessage>((resolve, reject) => {
        const waiter = {
          predicate,
          resolve: (message: ParsedMessage) => {
            clearTimeout(timer);
            resolve(message);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error("timed out waiting for websocket message"));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

/** Authenticated-mode DB stub: any user is an active member of COMPANY_ID. */
function createFakeDb(): Db {
  return {
    select: () => ({
      from: () => ({
        where: async () => [{ companyId: COMPANY_ID }],
      }),
    }),
  } as unknown as Db;
}

function waitForConnection(wss: WebSocketServer): Promise<WebSocket> {
  return new Promise((resolve) => wss.once("connection", (socket) => resolve(socket)));
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function openClient(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

describe("voice realtime websocket server", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const task of cleanup.splice(0).reverse()) {
      await task();
    }
  });

  async function startFixture(options: {
    authenticated?: boolean;
    issueIds?: Record<string, string | null>;
    onSession?: (input: { issueId: string | null; hasBridge: boolean }) => void;
  } = {}) {
    const sophon = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanup.push(() => new Promise<void>((resolve) => sophon.close(() => resolve())));
    await new Promise<void>((resolve) => sophon.once("listening", () => resolve()));
    const sophonPort = (sophon.address() as AddressInfo).port;

    const authenticated = options.authenticated ?? true;
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    setupVoiceRealtimeWebSocketServer(server, createFakeDb(), {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => (
        authenticated ? ({ user: { id: "user-1" } } as never) : null
      ),
      sophonUrl: `ws://127.0.0.1:${sophonPort}/v1/realtime`,
      sophonModel: "/data/models/Sophon-Realtime-32B-Flash-bf16",
      voice: "chelsie",
      logger: silentLogger,
      resolveIssueId: async ({ issueId }) => options.issueIds?.[issueId] ?? null,
      createTaskBridge: ({ issueId }) => (issueId ? ({} as never) : null),
      createSession: options.onSession
        ? ({ issueId, taskBridge }) => {
            options.onSession!({ issueId, hasBridge: Boolean(taskBridge) });
            return { start: () => {}, dispose: () => {} };
          }
        : undefined,
    });
    const port = await listen(server);
    cleanup.push(() => closeServer(server));

    return {
      sophon,
      voiceUrl: `ws://127.0.0.1:${port}/api/companies/${COMPANY_ID}/voice/realtime`,
    };
  }

  it("rejects an unauthenticated upgrade with 403", async () => {
    const { voiceUrl } = await startFixture({ authenticated: false });

    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(voiceUrl);
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => reject(new Error("expected the upgrade to be rejected")));
      ws.once("error", () => {
        // `unexpected-response` fires first; ignore the follow-up error.
      });
    });

    expect(status).toBe(403);
  });

  it("forwards session.update upstream and relays session.updated back", async () => {
    const { sophon, voiceUrl } = await startFixture();
    const upstreamConnected = waitForConnection(sophon);

    const client = await openClient(voiceUrl);
    cleanup.push(() => client.terminate());
    const clientQueue = messageQueue(client);

    const upstream = await upstreamConnected;
    cleanup.push(() => upstream.terminate());
    const upstreamQueue = messageQueue(upstream);

    const update = await upstreamQueue.next((message) => message.json?.type === "session.update");
    const session = update.json?.session as Record<string, unknown>;
    expect(session).toMatchObject({
      modalities: ["text", "audio"],
      voice: "chelsie",
      input_audio_format: "pcm_f32le",
      output_audio_format: "pcm16",
      input_audio_transcription: { model: "whisper-1" },
      turn_detection: { type: "server_vad" },
    });
    expect(typeof session.instructions).toBe("string");

    upstream.send(JSON.stringify({
      type: "session.updated",
      session: { active_response_id: null, turn_state: "idle", epoch: 3 },
    }));

    const relayed = await clientQueue.next((message) => message.json?.type === "session.updated");
    expect(relayed.json?.session).toMatchObject({ turn_state: "idle", epoch: 3 });
  });

  it("forwards client frames to Sophon", async () => {
    const { sophon, voiceUrl } = await startFixture();
    const upstreamConnected = waitForConnection(sophon);

    const client = await openClient(voiceUrl);
    cleanup.push(() => client.terminate());

    const upstream = await upstreamConnected;
    cleanup.push(() => upstream.terminate());
    const upstreamQueue = messageQueue(upstream);
    await upstreamQueue.next((message) => message.json?.type === "session.update");

    client.send(JSON.stringify({ type: "input_audio_buffer.append", audio: "AAAA" }));

    const forwarded = await upstreamQueue.next(
      (message) => message.json?.type === "input_audio_buffer.append",
    );
    // The relay normalizes browser PCM16 to 16 kHz f32le before forwarding.
    expect(forwarded.json?.format).toBe("pcm_f32le");
    expect(forwarded.json?.sample_rate_hz).toBe(16000);
    const bytes = Buffer.from(String(forwarded.json?.audio), "base64");
    expect(bytes.length).toBe(4);
  });

  it("closes the upstream connection when the client disconnects", async () => {
    const { sophon, voiceUrl } = await startFixture();
    const upstreamConnected = waitForConnection(sophon);

    const client = await openClient(voiceUrl);
    const upstream = await upstreamConnected;
    cleanup.push(() => upstream.terminate());

    const upstreamClosed = new Promise<void>((resolve) => upstream.once("close", () => resolve()));
    client.close();
    await upstreamClosed;

    expect(upstream.readyState).toBe(WebSocket.CLOSED);
  });

  it("closes the client with 1011 when the upstream disconnects", async () => {
    const { sophon, voiceUrl } = await startFixture();
    const upstreamConnected = waitForConnection(sophon);

    const client = await openClient(voiceUrl);
    cleanup.push(() => client.terminate());
    const clientQueue = messageQueue(client);

    const upstream = await upstreamConnected;
    await messageQueue(upstream).next((message) => message.json?.type === "session.update");

    const closed = new Promise<number>((resolve) => {
      client.once("close", (code) => resolve(code));
    });
    upstream.close(1011, "upstream gone");

    expect(await closed).toBe(1011);
    const errorFrame = await clientQueue.next((message) => message.json?.type === "error");
    expect(errorFrame.json?.error).toMatchObject({ type: "sophon_disconnected" });
  });

  it("hands a validated issueId and task bridge to the session", async () => {
    const seen: Array<{ issueId: string | null; hasBridge: boolean }> = [];
    const { voiceUrl } = await startFixture({
      issueIds: { "issue-uuid": "issue-uuid" },
      onSession: (input) => seen.push(input),
    });

    const client = await openClient(`${voiceUrl}?issueId=issue-uuid`);
    cleanup.push(() => client.terminate());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(seen).toEqual([{ issueId: "issue-uuid", hasBridge: true }]);
  });

  it("drops an issueId that does not belong to the company and offers no write tools", async () => {
    const seen: Array<{ issueId: string | null; hasBridge: boolean }> = [];
    const { voiceUrl } = await startFixture({
      issueIds: { "foreign-issue": null },
      onSession: (input) => seen.push(input),
    });

    const client = await openClient(`${voiceUrl}?issueId=foreign-issue`);
    cleanup.push(() => client.terminate());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(seen).toEqual([{ issueId: null, hasBridge: false }]);
  });
});
