'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { canSendMessages } from '@/lib/auth/roles';
import { CONFIRM_STAGES, isClosed, type OrderStage } from '@/lib/commerce/orders';
import type { Deal, PipelineStage } from '@/types';
import { PipelineBoard } from '@/components/pipelines/pipeline-board';
import { OrderDialog } from './order-dialog';

type Status = 'open' | 'delivered' | 'cancelled' | 'all';
const STATUSES: Status[] = ['open', 'delivered', 'cancelled', 'all'];
// ponytail: one page of the newest orders; paginate when a board outgrows it.
const LIMIT = 500;

const SELECT_CLASS = 'min-w-0 max-w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground';

export function OrdersBoard() {
  const t = useTranslations('Orders');
  const { accountId, accountRole, loading: authLoading } = useAuth();
  const canAct = accountRole ? canSendMessages(accountRole) : false;
  const [stages, setStages] = useState<PipelineStage[]>([]);
  const [orders, setOrders] = useState<Deal[]>([]);
  const [products, setProducts] = useState<{ id: string; name: string }[]>([]);
  const [productId, setProductId] = useState('');
  const [status, setStatus] = useState<Status>('open');
  const [openId, setOpenId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!accountId) return;
    const supabase = createClient();
    const [p, s, d] = await Promise.all([
      supabase.from('products').select('id, name').eq('account_id', accountId).order('name'),
      supabase
        .from('pipelines')
        .select('stages:pipeline_stages(*)')
        .eq('account_id', accountId)
        .eq('is_orders', true)
        .maybeSingle(),
      supabase
        .from('deals')
        .select('*, contact:contacts(*)')
        .eq('account_id', accountId)
        .not('product_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(LIMIT),
    ]);
    if (p.error || s.error || d.error) toast.error(t('loadError'));
    setProducts(p.data ?? []);
    setStages((s.data?.stages ?? []) as PipelineStage[]);
    setOrders((d.data ?? []) as Deal[]);
    setLoading(false);
  }, [accountId, t]);

  useEffect(() => {
    if (!authLoading) void Promise.resolve().then(load);
  }, [authLoading, load]);

  useEffect(() => {
    if (!accountId) return;
    const supabase = createClient();
    const channel = supabase
      .channel(`orders:account:${accountId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'deals', filter: `account_id=eq.${accountId}` },
        () => void load(),
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [accountId, load]);

  const shown = useMemo(
    () =>
      orders.filter((o) => {
        if (productId && o.product_id !== productId) return false;
        const stage = o.order_stage as OrderStage;
        if (status === 'all') return true;
        return status === 'open' ? !isClosed(stage) : stage === status;
      }),
    [orders, productId, status],
  );

  // Only the columns the status filter can fill, named in the user's language.
  const columns = useMemo(
    () =>
      stages
        .filter((s) => {
          const key = s.stage_key as OrderStage | null;
          if (!key) return false;
          if (status === 'all') return true;
          return status === 'open' ? !isClosed(key) : key === status;
        })
        .map((s) => ({ ...s, name: t(`stages.${s.stage_key as OrderStage}`) })),
    [stages, status, t],
  );

  async function moved(dealId: string, stageId: string) {
    const order = orders.find((o) => o.id === dealId);
    const to = stages.find((s) => s.id === stageId)?.stage_key as OrderStage | undefined;
    if (!order || !to || !canAct) return;
    // A drag is too easy to do by accident for money or delivery.
    if (CONFIRM_STAGES.includes(to)) {
      setOpenId(dealId);
      toast.info(t('useDialog'));
      return;
    }
    const { data, error } = await createClient().rpc('order_set_stage', {
      p_deal_id: dealId,
      p_stage: to,
      p_expected_stage: order.order_stage,
    });
    if (error) toast.error(t(error.code === '23514' ? 'payFirst' : 'error'));
    else if (data?.conflict) toast.error(t('conflict'));
    await load();
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t('description')}</p>
        <div className="flex max-w-full flex-wrap gap-2">
          <select
            aria-label={t('product')}
            className={SELECT_CLASS}
            value={productId}
            onChange={(e) => setProductId(e.target.value)}
          >
            <option value="">{t('allProducts')}</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            aria-label={t('status')}
            className={SELECT_CLASS}
            value={status}
            onChange={(e) => setStatus(e.target.value as Status)}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`statuses.${s}`)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!loading && orders.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border py-16 text-center text-sm text-muted-foreground">
          {t('empty')}
        </p>
      ) : (
        <PipelineBoard
          stages={columns}
          deals={shown}
          onDealMoved={(id, stageId) => void moved(id, stageId)}
          onEditDeal={(deal) => setOpenId(deal.id)}
        />
      )}

      <OrderDialog
        order={orders.find((o) => o.id === openId) ?? null}
        onClose={() => setOpenId(null)}
        onChanged={() => void load()}
      />
    </div>
  );
}
