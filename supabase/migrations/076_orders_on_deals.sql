-- ============================================================
-- 076: orders on deals
--
-- An order is a deal that has a product. Its stage lives in
-- deals.order_stage and is mirrored on the "Orders" pipeline, so the
-- existing board and totals keep working.
--
--   * one open order per (account, contact, product)
--   * value / currency are the price quoted when it was created
--   * every change goes through order_write(), which serialises per
--     customer and product and appends to order_events
--   * bots only move an order forward, up to proof_received;
--     payment, preparation and delivery are set by a person
--   * a payment receipt marks proof_received, never paid
--
-- order_events is the hook for later follow-ups and AI. Nothing
-- consumes it yet. Additive only.
-- ============================================================

ALTER TABLE public.pipelines ADD COLUMN IF NOT EXISTS is_orders BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.pipeline_stages ADD COLUMN IF NOT EXISTS stage_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_orders_pipeline
  ON public.pipelines (account_id) WHERE is_orders;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_stage_key
  ON public.pipeline_stages (pipeline_id, stage_key) WHERE stage_key IS NOT NULL;

ALTER TABLE public.deals
  ADD COLUMN IF NOT EXISTS product_id UUID,
  ADD COLUMN IF NOT EXISTS order_stage TEXT,
  ADD COLUMN IF NOT EXISTS payment_method_id UUID
    REFERENCES public.payment_methods(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paid_by UUID,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deals_product_same_account') THEN
    ALTER TABLE public.deals ADD CONSTRAINT deals_product_same_account
      FOREIGN KEY (product_id, account_id) REFERENCES public.products (id, account_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deals_order_shape') THEN
    ALTER TABLE public.deals ADD CONSTRAINT deals_order_shape CHECK (
      (product_id IS NULL AND order_stage IS NULL)
      OR (product_id IS NOT NULL AND order_stage IS NOT NULL AND order_stage IN (
        'interested', 'preview_sent', 'purchase_intent', 'payment_info_sent',
        'proof_received', 'paid', 'preparing', 'delivered', 'cancelled'))
    );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_order
  ON public.deals (account_id, contact_id, product_id)
  WHERE product_id IS NOT NULL AND order_stage NOT IN ('delivered', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_deals_orders
  ON public.deals (account_id, order_stage) WHERE product_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.order_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  deal_id UUID NOT NULL REFERENCES public.deals(id) ON DELETE CASCADE,
  contact_id UUID,
  product_id UUID,
  event_type TEXT NOT NULL CHECK (event_type IN
    ('created', 'stage_changed', 'payment_method', 'receipt_unassigned')),
  from_stage TEXT,
  to_stage TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('flow', 'user', 'system')),
  actor_id UUID,
  source JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_events_once
  ON public.order_events (account_id, deal_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_order_events_key
  ON public.order_events (account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_order_events_deal ON public.order_events (deal_id, id);

-- Append-only: members read, only the functions below write.
ALTER TABLE public.order_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_events_select ON public.order_events;
CREATE POLICY order_events_select ON public.order_events
  FOR SELECT USING (is_account_member(account_id));
REVOKE ALL ON TABLE public.order_events FROM anon, authenticated;
GRANT SELECT ON TABLE public.order_events TO authenticated;
GRANT ALL ON TABLE public.order_events TO service_role;

-- ---- guards ------------------------------------------------

-- Orders change only through order_write(), which sets app.order_write
-- for its own transaction. Ordinary deals behave as before.
CREATE OR REPLACE FUNCTION public.guard_order_deals()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF COALESCE(current_setting('app.order_write', TRUE), '') = 'on' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.product_id IS NOT NULL THEN
    IF NEW.product_id IS DISTINCT FROM OLD.product_id
       OR NEW.order_stage IS DISTINCT FROM OLD.order_stage
       OR NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id
       OR NEW.stage_id IS DISTINCT FROM OLD.stage_id
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.value IS DISTINCT FROM OLD.value
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.account_id IS DISTINCT FROM OLD.account_id
       OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
       OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at
       OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
       -- these three may still be cleared by their foreign keys
       OR (NEW.contact_id IS DISTINCT FROM OLD.contact_id AND NEW.contact_id IS NOT NULL)
       OR (NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id AND NEW.payment_method_id IS NOT NULL)
       OR (NEW.paid_by IS DISTINCT FROM OLD.paid_by AND NEW.paid_by IS NOT NULL) THEN
      RAISE EXCEPTION 'orders change only through the order actions' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.product_id IS NOT NULL OR NEW.order_stage IS NOT NULL
     OR EXISTS (SELECT 1 FROM pipelines p WHERE p.id = NEW.pipeline_id AND p.is_orders) THEN
    RAISE EXCEPTION 'orders change only through the order actions' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_order_deals() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS deals_guard_orders ON public.deals;
CREATE TRIGGER deals_guard_orders BEFORE INSERT OR UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.guard_order_deals();

CREATE OR REPLACE FUNCTION public.guard_order_pipeline()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF COALESCE(current_setting('app.order_write', TRUE), '') <> 'on' THEN
    IF TG_TABLE_NAME = 'pipelines' THEN
      IF (TG_OP = 'INSERT' AND NEW.is_orders)
         OR (TG_OP = 'UPDATE' AND NEW.is_orders IS DISTINCT FROM OLD.is_orders) THEN
        RAISE EXCEPTION 'the orders pipeline is managed by the system' USING ERRCODE = '42501';
      END IF;
    ELSIF (TG_OP = 'INSERT' AND NEW.stage_key IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND NEW.stage_key IS DISTINCT FROM OLD.stage_key) THEN
      RAISE EXCEPTION 'order stage keys are managed by the system' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS pipelines_guard_orders ON public.pipelines;
CREATE TRIGGER pipelines_guard_orders BEFORE INSERT OR UPDATE ON public.pipelines
  FOR EACH ROW EXECUTE FUNCTION public.guard_order_pipeline();
DROP TRIGGER IF EXISTS pipeline_stages_guard_orders ON public.pipeline_stages;
CREATE TRIGGER pipeline_stages_guard_orders BEFORE INSERT OR UPDATE ON public.pipeline_stages
  FOR EACH ROW EXECUTE FUNCTION public.guard_order_pipeline();

-- Order history must not be deleted from the app. Account deletion
-- cascades past row security.
DROP POLICY IF EXISTS deals_keep_orders ON public.deals;
CREATE POLICY deals_keep_orders ON public.deals AS RESTRICTIVE
  FOR DELETE TO authenticated USING (product_id IS NULL);
DROP POLICY IF EXISTS pipelines_keep_orders ON public.pipelines;
CREATE POLICY pipelines_keep_orders ON public.pipelines AS RESTRICTIVE
  FOR DELETE TO authenticated USING (NOT is_orders);
DROP POLICY IF EXISTS pipeline_stages_keep_orders ON public.pipeline_stages;
CREATE POLICY pipeline_stages_keep_orders ON public.pipeline_stages AS RESTRICTIVE
  FOR DELETE TO authenticated USING (stage_key IS NULL);

-- ---- writing ------------------------------------------------

CREATE OR REPLACE FUNCTION public.order_stage_rank(p_stage TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT array_position(ARRAY['interested', 'preview_sent', 'purchase_intent',
    'payment_info_sent', 'proof_received', 'paid', 'preparing', 'delivered',
    'cancelled'], p_stage)
$$;

-- The account's Orders pipeline, created on first use.
CREATE OR REPLACE FUNCTION public.ensure_order_pipeline(p_account_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pipeline UUID;
BEGIN
  SELECT id INTO v_pipeline FROM pipelines WHERE account_id = p_account_id AND is_orders;
  IF v_pipeline IS NOT NULL THEN
    RETURN v_pipeline;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('orders-pipeline|' || p_account_id::TEXT, 0));
  SELECT id INTO v_pipeline FROM pipelines WHERE account_id = p_account_id AND is_orders;
  IF v_pipeline IS NOT NULL THEN
    RETURN v_pipeline;
  END IF;
  INSERT INTO pipelines (account_id, user_id, name, is_orders)
  SELECT a.id, a.owner_user_id, 'Orders', TRUE FROM accounts a WHERE a.id = p_account_id
  RETURNING id INTO v_pipeline;
  INSERT INTO pipeline_stages (pipeline_id, stage_key, name, position, color)
  SELECT v_pipeline, s.key, s.name, s.position, s.color
    FROM (VALUES
      ('interested', 'Interested', 0, '#64748b'),
      ('preview_sent', 'Preview sent', 1, '#0ea5e9'),
      ('purchase_intent', 'Purchase intent', 2, '#6366f1'),
      ('payment_info_sent', 'Payment instructions', 3, '#a855f7'),
      ('proof_received', 'Proof received', 4, '#f59e0b'),
      ('paid', 'Paid', 5, '#22c55e'),
      ('preparing', 'Preparation', 6, '#14b8a6'),
      ('delivered', 'Delivered', 7, '#16a34a'),
      ('cancelled', 'Cancelled', 8, '#ef4444')
    ) AS s(key, name, position, color);
  RETURN v_pipeline;
END;
$$;

-- Creates or moves one order. Callers are the functions below; bots
-- ('flow', 'system') only move forward and never past proof_received.
CREATE OR REPLACE FUNCTION public.order_write(
  p_account_id UUID,
  p_contact_id UUID,
  p_product_id UUID,
  p_stage TEXT,
  p_actor_type TEXT,
  p_actor_id UUID DEFAULT NULL,
  p_conversation_id UUID DEFAULT NULL,
  p_payment_method_id UUID DEFAULT NULL,
  p_quote JSONB DEFAULT NULL,
  p_source JSONB DEFAULT '{}'::jsonb,
  p_key TEXT DEFAULT NULL,
  p_deal_id UUID DEFAULT NULL,
  p_expected_stage TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deal deals%ROWTYPE;
  v_product products%ROWTYPE;
  v_contact contacts%ROWTYPE;
  v_owner UUID;
  v_pipeline UUID;
  v_stage_id UUID;
  v_method UUID;
  v_rank INTEGER := order_stage_rank(p_stage);
  v_bot BOOLEAN := p_actor_type <> 'user';
  v_price NUMERIC;
  v_currency TEXT;
BEGIN
  IF v_rank IS NULL THEN
    RAISE EXCEPTION 'unknown order stage %', p_stage USING ERRCODE = '22023';
  END IF;
  IF v_bot AND v_rank > order_stage_rank('proof_received') THEN
    RAISE EXCEPTION 'only a person can set %', p_stage USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'order|' || p_account_id::TEXT || '|' || COALESCE(p_contact_id::TEXT, p_deal_id::TEXT)
    || '|' || p_product_id::TEXT, 0));

  IF p_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM order_events WHERE account_id = p_account_id AND idempotency_key = p_key
  ) THEN
    RETURN jsonb_build_object('changed', FALSE, 'duplicate', TRUE);
  END IF;

  IF p_deal_id IS NOT NULL THEN
    SELECT * INTO v_deal FROM deals
     WHERE id = p_deal_id AND account_id = p_account_id AND product_id IS NOT NULL
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002';
    END IF;
  ELSE
    SELECT * INTO v_deal FROM deals
     WHERE account_id = p_account_id AND contact_id = p_contact_id AND product_id = p_product_id
       AND order_stage NOT IN ('delivered', 'cancelled')
       FOR UPDATE;
  END IF;

  IF p_payment_method_id IS NOT NULL THEN
    SELECT id INTO v_method FROM payment_methods
     WHERE id = p_payment_method_id AND account_id = p_account_id
       AND (product_id IS NULL OR product_id = p_product_id);
  END IF;

  PERFORM set_config('app.order_write', 'on', TRUE);

  IF v_deal.id IS NULL THEN
    IF v_rank > order_stage_rank('proof_received') THEN
      RAISE EXCEPTION 'a new order cannot start at %', p_stage USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_product FROM products WHERE id = p_product_id AND account_id = p_account_id;
    SELECT * INTO v_contact FROM contacts WHERE id = p_contact_id AND account_id = p_account_id;
    IF v_product.id IS NULL OR v_contact.id IS NULL THEN
      RAISE EXCEPTION 'product or contact outside the account' USING ERRCODE = '42501';
    END IF;
    IF p_conversation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM conversations
       WHERE id = p_conversation_id AND account_id = p_account_id AND contact_id = p_contact_id
    ) THEN
      RAISE EXCEPTION 'conversation outside the account' USING ERRCODE = '42501';
    END IF;

    -- The price the customer was quoted, when it was for this product.
    IF p_quote->>'product_id' = p_product_id::TEXT THEN
      v_price := (p_quote->>'price')::NUMERIC;
      v_currency := p_quote->>'currency';
    END IF;

    SELECT owner_user_id INTO v_owner FROM accounts WHERE id = p_account_id;
    v_pipeline := ensure_order_pipeline(p_account_id);
    SELECT id INTO v_stage_id FROM pipeline_stages WHERE pipeline_id = v_pipeline AND stage_key = p_stage;

    INSERT INTO deals (
      account_id, user_id, pipeline_id, stage_id, contact_id, conversation_id, title,
      value, currency, status, product_id, order_stage, payment_method_id
    ) VALUES (
      p_account_id, v_owner, v_pipeline, v_stage_id, p_contact_id, p_conversation_id,
      v_product.name, COALESCE(v_price, v_product.price), COALESCE(v_currency, v_product.currency),
      'open', p_product_id, p_stage, v_method
    ) RETURNING * INTO v_deal;

    INSERT INTO order_events (account_id, deal_id, contact_id, product_id, event_type, to_stage, actor_type, actor_id, source, idempotency_key)
    VALUES (p_account_id, v_deal.id, p_contact_id, p_product_id, 'created', p_stage, p_actor_type, p_actor_id, p_source, p_key);
    PERFORM set_config('app.order_write', '', TRUE);
    RETURN jsonb_build_object('changed', TRUE, 'deal_id', v_deal.id, 'stage', p_stage);
  END IF;

  IF p_expected_stage IS NOT NULL AND v_deal.order_stage <> p_expected_stage THEN
    PERFORM set_config('app.order_write', '', TRUE);
    RETURN jsonb_build_object('changed', FALSE, 'conflict', TRUE, 'deal_id', v_deal.id, 'stage', v_deal.order_stage);
  END IF;

  IF v_deal.order_stage IN ('delivered', 'cancelled')
     -- Only a named order moved by a person can go backwards.
     OR ((v_bot OR p_deal_id IS NULL) AND v_rank <= order_stage_rank(v_deal.order_stage))
     OR v_deal.order_stage = p_stage THEN
    -- A customer may ask for another bank's details before paying.
    IF v_method IS NOT NULL AND v_method IS DISTINCT FROM v_deal.payment_method_id
       AND order_stage_rank(v_deal.order_stage) <= order_stage_rank('payment_info_sent') THEN
      UPDATE deals SET payment_method_id = v_method WHERE id = v_deal.id;
      INSERT INTO order_events (account_id, deal_id, contact_id, product_id, event_type, from_stage, to_stage, actor_type, actor_id, source, idempotency_key)
      VALUES (p_account_id, v_deal.id, v_deal.contact_id, v_deal.product_id, 'payment_method',
              v_deal.order_stage, v_deal.order_stage, p_actor_type, p_actor_id, p_source, p_key);
    END IF;
    PERFORM set_config('app.order_write', '', TRUE);
    RETURN jsonb_build_object('changed', FALSE, 'deal_id', v_deal.id, 'stage', v_deal.order_stage);
  END IF;

  IF p_stage IN ('preparing', 'delivered') AND v_deal.paid_at IS NULL THEN
    PERFORM set_config('app.order_write', '', TRUE);
    RAISE EXCEPTION 'confirm the payment first' USING ERRCODE = '23514';
  END IF;

  SELECT id INTO v_stage_id FROM pipeline_stages
   WHERE pipeline_id = v_deal.pipeline_id AND stage_key = p_stage;

  UPDATE deals SET
    order_stage = p_stage,
    stage_id = v_stage_id,
    payment_method_id = COALESCE(v_method, payment_method_id),
    conversation_id = COALESCE(conversation_id, p_conversation_id),
    status = CASE
      WHEN p_stage = 'cancelled' THEN 'lost'
      WHEN v_rank >= order_stage_rank('paid') THEN 'won'
      ELSE 'open'
    END,
    -- Moving back before "paid" withdraws a confirmation made by mistake.
    paid_at = CASE
      WHEN p_stage = 'paid' THEN COALESCE(paid_at, now())
      WHEN v_rank < order_stage_rank('paid') THEN NULL
      ELSE paid_at
    END,
    paid_by = CASE
      WHEN p_stage = 'paid' AND paid_at IS NULL THEN p_actor_id
      WHEN v_rank < order_stage_rank('paid') THEN NULL
      ELSE paid_by
    END,
    delivered_at = CASE WHEN p_stage = 'delivered' THEN now() ELSE delivered_at END,
    cancelled_at = CASE WHEN p_stage = 'cancelled' THEN now() ELSE cancelled_at END,
    updated_at = now()
  WHERE id = v_deal.id;

  INSERT INTO order_events (account_id, deal_id, contact_id, product_id, event_type, from_stage, to_stage, actor_type, actor_id, source, idempotency_key)
  VALUES (p_account_id, v_deal.id, v_deal.contact_id, v_deal.product_id, 'stage_changed',
          v_deal.order_stage, p_stage, p_actor_type, p_actor_id, p_source, p_key);
  PERFORM set_config('app.order_write', '', TRUE);
  RETURN jsonb_build_object('changed', TRUE, 'deal_id', v_deal.id, 'stage', p_stage);
END;
$$;

-- A flow step confirmed by Meta. Everything is read from the run.
CREATE OR REPLACE FUNCTION public.order_record_flow_step(
  p_run_id UUID,
  p_stage TEXT,
  p_node_key TEXT,
  p_payment_code TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_run flow_runs%ROWTYPE;
  v_product UUID;
  v_method UUID;
BEGIN
  SELECT * INTO v_run FROM flow_runs WHERE id = p_run_id;
  SELECT product_id INTO v_product FROM flows WHERE id = v_run.flow_id;
  IF v_product IS NULL OR v_run.contact_id IS NULL THEN
    RETURN jsonb_build_object('changed', FALSE);
  END IF;
  IF p_payment_code IS NOT NULL THEN
    SELECT id INTO v_method FROM payment_methods
     WHERE account_id = v_run.account_id AND code = p_payment_code
       AND (product_id = v_product OR product_id IS NULL)
     ORDER BY product_id NULLS LAST
     LIMIT 1;
  END IF;
  RETURN order_write(
    v_run.account_id, v_run.contact_id, v_product, p_stage, 'flow', NULL,
    v_run.conversation_id, v_method, v_run.quote,
    jsonb_build_object('flow_id', v_run.flow_id, 'flow_run_id', v_run.id, 'node_key', p_node_key),
    'flow:' || v_run.id::TEXT || ':' || p_node_key || ':' || p_stage
  );
END;
$$;

-- Staff actions. Membership is checked here; the writes are above.
CREATE OR REPLACE FUNCTION public.order_set_stage(
  p_deal_id UUID,
  p_stage TEXT,
  p_expected_stage TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deal deals%ROWTYPE;
BEGIN
  SELECT * INTO v_deal FROM deals WHERE id = p_deal_id AND product_id IS NOT NULL;
  IF v_deal.id IS NULL OR NOT is_account_member(v_deal.account_id, 'agent') THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN order_write(
    v_deal.account_id, v_deal.contact_id, v_deal.product_id, p_stage, 'user', auth.uid(),
    NULL, NULL, NULL, '{}'::jsonb, NULL, v_deal.id, p_expected_stage
  );
END;
$$;

-- Returns the open order when there already is one.
CREATE OR REPLACE FUNCTION public.order_create(
  p_contact_id UUID,
  p_product_id UUID,
  p_conversation_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
BEGIN
  SELECT account_id INTO v_account FROM contacts WHERE id = p_contact_id;
  IF v_account IS NULL OR NOT is_account_member(v_account, 'agent') THEN
    RAISE EXCEPTION 'contact not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN order_write(
    v_account, p_contact_id, p_product_id, 'interested', 'user', auth.uid(), p_conversation_id
  ) ;
END;
$$;

-- A picture or document from a customer who was sent payment details is
-- probably a receipt. It flags the order; it never confirms payment.
CREATE OR REPLACE FUNCTION public.order_note_receipt()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_contact UUID;
  v_waiting UUID[];
  v_deal deals%ROWTYPE;
  v_id UUID;
BEGIN
  SELECT account_id, contact_id INTO v_account, v_contact
    FROM conversations WHERE id = NEW.conversation_id;
  SELECT array_agg(id) INTO v_waiting FROM deals
   WHERE account_id = v_account AND contact_id = v_contact AND product_id IS NOT NULL
     AND order_stage = 'payment_info_sent';
  IF v_waiting IS NULL THEN
    RETURN NEW;
  END IF;
  FOREACH v_id IN ARRAY v_waiting LOOP
    SELECT * INTO v_deal FROM deals WHERE id = v_id;
    IF array_length(v_waiting, 1) = 1 THEN
      PERFORM order_write(
        v_account, v_contact, v_deal.product_id, 'proof_received', 'system', NULL,
        NEW.conversation_id, NULL, NULL, jsonb_build_object('message_id', NEW.id),
        'receipt:' || NEW.id::TEXT, v_deal.id
      );
    ELSE
      -- Two products await payment: a person decides which it is.
      INSERT INTO order_events (account_id, deal_id, contact_id, product_id, event_type, from_stage, to_stage, actor_type, source, idempotency_key)
      VALUES (v_account, v_deal.id, v_contact, v_deal.product_id, 'receipt_unassigned',
              v_deal.order_stage, v_deal.order_stage, 'system',
              jsonb_build_object('message_id', NEW.id), 'receipt:' || NEW.id::TEXT)
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Order tracking must never lose a customer's message.
  RAISE WARNING 'order_note_receipt: %', SQLERRM;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS messages_order_receipt ON public.messages;
CREATE TRIGGER messages_order_receipt AFTER INSERT ON public.messages
  FOR EACH ROW
  WHEN (NEW.sender_type = 'customer' AND NEW.content_type IN ('image', 'document'))
  EXECUTE FUNCTION public.order_note_receipt();

-- As 075, plus: an open order keeps its price, and starting a product
-- flow records interest, in the same transaction.
CREATE OR REPLACE FUNCTION public.flow_start_run(
  p_flow_id UUID,
  p_contact_id UUID,
  p_conversation_id UUID,
  p_meta_message_id TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_flow flows%ROWTYPE;
  v_run flow_runs%ROWTYPE;
  v_quote JSONB;
BEGIN
  SELECT * INTO v_flow FROM flows WHERE id = p_flow_id;
  IF v_flow.id IS NULL THEN
    RAISE EXCEPTION 'flow not found';
  END IF;
  -- Contact and conversation must belong to the flow's account.
  IF NOT EXISTS (SELECT 1 FROM contacts WHERE id = p_contact_id AND account_id = v_flow.account_id)
     OR NOT EXISTS (SELECT 1 FROM conversations WHERE id = p_conversation_id AND account_id = v_flow.account_id) THEN
    RAISE EXCEPTION 'contact or conversation outside the flow account';
  END IF;

  IF v_flow.product_id IS NOT NULL THEN
    SELECT jsonb_build_object('product_id', product_id, 'price', value, 'currency', currency)
      INTO v_quote FROM deals
     WHERE account_id = v_flow.account_id AND contact_id = p_contact_id
       AND product_id = v_flow.product_id AND order_stage NOT IN ('delivered', 'cancelled');
    IF v_quote IS NULL THEN
      SELECT jsonb_build_object('product_id', id, 'price', price, 'currency', currency)
        INTO v_quote FROM products WHERE id = v_flow.product_id;
    END IF;
  END IF;

  BEGIN
    INSERT INTO flow_runs (flow_id, account_id, user_id, contact_id, conversation_id, status, current_node_key, quote)
    VALUES (v_flow.id, v_flow.account_id, v_flow.user_id, p_contact_id, p_conversation_id, 'active', v_flow.entry_node_id, v_quote)
    RETURNING * INTO v_run;
  EXCEPTION WHEN unique_violation THEN
    RETURN NULL;
  END;

  INSERT INTO flow_run_events (flow_run_id, event_type, node_key, payload)
  VALUES (v_run.id, 'started', v_flow.entry_node_id, jsonb_build_object(
    'flow_id', v_flow.id, 'trigger_type', v_flow.trigger_type, 'meta_message_id', p_meta_message_id));

  UPDATE flows SET execution_count = execution_count + 1, last_executed_at = now() WHERE id = v_flow.id;

  IF v_flow.product_id IS NOT NULL THEN
    BEGIN
      PERFORM order_write(
        v_flow.account_id, p_contact_id, v_flow.product_id, 'interested', 'flow', NULL,
        p_conversation_id, NULL, v_quote,
        jsonb_build_object('flow_id', v_flow.id, 'flow_run_id', v_run.id),
        'flow:' || v_run.id::TEXT || ':start'
      );
    EXCEPTION WHEN OTHERS THEN
      -- The customer still gets the reply.
      RAISE WARNING 'order tracking failed: %', SQLERRM;
    END;
  END IF;

  RETURN to_jsonb(v_run);
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_order_pipeline(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.order_write(UUID, UUID, UUID, TEXT, TEXT, UUID, UUID, UUID, JSONB, JSONB, TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.order_record_flow_step(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.order_note_receipt() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.order_set_stage(UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.order_create(UUID, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.order_write(UUID, UUID, UUID, TEXT, TEXT, UUID, UUID, UUID, JSONB, JSONB, TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.order_record_flow_step(UUID, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.order_set_stage(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.order_create(UUID, UUID, UUID) TO authenticated;

-- Live updates for the inbox sidebar and the orders board.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'deals'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.deals;
  END IF;
END $$;

-- As 075, also refusing to discard a workspace that holds order history.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM products WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM payment_methods WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM order_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM outbound_audit WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;
