'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { formatPrice, type Product } from '@/lib/commerce/variables';
import {
  CATALOG_CODE,
  FOREIGN_KEY_VIOLATION,
  UNIQUE_VIOLATION,
  parsePrice,
  suggestCode,
} from '@/lib/commerce/forms';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface Draft {
  id?: string;
  name: string;
  code: string;
  price: string;
  currency: string;
  kind: Product['kind'];
  description: string;
  is_active: boolean;
}

const EMPTY: Draft = {
  name: '',
  code: '',
  price: '',
  currency: 'MAD',
  kind: 'ready_made',
  description: '',
  is_active: true,
};

const SELECT_CLASS =
  'h-9 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground';

export function ProductsManager() {
  const t = useTranslations('Products');
  const { accountId, canEditSettings, loading: authLoading } = useAuth();
  const [products, setProducts] = useState<Product[]>([]);
  const [flows, setFlows] = useState<{ name: string; product_id: string | null }[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!accountId) return;
    const supabase = createClient();
    const [p, f] = await Promise.all([
      supabase.from('products').select('*').eq('account_id', accountId).order('name'),
      supabase.from('flows').select('name, product_id').eq('account_id', accountId),
    ]);
    if (p.error || f.error) toast.error(t('loadError'));
    setProducts((p.data ?? []) as Product[]);
    setFlows(f.data ?? []);
    setLoading(false);
  }, [accountId, t]);

  useEffect(() => {
    // Deferred a tick: `load` sets state once its queries return.
    if (!authLoading) void Promise.resolve().then(load);
  }, [authLoading, load]);

  async function save() {
    if (!draft || !accountId) return;
    const price = parsePrice(draft.price);
    const currency = draft.currency.trim().toUpperCase();
    if (!draft.name.trim() || !CATALOG_CODE.test(draft.code) || price === null || !/^[A-Z]{3}$/.test(currency)) {
      toast.error(t('invalid'));
      return;
    }
    setSaving(true);
    const row = {
      name: draft.name.trim(),
      code: draft.code,
      price,
      currency,
      kind: draft.kind,
      description: draft.description.trim() || null,
      is_active: draft.is_active,
    };
    const supabase = createClient();
    const { error } = draft.id
      ? await supabase.from('products').update(row).eq('id', draft.id)
      : await supabase.from('products').insert({ ...row, account_id: accountId });
    setSaving(false);
    if (error) {
      toast.error(error.code === UNIQUE_VIOLATION ? t('duplicate') : t('saveError'));
      return;
    }
    toast.success(t('saved'));
    setDraft(null);
    await load();
  }

  async function remove(product: Product) {
    if (!window.confirm(t('deleteConfirm'))) return;
    const { error } = await createClient().from('products').delete().eq('id', product.id);
    if (error) {
      toast.error(error.code === FOREIGN_KEY_VIOLATION ? t('inUse') : t('saveError'));
      return;
    }
    toast.success(t('deleted'));
    await load();
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold text-foreground">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">{t('description')}</p>
          <p className="text-sm text-muted-foreground">
            {canEditSettings ? t('delivery') : t('readOnly')}
          </p>
        </div>
        {canEditSettings && (
          <Button size="sm" onClick={() => setDraft(EMPTY)}>
            <Plus className="h-4 w-4" />
            {t('add')}
          </Button>
        )}
      </div>

      {loading ? (
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      ) : products.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {products.map((product) => {
            const linked = flows.filter((f) => f.product_id === product.id).map((f) => f.name);
            return (
              <li key={product.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:gap-3">
                <div className="min-w-0 flex-1 break-words">
                  <p dir="auto" className="text-left font-medium text-foreground">
                    {product.name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <code className="break-all">{product.code}</code> ·{' '}
                    {product.kind === 'personalized' ? t('personalized') : t('readyMade')} ·{' '}
                    {product.is_active ? t('active') : t('inactive')}
                  </p>
                  <p dir="auto" className="text-left text-xs text-muted-foreground">
                    {linked.length ? t('linkedFlows', { names: linked.join(', ') }) : t('noFlows')}
                  </p>
                </div>
                <div className="flex shrink-0 items-center justify-between gap-3">
                <span className="font-mono text-sm text-foreground">
                  {formatPrice(Number(product.price))} {product.currency}
                </span>
                {canEditSettings && (
                  <div className="flex gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={t('edit')}
                      onClick={() =>
                        setDraft({
                          id: product.id,
                          name: product.name,
                          code: product.code,
                          price: String(Number(product.price)),
                          currency: product.currency,
                          kind: product.kind,
                          description: product.description ?? '',
                          is_active: product.is_active,
                        })
                      }
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={t('delete')}
                      onClick={() => void remove(product)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={draft !== null} onOpenChange={(open) => !open && setDraft(null)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{draft?.id ? t('edit') : t('add')}</DialogTitle>
          </DialogHeader>
          {draft && (
            <div className="flex flex-col gap-3">
              <Label className="flex flex-col items-start gap-1">
                {t('name')}
                <Input
                  dir="auto"
                  value={draft.name}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      name: e.target.value,
                      // New products get a code from the name until one is typed.
                      code:
                        !draft.id && draft.code === suggestCode(draft.name)
                          ? suggestCode(e.target.value)
                          : draft.code,
                    })
                  }
                />
              </Label>
              <Label className="flex flex-col items-start gap-1">
                {t('code')}
                <Input
                  dir="ltr"
                  value={draft.code}
                  onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                />
                <span className="text-xs font-normal text-muted-foreground">{t('codeHint')}</span>
              </Label>
              <div className="grid grid-cols-2 gap-3">
                <Label className="flex flex-col items-start gap-1">
                  {t('price')}
                  <Input
                    inputMode="decimal"
                    value={draft.price}
                    onChange={(e) => setDraft({ ...draft, price: e.target.value })}
                  />
                </Label>
                <Label className="flex flex-col items-start gap-1">
                  {t('currency')}
                  <Input
                    value={draft.currency}
                    maxLength={3}
                    onChange={(e) => setDraft({ ...draft, currency: e.target.value })}
                  />
                </Label>
              </div>
              <Label className="flex flex-col items-start gap-1">
                {t('kind')}
                <select
                  className={SELECT_CLASS}
                  value={draft.kind}
                  onChange={(e) => setDraft({ ...draft, kind: e.target.value as Product['kind'] })}
                >
                  <option value="ready_made">{t('readyMade')}</option>
                  <option value="personalized">{t('personalized')}</option>
                </select>
              </Label>
              <Label className="flex flex-col items-start gap-1">
                {t('details')}
                <Textarea
                  dir="auto"
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
              </Label>
              <Label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={draft.is_active}
                  onChange={(e) => setDraft({ ...draft, is_active: e.target.checked })}
                />
                {t('active')}
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDraft(null)}>
              {t('cancel')}
            </Button>
            <Button onClick={() => void save()} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
