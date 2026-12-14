"use client";

import { useEffect, useState } from "react";
import { format } from "date-fns";
import { Loader2, PauseCircle, Play } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

interface BotPauseBannerProps {
  conversationId: string;
  /** `conversations.bot_paused_until` (migration 071). */
  pausedUntil?: string | null;
  /** Who replied last as a human: the CRM inbox or the phone app. */
  lastHumanReplySource?: "crm" | "business_app" | null;
}

function isFuture(iso: string | null | undefined, now: number): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t > now;
}

/**
 * Human takeover banner: while a person owns the conversation (a reply
 * from the CRM inbox or from the WhatsApp Business app on the phone),
 * flows, automations and AI stay silent. Shows until when, and lets an
 * agent hand the conversation back to the bots now. Renders nothing when
 * no pause is in force.
 */
export function BotPauseBanner({
  conversationId,
  pausedUntil,
  lastHumanReplySource,
}: BotPauseBannerProps) {
  const t = useTranslations("Inbox.botPause");
  const [until, setUntil] = useState<string | null>(pausedUntil ?? null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => setUntil(pausedUntil ?? null), [conversationId, pausedUntil]);

  // Re-evaluate once a minute so the banner disappears when the pause ends.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  if (!isFuture(until, now)) return null;

  const resume = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/conversations/${conversationId}/bot-pause`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume" }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        toast.error(j?.error ?? t("updateError"));
        return;
      }
      setUntil(null);
      toast.success(t("resumed"));
    } catch {
      toast.error(t("networkError"));
    } finally {
      setBusy(false);
    }
  };

  const untilDate = new Date(until as string);
  const sameDay = untilDate.toDateString() === new Date(now).toDateString();
  const when = format(untilDate, sameDay ? "HH:mm" : "dd/MM HH:mm");

  return (
    <div className="flex items-center gap-3 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs sm:px-4">
      <PauseCircle className="h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-foreground">{t("title", { time: when })}</p>
        <p className="truncate text-muted-foreground">
          {lastHumanReplySource === "business_app" ? t("reasonPhone") : t("reasonCrm")}
        </p>
      </div>
      <button
        type="button"
        onClick={resume}
        disabled={busy}
        className="inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60"
      >
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
        {t("resume")}
      </button>
    </div>
  );
}
