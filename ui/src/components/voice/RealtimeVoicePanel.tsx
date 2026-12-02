/**
 * Floating panel for full-duplex realtime voice on a task.
 *
 * Audio path: microphone → PCM16 @ 16 kHz frames → relay; assistant audio
 * comes back as PCM16 @ 24 kHz and is queued for playback. The microphone keeps
 * streaming zeroed frames while muted and while the assistant speaks, because
 * the server relies on a continuous input clock for VAD and barge-in.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, MicOff, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { enrollVoiceSpeaker } from "@/api/voiceSessions";
import { cn } from "@/lib/utils";
import {
  DEFAULT_MIC_SAMPLE_RATE,
  DEFAULT_PLAYBACK_SAMPLE_RATE,
  createMicrophoneStream,
  createPcmPlayer,
  type MicrophoneSettings,
  type MicrophoneStream,
  type PcmPlayer,
} from "@/lib/pcm-audio";
import {
  VoiceRealtimeClient,
  type VoiceRealtimeConnectionState,
  type VoiceRealtimeError,
} from "@/lib/voice-realtime-client";

/** RMS above which user speech is treated as barge-in while audio is playing. */
const BARGE_IN_LEVEL = 0.02;
/** Consecutive 20 ms frames above the threshold before cancelling playback (60 ms). */
const BARGE_IN_FRAMES = 3;
const LEVEL_POLL_MS = 100;
const METER_BARS = 12;
const MAX_TRANSCRIPT_TURNS = 8;
/** Voiceprint enrollment records 5 s (250 frames of 20 ms) through the live mic. */
const ENROLL_SECONDS = 5;
/** Hard cap from the server contract: 10 s of 20 ms frames. */
const ENROLL_MAX_FRAMES = 600;

type EnrollState = "idle" | "recording" | "uploading" | "done" | "error";

const STATUS_LABELS: Record<VoiceRealtimeConnectionState, string> = {
  idle: "准备中…",
  connecting: "连接中…",
  listening: "正在聆听…",
  thinking: "正在思考…",
  speaking: "正在播报…",
  reconnecting: "正在重新连接…",
  error: "连接出错",
  closed: "已结束",
};

const TOOL_LABELS: Record<string, string> = {
  spawn_task: "正在创建任务…",
  get_task_status: "正在查询任务状态…",
  cancel_task: "正在取消任务…",
  respond_permission: "正在处理审批…",
};

function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? "正在执行工具…";
}

function toVoiceError(error: unknown): VoiceRealtimeError {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "无法访问麦克风。";
  return { type: "microphone_unavailable", message, fatal: true };
}

export interface RealtimeVoicePanelProps {
  companyId: string;
  issueId: string;
  onClose: () => void;
}

