'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';

/** The product a flow sells; its messages can use that product's values. */
export function FlowProductSelect({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (productId: string | null) => void;
}) {
  const t = useTranslations('Flows.product');
  const { accountId } = useAuth();
  const [products, setProducts] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void createClient()
      .from('products')
      .select('id, name')
      .eq('account_id', accountId)
      .order('name')
      .then(({ data }) => {
        if (!cancelled) setProducts(data ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  return (
    <div className="flex flex-wrap items-center gap-2 px-2 text-[13px] text-muted-foreground">
      <label className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
        {t('label')}
        <select
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-foreground sm:max-w-sm"
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
        >
          <option value="">{t('none')}</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {value && (
        <span dir="ltr" className="break-words">
          {t('hint', {
            price: '{{product.price}}',
            name: '{{product.name}}',
            payment: '{{payment.code}}',
          })}
        </span>
      )}
    </div>
  );
}
