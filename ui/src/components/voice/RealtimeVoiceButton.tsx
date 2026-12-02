/**
 * Entry point for the realtime voice panel on a task conversation.
 *
 * Rendered next to the composer. It stays invisible unless the UI build opts
 * in (`VITE_VOICE_REALTIME_ENABLED`) and both the company and task ids are
 * known, so a default build keeps the text-only chat unchanged.
 */

import { useState } from "react";
import { Mic } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { RealtimeVoicePanel } from "./RealtimeVoicePanel";

// Vite only substitutes a literal `import.meta.env.VITE_X` access; a dynamic
// `env.VITE_X` on an object leaves the name in the bundle and reads undefined at
// runtime (the panel then silently never renders). Read the literal here and
// hand it to the pure predicate, which tests can still call with their own map.
function readBuildEnv(): Record<string, string | boolean | undefined> {
  return { VITE_VOICE_REALTIME_ENABLED: import.meta.env.VITE_VOICE_REALTIME_ENABLED };
}

export function isVoiceRealtimeEnabled(
  env: Record<string, string | boolean | undefined> = readBuildEnv(),
): boolean {
  const value = env.VITE_VOICE_REALTIME_ENABLED;
  if (typeof value === "boolean") return value;
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

export interface RealtimeVoiceButtonProps {
  companyId?: string | null;
  issueId?: string | null;
  className?: string;
}

export function RealtimeVoiceButton({ companyId, issueId, className }: RealtimeVoiceButtonProps) {
  const [open, setOpen] = useState(false);

  if (!isVoiceRealtimeEnabled() || !companyId || !issueId) return null;

  return (
    <div className={cn("flex justify-end", className)}>
      <Button
        type="button"
        variant={open ? "secondary" : "ghost"}
        size="sm"
        aria-label={open ? "隐藏语音面板" : "开始语音对话"}
        aria-expanded={open}
        aria-controls={open ? "realtime-voice-panel" : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <Mic aria-hidden />
        语音
      </Button>
      {open ? (
        <RealtimeVoicePanel
          companyId={companyId}
          issueId={issueId}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
