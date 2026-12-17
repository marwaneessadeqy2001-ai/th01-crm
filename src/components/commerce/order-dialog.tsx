'use client';

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { canSendMessages } from '@/lib/auth/roles';
import { formatCurrency } from '@/lib/currency';
import { allowedStages, CONFIRM_STAGES, type OrderStage } from '@/lib/commerce/orders';
import type { Deal } from '@/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { OrderFollowups } from '@/components/followups/order-followups';

interface OrderEvent {
  id: number;
  event_type: 'created' | 'stage_changed' | 'payment_method' | 'receipt_unassigned' | 'receipt_candidate';
  to_stage: OrderStage | null;
  actor_type: 'flow' | 'user' | 'system';
  created_at: string;
}

/** One order: its stage, the actions a person may take, and its history. */
export function OrderDialog({
  order,
  onClose,
  onChanged,
}: {
  order: Deal | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations('Orders');
  const locale = useLocale();
  const { accountRole } = useAuth();
  const canAct = accountRole ? canSendMessages(accountRole) : false;
  const [events, setEvents] = useState<OrderEvent[]>([]);
  const [confirming, setConfirming] = useState<OrderStage | null>(null);
  const [saving, setSaving] = useState(false);
  const orderId = order?.id;
  const stage = order?.order_stage;

  const loadEvents = useCallback(async () => {
    if (!orderId) return;
    const { data } = await createClient()
      .from('order_events')
      .select('id, event_type, to_stage, actor_type, created_at')
      .eq('deal_id', orderId)
      .order('id', { ascending: false });
    setEvents((data ?? []) as OrderEvent[]);
  }, [orderId]);

  useEffect(() => {
    void Promise.resolve().then(() => {
      setConfirming(null);
      return loadEvents();
    });
  }, [loadEvents, stage]);

  if (!order || !stage) return null;

  async function move(to: OrderStage) {
    if (!order || !stage) return;
    setSaving(true);
    // The stage the person saw goes along: a change made meanwhile wins.
    const { data, error } = await createClient().rpc('order_set_stage', {
      p_deal_id: order.id,
      p_stage: to,
      p_expected_stage: stage,
    });
    setSaving(false);
    setConfirming(null);
    if (error) toast.error(t(error.code === '23514' ? 'payFirst' : 'error'));
    else if (data?.conflict) toast.error(t('conflict'));
    else toast.success(t('updated'));
    onChanged();
  }

  const hasReceipt = stage === 'proof_received' || (stage === 'payment_info_sent' && Boolean(order.last_file_at));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle dir="auto" className="pr-8 text-left text-popover-foreground">
            {order.title}
          </DialogTitle>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="font-semibold text-primary">
            {formatCurrency(order.value, order.currency)}
          </span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-foreground">
            {t(`stages.${stage}`)}
          </span>
        </div>

        {hasReceipt && !order.paid_at && (
          <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
            {t('checkPayment')}
          </p>
        )}

        {canAct && confirming && (
          <div className="rounded-lg border border-border p-3">
            <p className="text-sm text-foreground">{t(`confirm.${confirming}`)}</p>
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirming(null)}>
                {t('back')}
              </Button>
              <Button size="sm" disabled={saving} onClick={() => void move(confirming)}>
                {t('yes')}
              </Button>
            </div>
          </div>
        )}

        {canAct && !confirming && allowedStages(stage, Boolean(order.paid_at)).length > 0 && (
          <label className="block text-xs text-muted-foreground">
            {t('moveTo')}
            <select
              className="mt-1 w-full rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
              value=""
              disabled={saving}
              onChange={(e) => {
                const to = e.target.value as OrderStage;
                if (CONFIRM_STAGES.includes(to)) setConfirming(to);
                else void move(to);
              }}
            >
              <option value="" disabled>
                {t('choose')}
              </option>
              {allowedStages(stage, Boolean(order.paid_at)).map((s) => (
                <option key={s} value={s}>
                  {t(`stages.${s}`)}
                </option>
              ))}
            </select>
          </label>
        )}

        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t('history')}</p>
          <ul className="mt-2 space-y-1.5">
            {events.map((e) => (
              <li key={e.id} className="flex justify-between gap-3 text-xs">
                <span className="text-foreground">
                  {e.event_type === 'payment_method' || e.event_type === 'receipt_candidate' || e.event_type === 'receipt_unassigned'
                    ? t(`events.${e.event_type}`)
                    : e.to_stage && t(`stages.${e.to_stage}`)}
                  <span className="text-muted-foreground"> · {t(`actors.${e.actor_type}`)}</span>
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {new Date(e.created_at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <OrderFollowups orderId={order.id} canAct={canAct} />
      </DialogContent>
    </Dialog>
  );
}
