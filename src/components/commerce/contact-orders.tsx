'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Package } from 'lucide-react';
import { toast } from 'sonner';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { canSendMessages } from '@/lib/auth/roles';
import { formatCurrency } from '@/lib/currency';
import type { Deal } from '@/types';
import { OrderDialog } from './order-dialog';

/** A contact's orders in the inbox sidebar. */
export function ContactOrders({
  contactId,
  orders,
  onChanged,
}: {
  contactId: string;
  orders: Deal[];
  onChanged: () => void;
}) {
  const t = useTranslations('Orders');
  const { accountId, accountRole } = useAuth();
  const canAct = accountRole ? canSendMessages(accountRole) : false;
  const [openId, setOpenId] = useState<string | null>(null);
  const [products, setProducts] = useState<{ id: string; name: string }[]>([]);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!accountId || !canAct) return;
    let cancelled = false;
    void createClient()
      .from('products')
      .select('id, name')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('name')
      .then(({ data }) => {
        if (!cancelled) setProducts(data ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, canAct]);

  // Flows move orders while the conversation is open.
  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel(`orders:contact:${contactId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'deals', filter: `contact_id=eq.${contactId}` },
        () => onChanged(),
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [contactId, onChanged]);

  async function create(productId: string) {
    setCreating(true);
    const { data, error } = await createClient().rpc('order_create', {
      p_contact_id: contactId,
      p_product_id: productId,
    });
    setCreating(false);
    if (error) {
      toast.error(t('error'));
      return;
    }
    if (!data?.changed) toast.info(t('exists'));
    onChanged();
  }

  return (
    <div>
      <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        <Package className="h-3 w-3" />
        {t('title')}
      </div>
      <div className="mt-2 space-y-2">
        {orders.length === 0 && <p className="px-1 text-xs text-muted-foreground">{t('noOrders')}</p>}
        {orders.map((order) => (
          <button
            key={order.id}
            type="button"
            onClick={() => setOpenId(order.id)}
            className="w-full cursor-pointer rounded-lg bg-muted px-3 py-2 text-left hover:bg-muted/70"
          >
            <p dir="auto" className="text-left text-sm font-medium text-foreground">{order.title}</p>
            <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{formatCurrency(order.value, order.currency)}</span>
              {order.order_stage && (
                <span
                  className="rounded-full px-1.5 py-0.5 text-[10px]"
                  style={{
                    backgroundColor: `${order.stage?.color ?? '#64748b'}20`,
                    color: order.stage?.color,
                  }}
                >
                  {t(`stages.${order.order_stage}`)}
                </span>
              )}
            </div>
          </button>
        ))}
        {canAct && products.length > 0 && (
          <select
            aria-label={t('newOrder')}
            className="w-full rounded-lg border border-dashed border-border bg-transparent px-2 py-1.5 text-xs text-muted-foreground"
            value=""
            disabled={creating}
            onChange={(e) => void create(e.target.value)}
          >
            <option value="" disabled>
              {t('newOrder')}
            </option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <OrderDialog
        order={orders.find((o) => o.id === openId) ?? null}
        onClose={() => setOpenId(null)}
        onChanged={onChanged}
      />
    </div>
  );
}
