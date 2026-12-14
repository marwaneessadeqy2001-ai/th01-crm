'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import type { PaymentMethod, Product } from '@/lib/commerce/variables';
import { CATALOG_CODE, UNIQUE_VIOLATION } from '@/lib/commerce/forms';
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
import { SettingsPanelHead } from './settings-panel-head';

interface Draft {
  id?: string;
  label: string;
  code: string;
  instructions: string;
  product_id: string;
  position: number;
  is_active: boolean;
}

const EMPTY: Draft = {
  label: '',
  code: '',
  instructions: '',
  product_id: '',
  position: 0,
  is_active: true,
};

/**
 * The instructions as the customer reads them. Each line is its own
 * element so it takes its own direction: in one right-to-left block, a
 * line of account digits shows its groups in reverse order.
 */
function MessagePreview({ text }: { text: string }) {
  return (
    <div className="mt-2 w-fit max-w-full rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">
      {text.split('\n').map((line, i) => (
        <p key={i} dir="auto" className="min-h-[1.25rem] whitespace-pre-wrap">
          {line}
        </p>
      ))}
    </div>
  );
}

export function PaymentMethodsManager() {
  const t = useTranslations('Settings.paymentMethods');
  const { accountId, canEditSettings, loading: authLoading } = useAuth();
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [products, setProducts] = useState<Pick<Product, 'id' | 'name'>[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!accountId) return;
    const supabase = createClient();
    const [m, p] = await Promise.all([
      supabase
        .from('payment_methods')
        .select('*')
        .eq('account_id', accountId)
        .order('position')
        .order('label'),
      supabase.from('products').select('id, name').eq('account_id', accountId).order('name'),
    ]);
    if (m.error || p.error) toast.error(t('loadError'));
    setMethods((m.data ?? []) as PaymentMethod[]);
    setProducts(p.data ?? []);
    setLoading(false);
  }, [accountId, t]);

  useEffect(() => {
    // Deferred a tick: `load` sets state once its queries return.
    if (!authLoading) void Promise.resolve().then(load);
  }, [authLoading, load]);

  async function save() {
    if (!draft || !accountId) return;
    if (!draft.label.trim() || !CATALOG_CODE.test(draft.code) || !draft.instructions.trim()) {
      toast.error(t('invalid'));
      return;
    }
    setSaving(true);
    const row = {
      label: draft.label.trim(),
      code: draft.code,
      // Stored exactly as typed: this is the message the customer gets.
      instructions: draft.instructions,
      product_id: draft.product_id || null,
      position: draft.position,
      is_active: draft.is_active,
    };
    const supabase = createClient();
    const { error } = draft.id
      ? await supabase.from('payment_methods').update(row).eq('id', draft.id)
      : await supabase.from('payment_methods').insert({ ...row, account_id: accountId });
    setSaving(false);
    if (error) {
      toast.error(error.code === UNIQUE_VIOLATION ? t('duplicate') : t('saveError'));
      return;
    }
    toast.success(t('saved'));
    setDraft(null);
    await load();
  }

  async function remove(method: PaymentMethod) {
    if (!window.confirm(t('deleteConfirm'))) return;
    const { error } = await createClient().from('payment_methods').delete().eq('id', method.id);
    if (error) {
      toast.error(t('saveError'));
      return;
    }
    toast.success(t('deleted'));
    await load();
  }

  const appliesTo = (productId: string | null) =>
    productId ? (products.find((p) => p.id === productId)?.name ?? '—') : t('shared');

  return (
    <section className="flex flex-col gap-4">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      {!canEditSettings && <p className="text-sm text-muted-foreground">{t('readOnly')}</p>}
      {canEditSettings && (
        <Button size="sm" className="self-start" onClick={() => setDraft(EMPTY)}>
          <Plus className="h-4 w-4" />
          {t('add')}
        </Button>
      )}

      {loading ? (
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      ) : methods.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {methods.map((method) => (
            <li key={method.id} className="flex items-start gap-3 p-4">
              <div className="min-w-0 flex-1">
                <p dir="auto" className="break-words text-left font-medium text-foreground">
                  {method.label}
                </p>
                <p className="break-words text-xs text-muted-foreground">
                  <code>{`{{payment.${method.code}}}`}</code> · <bdi>{appliesTo(method.product_id)}</bdi> ·{' '}
                  {method.is_active ? t('active') : t('inactive')}
                </p>
                <MessagePreview text={method.instructions} />
              </div>
              {canEditSettings && (
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('edit')}
                    onClick={() =>
                      setDraft({
                        id: method.id,
                        label: method.label,
                        code: method.code,
                        instructions: method.instructions,
                        product_id: method.product_id ?? '',
                        position: method.position,
                        is_active: method.is_active,
                      })
                    }
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('delete')}
                    onClick={() => void remove(method)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              )}
            </li>
          ))}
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
                {t('label')}
                <Input
                  dir="auto"
                  value={draft.label}
                  onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                />
              </Label>
              <Label className="flex flex-col items-start gap-1">
                {t('code')}
                <Input
                  dir="ltr"
                  value={draft.code}
                  onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                />
                <span className="text-xs font-normal text-muted-foreground">
                  {t('codeHint', { example: `{{payment.${draft.code || 'cih'}}}` })}
                </span>
              </Label>
              <Label className="flex flex-col items-start gap-1">
                {t('instructions')}
                <Textarea
                  className="[unicode-bidi:plaintext]"
                  rows={6}
                  value={draft.instructions}
                  onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                />
              </Label>
              <Label className="flex flex-col items-start gap-1">
                {t('product')}
                <select
                  className="h-9 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground"
                  value={draft.product_id}
                  onChange={(e) => setDraft({ ...draft, product_id: e.target.value })}
                >
                  <option value="">{t('shared')}</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Label>
              <Label className="flex flex-col items-start gap-1">
                {t('position')}
                <Input
                  type="number"
                  value={draft.position}
                  onChange={(e) => setDraft({ ...draft, position: Math.trunc(Number(e.target.value)) || 0 })}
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
    </section>
  );
}