export function RealtimeVoicePanel({ companyId, issueId, onClose }: RealtimeVoicePanelProps) {
  const [status, setStatus] = useState<VoiceRealtimeConnectionState>("connecting");
  const [error, setError] = useState<VoiceRealtimeError | null>(null);
  const [muted, setMuted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [level, setLevel] = useState(0);
  const [turns, setTurns] = useState<string[]>([]);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [toolNote, setToolNote] = useState<string | null>(null);
  const [micSettings, setMicSettings] = useState<MicrophoneSettings | null>(null);
  const [enrollState, setEnrollState] = useState<EnrollState>("idle");
  const [enrollSeconds, setEnrollSeconds] = useState(0);
  const [enrollError, setEnrollError] = useState<string | null>(null);

  const clientRef = useRef<VoiceRealtimeClient | null>(null);
  const micRef = useRef<MicrophoneStream | null>(null);
  const playerRef = useRef<PcmPlayer | null>(null);
  const playingRef = useRef(false);
  const micLevelRef = useRef(0);
  const bargeInFramesRef = useRef(0);
  /** Drop audio that was already in flight when a barge-in cancelled the reply. */
  const cancelGuardUntilRef = useRef(0);
  const onCloseRef = useRef(onClose);
  const mountedRef = useRef(true);
  const enrollChunksRef = useRef<string[]>([]);
  const enrollRecordingRef = useRef(false);
  const enrollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const enrollStopRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enrollFinishRef = useRef<() => void>(() => {});

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (enrollIntervalRef.current) clearInterval(enrollIntervalRef.current);
      if (enrollStopRef.current) clearTimeout(enrollStopRef.current);
      enrollIntervalRef.current = null;
      enrollStopRef.current = null;
      enrollRecordingRef.current = false;
    };
  }, []);

  const clearEnrollTimers = useCallback(() => {
    if (enrollIntervalRef.current) clearInterval(enrollIntervalRef.current);
    if (enrollStopRef.current) clearTimeout(enrollStopRef.current);
    enrollIntervalRef.current = null;
    enrollStopRef.current = null;
  }, []);

  const finishEnroll = useCallback(async () => {
    if (!enrollRecordingRef.current) return;
    enrollRecordingRef.current = false;
    clearEnrollTimers();
    setEnrollState("uploading");
    setEnrollSeconds(0);
    const chunks = enrollChunksRef.current.slice(0, ENROLL_MAX_FRAMES);
    try {
      await enrollVoiceSpeaker(companyId, chunks);
      if (!mountedRef.current) return;
      setEnrollState("done");
    } catch (failure) {
      if (!mountedRef.current) return;
      setEnrollError(
        failure instanceof Error && failure.message ? failure.message : "注册失败，请重试",
      );
      setEnrollState("error");
    }
  }, [clearEnrollTimers, companyId]);

  useEffect(() => {
    enrollFinishRef.current = () => {
      void finishEnroll();
    };
  }, [finishEnroll]);

  const startEnroll = useCallback(() => {
    if (enrollRecordingRef.current || enrollState === "uploading") return;
    // Muted frames are zeroed by the microphone pipeline, so enrolling while muted
    // would upload silence and register a useless voiceprint.
    if (muted) {
      setMuted(false);
      micRef.current?.setMuted(false);
    }
    enrollChunksRef.current = [];
    enrollRecordingRef.current = true;
    setEnrollState("recording");
    setEnrollError(null);
    setEnrollSeconds(ENROLL_SECONDS);
    clearEnrollTimers();
    enrollIntervalRef.current = setInterval(() => {
      setEnrollSeconds((previous) => Math.max(0, previous - 1));
    }, 1_000);
    enrollStopRef.current = setTimeout(() => {
      void finishEnroll();
    }, ENROLL_SECONDS * 1_000);
  }, [clearEnrollTimers, enrollState, finishEnroll, muted]);

  const updatePlaying = useCallback((next: boolean) => {
    playingRef.current = next;
    setPlaying(next);
  }, []);

  const cancelPlayback = useCallback(() => {
    // The server drops the cancelled response by id; this guard only covers the
    // frames still crossing the wire around `response.cancel`. 200 ms is far
    // shorter than the new reply's first packet, so it cannot swallow it.
    cancelGuardUntilRef.current = Date.now() + 200;
    clientRef.current?.cancelResponse();
    playerRef.current?.interrupt();
    bargeInFramesRef.current = 0;
    updatePlaying(false);
    setStatus("listening");
  }, [updatePlaying]);

  useEffect(() => {
    let cancelled = false;
    const client = new VoiceRealtimeClient({ companyId, issueId });
    const player = createPcmPlayer({ sampleRate: DEFAULT_PLAYBACK_SAMPLE_RATE });
    clientRef.current = client;
    playerRef.current = player;

    const unsubscribers = [
      client.onState(({ state, detail }) => {
        if (cancelled) return;
        setStatus(state);
        if (detail.error) setError(detail.error);
      }),
      client.onTranscript(({ text, final }) => {
        if (cancelled) return;
        if (final) {
          const trimmed = text.trim();
          if (trimmed) {
            setTurns((previous) => [...previous, trimmed].slice(-MAX_TRANSCRIPT_TURNS));
          }
          setLiveTranscript("");
          setToolNote(null);
        } else {
          setLiveTranscript(text);
        }
      }),
      client.onAudio(({ base64 }) => {
        if (cancelled) return;
        if (Date.now() < cancelGuardUntilRef.current) return;
        player.enqueue(base64);
        updatePlaying(true);
      }),
      client.onTool(({ name }) => {
        if (cancelled) return;
        setToolNote(toolLabel(name));
      }),
      client.onError((voiceError) => {
        if (cancelled) return;
        setError(voiceError);
      }),
    ];

    client.connect();

    void createMicrophoneStream({
      sampleRate: DEFAULT_MIC_SAMPLE_RATE,
      onChunk: (chunk) => {
        micLevelRef.current = chunk.level;
        // Enrollment records the same browser-processed frames (AEC/NS/AGC
        // applied) but must not feed the model: the five seconds of "register my
        // voice" speech would otherwise open a turn (and its reply would leak
        // back into the recording).
        if (enrollRecordingRef.current) {
          if (enrollChunksRef.current.length < ENROLL_MAX_FRAMES) {
            enrollChunksRef.current.push(chunk.base64);
            if (enrollChunksRef.current.length >= ENROLL_MAX_FRAMES) enrollFinishRef.current();
          }
          return;
        }
        client.sendAudioFrame(chunk.base64);
        // Barge-in: sustained speech while the assistant audio is playing.
        if (chunk.level >= BARGE_IN_LEVEL && playingRef.current) {
          bargeInFramesRef.current += 1;
          if (bargeInFramesRef.current >= BARGE_IN_FRAMES) {
            cancelPlayback();
          }
        } else {
          bargeInFramesRef.current = 0;
        }
      },
    })
      .then((mic) => {
        if (cancelled) {
          void mic.stop();
          return;
        }
        micRef.current = mic;
        mic.setMuted(false);
        // Whether the browser really enabled AEC decides if our own playback
        // can leak back in as a user turn, so surface the applied settings.
        setMicSettings(mic.settings);
      })
      .catch((micError: unknown) => {
        if (cancelled) return;
        setError(toVoiceError(micError));
        setStatus("error");
      });

    const levelTimer = setInterval(() => {
      if (cancelled) return;
      setLevel(Math.min(1, micLevelRef.current));
      if (playingRef.current && !player.isPlaying()) {
        updatePlaying(false);
      }
    }, LEVEL_POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(levelTimer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      const mic = micRef.current;
      micRef.current = null;
      void mic?.stop();
      void player.stop();
      client.disconnect();
      clientRef.current = null;
      playerRef.current = null;
    };
  }, [companyId, issueId, cancelPlayback, updatePlaying]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    micRef.current?.setMuted(next);
    if (next) {
      micLevelRef.current = 0;
      bargeInFramesRef.current = 0;
      setLevel(0);
    }
  }, [muted]);

  const statusLabel = STATUS_LABELS[status];
  const filledBars = playing
    ? Math.max(3, Math.round(level * METER_BARS))
    : Math.round(level * METER_BARS);
  const busy = status === "thinking" || status === "connecting" || status === "reconnecting";
  const aecLabel =
    micSettings === null
      ? null
      : micSettings.echoCancellation === undefined
        ? "未知"
        : micSettings.echoCancellation
          ? "开"
          : "关";
  const enrollLabel =
    enrollState === "recording"
      ? `录制中 ${enrollSeconds} 秒`
      : enrollState === "uploading"
        ? "上传中…"
        : enrollState === "done"
          ? "已注册"
          : enrollState === "error"
            ? "重新注册"
            : "注册我的声音";

  return (
    <section
      id="realtime-voice-panel"
      role="dialog"
      aria-label="实时语音对话"
      aria-modal="false"
      data-testid="realtime-voice-panel"
      className="fixed inset-x-3 bottom-24 z-50 flex max-h-[70vh] flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-lg sm:inset-x-auto sm:right-6 sm:w-96"
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              status === "error" || status === "closed"
                ? "bg-destructive"
                : status === "speaking"
                  ? "bg-primary"
                  : "bg-muted-foreground",
            )}
          />
          <span className="truncate text-sm font-medium" aria-live="polite">
            {statusLabel}
          </span>
          {busy ? <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden /> : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="关闭语音面板"
          onClick={onClose}
        >
          <X aria-hidden />
        </Button>
      </header>

      <div className="flex items-center gap-3 px-3 py-2">
        <Mic
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            muted ? "text-muted-foreground" : "text-foreground",
          )}
        />
        <div
          className="flex h-6 flex-1 items-end gap-0.5"
          role="meter"
          aria-label="麦克风电平"
          aria-valuemin={0}
          aria-valuemax={METER_BARS}
          aria-valuenow={filledBars}
          data-testid="realtime-voice-meter"
        >
          {Array.from({ length: METER_BARS }, (_, index) => (
            <span
              key={index}
              aria-hidden
              className={cn(
                "w-1 rounded-full transition-opacity",
                index < filledBars ? "bg-primary opacity-90" : "bg-muted opacity-40",
              )}
              style={{ height: `${25 + (index % 4) * 25}%` }}
            />
          ))}
        </div>
      </div>

      {aecLabel ? (
        <p
          data-testid="realtime-voice-aec"
          className="px-3 pb-2 text-[11px] leading-4 text-muted-foreground"
        >
          回声消除：{aecLabel}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          data-testid="realtime-voice-error"
          className="mx-3 mb-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          {error.message}
        </div>
      ) : null}

      <div
        className="min-h-16 flex-1 space-y-1.5 overflow-y-auto px-3 pb-2 text-sm"
        aria-live="polite"
        aria-label="助手回复"
      >
        {toolNote ? (
          <p
            data-testid="realtime-voice-tool-note"
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <Loader2 className="size-3 animate-spin" aria-hidden />
            {toolNote}
          </p>
        ) : null}
        {turns.length === 0 && !liveTranscript && !toolNote ? (
          <p className="text-xs text-muted-foreground">
            直接说话即可开始对话。随时开口可以打断播报。
          </p>
        ) : null}
        {turns.map((turn, index) => (
          <p key={`${index}:${turn.slice(0, 12)}`} className="leading-5 text-foreground">
            {turn}
          </p>
        ))}
        {liveTranscript ? (
          <p className="leading-5 text-muted-foreground">{liveTranscript}</p>
        ) : null}
      </div>

      <div className="flex items-center gap-2 border-t border-border px-3 py-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="注册我的声音"
          data-testid="realtime-voice-enroll"
          disabled={enrollState === "uploading"}
          onClick={startEnroll}
        >
          {enrollState === "uploading" ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {enrollLabel}
        </Button>
        {enrollState === "error" && enrollError ? (
          <span
            data-testid="realtime-voice-enroll-error"
            className="min-w-0 truncate text-xs text-destructive"
          >
            {enrollError}
          </span>
        ) : null}
      </div>

      <footer className="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
        <Button
          type="button"
          variant={muted ? "secondary" : "outline"}
          size="sm"
          aria-label={muted ? "取消静音" : "静音麦克风"}
          aria-pressed={muted}
          onClick={toggleMute}
        >
          {muted ? <MicOff aria-hidden /> : <Mic aria-hidden />}
          {muted ? "已静音" : "静音"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="停止播报"
          disabled={!playing}
          onClick={cancelPlayback}
        >
          <Square aria-hidden />
          停止播报
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          aria-label="结束语音对话"
          onClick={onClose}
        >
          结束
        </Button>
      </footer>
    </section>
  );
}
