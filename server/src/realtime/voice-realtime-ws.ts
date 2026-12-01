/**
 * Same-origin WebSocket endpoint for realtime voice:
 *
 *   ws(s)://<server>/api/companies/:companyId/voice/realtime
 *
 * Admission reuses the live-events upgrade authorization (board session /
 * cloud tenant / company-scoped agent key) and then hands each socket to a
 * `VoiceRealtimeSession`, which owns the upstream Sophon connection. The
 * browser never talks to Sophon directly.
 */

import type { IncomingMessage, Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import type { Db } from "@paperclipai/db";
import type { DeploymentMode } from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { logger } from "../middleware/logger.js";
import { trackIdleWork } from "../services/task-admission.js";
import {
  VoiceRealtimeSession,
  type VoiceRealtimeClientSocket,
  type VoiceRealtimeLogger,
} from "../services/voice/realtime-session.js";
import {
  DEFAULT_SOPHON_REALTIME_MODEL,
  DEFAULT_SOPHON_REALTIME_URL,
  DEFAULT_VOICE_REALTIME_VOICE,
} from "../services/voice/sophon-protocol.js";
import {
  authorizeUpgrade,
  isWritableUpgradeSocket,
  rejectUpgrade,
  type CloudUpgradeActor,
  type UpgradeContext,
} from "./live-events-ws.js";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws") as {
  WebSocketServer: new (opts: { noServer: boolean; maxPayload: number }) => VoiceRealtimeWsServer;
};

const VOICE_REALTIME_PATH = /^\/api\/companies\/([^/]+)\/voice\/realtime$/;
// A single base64 audio frame is small, but clients may coalesce chunks.
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

interface VoiceRealtimeWsSocket extends VoiceRealtimeClientSocket {
  terminate(): void;
}

interface VoiceRealtimeWsServer {
  clients: Set<VoiceRealtimeWsSocket>;
  on(event: "connection", listener: (socket: VoiceRealtimeWsSocket, req: IncomingMessage) => void): void;
  on(event: "close", listener: () => void): void;
  close(callback?: (error?: Error) => void): void;
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (ws: VoiceRealtimeWsSocket) => void,
  ): void;
  emit(event: "connection", ws: VoiceRealtimeWsSocket, req: IncomingMessage): boolean;
}

interface IncomingMessageWithVoiceContext extends IncomingMessage {
  paperclipWebSocketHandled?: boolean;
  paperclipVoiceUpgradeContext?: UpgradeContext;
}

/** Minimal handle the server tracks per connection; replaced in tests. */
export interface VoiceRealtimeSessionHandle {
  start(): void;
  dispose(): void;
}

export interface VoiceRealtimeWebSocketServerOptions {
  deploymentMode: DeploymentMode;
  resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
  resolveCloudActor?: (req: IncomingMessage) => Promise<CloudUpgradeActor | null>;
  /** Upstream Sophon endpoint. Defaults to PAPERCLIP default. */
  sophonUrl?: string;
  /** Upstream model path. Defaults to PAPERCLIP default. */
  sophonModel?: string;
  /** Session voice. Defaults to chelsie. */
  voice?: string;
  /** Per-session instructions override. */
  instructions?: string;
  /** Bearer value presented upstream; Sophon accepts any local-only value. */
  apiKey?: string;
  logger?: VoiceRealtimeLogger;
  /** Test seam: build the per-connection session without touching Sophon. */
  createSession?: (input: {
    companyId: string;
    context: UpgradeContext;
  }) => VoiceRealtimeSessionHandle;
}

function parseVoiceCompanyId(pathname: string): string | null {
  const match = pathname.match(VOICE_REALTIME_PATH);
  if (!match) return null;

  try {
    const companyId = decodeURIComponent(match[1] ?? "");
    return companyId.length > 0 ? companyId : null;
  } catch {
    return null;
  }
}

export function setupVoiceRealtimeWebSocketServer(
  server: HttpServer,
  db: Db,
  opts: VoiceRealtimeWebSocketServerOptions,
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  const log = opts.logger ?? logger;

  wss.on("connection", (socket: VoiceRealtimeWsSocket, req: IncomingMessage) => {
    const context = (req as IncomingMessageWithVoiceContext).paperclipVoiceUpgradeContext;
    if (!context) {
      socket.close(1008, "missing context");
      return;
    }

    const session: VoiceRealtimeSessionHandle = opts.createSession
      ? opts.createSession({ companyId: context.companyId, context })
      : new VoiceRealtimeSession({
          companyId: context.companyId,
          client: socket,
          sophonUrl: opts.sophonUrl ?? DEFAULT_SOPHON_REALTIME_URL,
          model: opts.sophonModel ?? DEFAULT_SOPHON_REALTIME_MODEL,
          voice: opts.voice ?? DEFAULT_VOICE_REALTIME_VOICE,
          instructions: opts.instructions,
          apiKey: opts.apiKey,
          logger: log,
        });

    let disposed = false;
    const dispose = (reason: string) => {
      if (disposed) return;
      disposed = true;
      try {
        session.dispose();
      } catch (error) {
        log.warn({ err: error, companyId: context.companyId, reason }, "voice realtime session dispose failed");
      }
    };

    socket.on("close", () => dispose("client_closed"));
    socket.on("error", (error: Error) => {
      log.warn({ err: error, companyId: context.companyId }, "voice realtime websocket client error");
      dispose("client_error");
    });

    try {
      session.start();
    } catch (error) {
      log.warn({ err: error, companyId: context.companyId }, "voice realtime session failed to start");
      dispose("start_failed");
      socket.close(1011, "voice session failed");
    }
  });

  server.on("close", () => {
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reqWithContext = req as IncomingMessageWithVoiceContext;
    if (reqWithContext.paperclipWebSocketHandled) return;
    if (!req.url) return;

    const url = new URL(req.url, "http://localhost");
    const companyId = parseVoiceCompanyId(url.pathname);
    if (!companyId) return;

    // Claim the path before async auth so the live-events listener (mounted
    // after this one) does not destroy the pending upgrade socket.
    reqWithContext.paperclipWebSocketHandled = true;

    const onRawSocketError = (error: Error) => {
      log.warn({ err: error, path: url.pathname }, "voice websocket upgrade socket error");
    };
    const cleanupRawSocketListeners = () => {
      socket.off("error", onRawSocketError);
      socket.off("close", cleanupRawSocketListeners);
    };
    socket.on("error", onRawSocketError);
    socket.once("close", cleanupRawSocketListeners);

    // Upgrade admission precedes async authentication; an idle hold or socket
    // close must not make the accepted database writes vanish.
    void trackIdleWork(
      authorizeUpgrade(db, req, companyId, url, {
        deploymentMode: opts.deploymentMode,
        resolveSessionFromHeaders: opts.resolveSessionFromHeaders,
        resolveCloudActor: opts.resolveCloudActor,
      })
        .then((context) => {
          if (!context) {
            rejectUpgrade(socket, "403 Forbidden", "forbidden");
            return;
          }

          if (!isWritableUpgradeSocket(socket)) {
            cleanupRawSocketListeners();
            return;
          }

          reqWithContext.paperclipVoiceUpgradeContext = context;
          cleanupRawSocketListeners();
          wss.handleUpgrade(req, socket, head, (ws: VoiceRealtimeWsSocket) => {
            wss.emit("connection", ws, reqWithContext);
          });
        })
        .catch((error) => {
          log.error({ err: error, path: url.pathname }, "failed voice websocket upgrade authorization");
          rejectUpgrade(socket, "500 Internal Server Error", "upgrade failed");
        }),
    );
  });

  return wss;
}
