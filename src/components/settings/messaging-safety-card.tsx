'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

interface SafetyState {
  configured: boolean;
  outbound_mode: 'live' | 'shadow';
  is_coexistence: boolean;
  bot_pause_minutes: number;
  kill_switch: boolean;
  recipient_allowlist?: { state: 'off' | 'active' | 'invalid'; count: number };
}

/**
 * Messaging safety for the connected number (migration 071):
 *   - Shadow mode: the CRM receives and records everything but sends
 *     nothing to WhatsApp (every outbound send is blocked and audited).
 *   - Bot pause after a human reply (CRM inbox or WhatsApp Business app).
 *   - Read-only status of the server-wide outbound kill switch.
 */
export function MessagingSafetyCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('Settings.whatsapp.safety');
  const [state, setState] = useState<SafetyState | null>(null);
  const [minutes, setMinutes] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/whatsapp/safety');
      if (!res.ok) return;
      const j = (await res.json()) as SafetyState;
      setState(j);
      setMinutes(String(j.bot_pause_minutes));
    } catch {
      /* card stays hidden */
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = async (patch: Partial<Pick<SafetyState, 'outbound_mode' | 'bot_pause_minutes'>>) => {
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/safety', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(j?.error ?? t('saveError'));
        return;
      }
      setState((s) => (s ? { ...s, ...j } : s));
      if (typeof j.bot_pause_minutes === 'number') setMinutes(String(j.bot_pause_minutes));
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveError'));
    } finally {
      setSaving(false);
    }
  };

  if (!state || !state.configured) return null;

  const shadow = state.outbound_mode === 'shadow';
  const parsedMinutes = Number(minutes);
  const minutesValid = Number.isInteger(parsedMinutes) && parsedMinutes >= 0 && parsedMinutes <= 43200;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-foreground">{t('title')}</CardTitle>
        <CardDescription className="text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.kill_switch && (
          <div className="flex items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm">
            <ShieldAlert className="mt-0.5 size-4 flex-shrink-0 text-red-500" />
            <p className="text-foreground">{t('killSwitchOn')}</p>
          </div>
        )}
        {state.recipient_allowlist && state.recipient_allowlist.state !== 'off' && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            <ShieldAlert className="mt-0.5 size-4 flex-shrink-0 text-amber-500" />
            <p className="text-foreground">
              {state.recipient_allowlist.state === 'invalid'
                ? t('allowlistInvalid')
                : t('allowlistActive', { count: state.recipient_allowlist.count })}
            </p>
          </div>
        )}
        {state.is_coexistence && (
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
            <ShieldCheck className="mt-0.5 size-4 flex-shrink-0 text-primary" />
            <p className="text-foreground">{t('coexistenceNote')}</p>
          </div>
        )}

        <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
          <div>
            <p className="text-sm font-medium text-foreground">{t('shadowMode')}</p>
            <p className="text-xs text-muted-foreground">{t('shadowModeDesc')}</p>
            {shadow && (
              <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">{t('shadowModeOnWarning')}</p>
            )}
          </div>
          <Switch
            checked={shadow}
            onCheckedChange={(on) => save({ outbound_mode: on ? 'shadow' : 'live' })}
            disabled={saving || !canEdit}
            aria-label={t('shadowMode')}
          />
        </div>

        <div className="rounded-md border border-border p-3">
          <Label htmlFor="bot-pause-minutes" className="text-sm font-medium text-foreground">
            {t('pauseMinutes')}
          </Label>
          <p className="mb-2 text-xs text-muted-foreground">{t('pauseMinutesDesc')}</p>
          <div className="flex items-center gap-2">
            <Input
              id="bot-pause-minutes"
              type="number"
              min={0}
              max={43200}
              step={1}
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
              disabled={saving || !canEdit}
              className="w-32"
            />
            <Button
              variant="outline"
              onClick={() => save({ bot_pause_minutes: parsedMinutes })}
              disabled={saving || !canEdit || !minutesValid || parsedMinutes === state.bot_pause_minutes}
            >
              {saving ? <Loader2 className="size-4 animate-spin" /> : t('savePause')}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
