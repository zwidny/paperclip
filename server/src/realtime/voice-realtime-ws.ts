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
  createDbVoiceTaskBridge,
  type VoiceTaskBridge,
} from "../services/voice/voice-task-bridge.js";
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
  /** Conversation issue resolved from `?issueId=`, validated against the company. */
  paperclipVoiceIssueId?: string | null;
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
    /** Conversation issue the socket is bound to, when it validated. */
    issueId: string | null;
    taskBridge: VoiceTaskBridge | null;
  }) => VoiceRealtimeSessionHandle;
  /** Test seam: replace the DB-backed tool executor. */
  createTaskBridge?: (input: {
    companyId: string;
    userId: string;
    issueId: string | null;
  }) => VoiceTaskBridge | null;
  /** Test seam: replace the company-scoped issue lookup. */
  resolveIssueId?: (input: {
    companyId: string;
    issueId: string;
  }) => Promise<string | null>;
}

/**
 * Resolves `?issueId=` against the company. An unreadable or foreign issue is
 * treated as "no issue": the voice session still connects, but the write tools
 * are not offered.
 */
export async function resolveVoiceIssueId(
  db: Db,
  companyId: string,
  rawIssueId: string | null | undefined,
): Promise<string | null> {
  const candidate = rawIssueId?.trim();
  if (!candidate) return null;
  try {
    const { issueService } = await import("../services/issues.js");
    const issue = await issueService(db).getById(candidate);
    if (!issue || issue.companyId !== companyId) return null;
    return issue.id;
  } catch {
    return null;
  }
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

    const issueId = (req as IncomingMessageWithVoiceContext).paperclipVoiceIssueId ?? null;

    // Only a board user can speak for the person who owns the conversation. An
    // agent-authenticated socket gets the relay without tools rather than a
    // tool channel acting as the agent itself.
    const userId = context.actorType === "board" ? context.actorId : null;
    let taskBridge: VoiceTaskBridge | null = null;
    if (userId) {
      taskBridge = opts.createTaskBridge
        ? opts.createTaskBridge({ companyId: context.companyId, userId, issueId })
        : createDbVoiceTaskBridge({
            db,
            companyId: context.companyId,
            userId,
            issueId,
            logger: log,
          });
    } else {
      log.info(
        { companyId: context.companyId, actorType: context.actorType },
        "voice realtime: non-board actor, offering no tools",
      );
    }

    if (!issueId) {
      log.info(
        { companyId: context.companyId },
        "voice realtime: no bound issue, spawn_task/cancel_task are not offered",
      );
    }

    const session: VoiceRealtimeSessionHandle = opts.createSession
      ? opts.createSession({ companyId: context.companyId, context, issueId, taskBridge })
      : new VoiceRealtimeSession({
          companyId: context.companyId,
          client: socket,
          issueId,
          taskBridge,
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
        .then(async (context) => {
          if (!context) {
            rejectUpgrade(socket, "403 Forbidden", "forbidden");
            return;
          }

          if (!isWritableUpgradeSocket(socket)) {
            cleanupRawSocketListeners();
            return;
          }

          const requestedIssueId = url.searchParams.get("issueId");
          const resolveIssue = opts.resolveIssueId
            ? (candidate: string) => opts.resolveIssueId!({ companyId: context.companyId, issueId: candidate })
            : (candidate: string) => resolveVoiceIssueId(db, context.companyId, candidate);
          const issueId = requestedIssueId
            ? await resolveIssue(requestedIssueId)
            : null;
          if (requestedIssueId && !issueId) {
            log.info(
              { companyId: context.companyId, requestedIssueId },
              "voice realtime: requested issueId does not belong to this company; continuing without a bound issue",
            );
          }

          reqWithContext.paperclipVoiceUpgradeContext = context;
          reqWithContext.paperclipVoiceIssueId = issueId;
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
