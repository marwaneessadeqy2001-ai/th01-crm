-- ============================================================
-- 075: product catalog, payment methods, product-linked flows
--
--   products          what is sold, with its current price
--   payment_methods   instruction texts, shared (product_id NULL) or
--                     specific to one product
--   flows.product_id  the product a flow sells
--   flow_runs.quote   the price quoted when the run started
--
-- flow_context() also returns the catalog, so replying to a known
-- customer needs no extra round trip. Additive only. No prices,
-- account numbers or media belong in this file: they are data.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (code ~ '^[a-z0-9_]{1,40}$'),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  description TEXT,
  price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  currency TEXT NOT NULL DEFAULT 'MAD' CHECK (currency ~ '^[A-Z]{3}$'),
  kind TEXT NOT NULL DEFAULT 'ready_made' CHECK (kind IN ('ready_made', 'personalized')),
  -- 'automatic' is reserved: nothing delivers automatically yet.
  delivery_mode TEXT NOT NULL DEFAULT 'manual' CHECK (delivery_mode IN ('manual', 'automatic')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT products_personalized_is_manual
    CHECK (kind = 'ready_made' OR delivery_mode = 'manual'),
  UNIQUE (account_id, code),
  -- Target of the same-account foreign keys below.
  UNIQUE (id, account_id)
);

CREATE TABLE IF NOT EXISTS public.payment_methods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  product_id UUID,
  code TEXT NOT NULL CHECK (code ~ '^[a-z0-9_]{1,40}$'),
  label TEXT NOT NULL CHECK (btrim(label) <> ''),
  instructions TEXT NOT NULL CHECK (btrim(instructions) <> ''),
  position INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (product_id, account_id)
    REFERENCES public.products (id, account_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_methods_shared_code
  ON public.payment_methods (account_id, code) WHERE product_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_methods_product_code
  ON public.payment_methods (account_id, product_id, code) WHERE product_id IS NOT NULL;

ALTER TABLE public.flows ADD COLUMN IF NOT EXISTS product_id UUID;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'flows_product_same_account') THEN
    -- NO ACTION: a product a flow uses cannot be deleted on its own,
    -- while deleting the whole account still cascades.
    ALTER TABLE public.flows ADD CONSTRAINT flows_product_same_account
      FOREIGN KEY (product_id, account_id) REFERENCES public.products (id, account_id);
  END IF;
END $$;

ALTER TABLE public.flow_runs ADD COLUMN IF NOT EXISTS quote JSONB;

-- Members read; only admins write. Payment instructions are private
-- account data.
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_methods ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['products', 'payment_methods'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %1$s_select ON public.%1$s', t);
    EXECUTE format('CREATE POLICY %1$s_select ON public.%1$s FOR SELECT USING (is_account_member(account_id))', t);
    EXECUTE format('DROP POLICY IF EXISTS %1$s_insert ON public.%1$s', t);
    EXECUTE format('CREATE POLICY %1$s_insert ON public.%1$s FOR INSERT WITH CHECK (is_account_member(account_id, ''admin''))', t);
    EXECUTE format('DROP POLICY IF EXISTS %1$s_update ON public.%1$s', t);
    EXECUTE format('CREATE POLICY %1$s_update ON public.%1$s FOR UPDATE USING (is_account_member(account_id, ''admin'')) WITH CHECK (is_account_member(account_id, ''admin''))', t);
    EXECUTE format('DROP POLICY IF EXISTS %1$s_delete ON public.%1$s', t);
    EXECUTE format('CREATE POLICY %1$s_delete ON public.%1$s FOR DELETE USING (is_account_member(account_id, ''admin''))', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    EXECUTE format('DROP TRIGGER IF EXISTS set_updated_at ON public.%I', t);
    EXECUTE format('CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()', t);
  END LOOP;
END $$;

-- As 058, plus product_id.
CREATE OR REPLACE FUNCTION public.replace_flow_graph(
  p_flow_id UUID,
  p_nodes JSONB,
  p_flow JSONB
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cancelled INTEGER;
BEGIN
  IF p_flow IS NULL OR jsonb_typeof(p_flow) <> 'object' THEN
    RAISE EXCEPTION 'p_flow must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_cancelled := replace_flow_nodes(p_flow_id, p_nodes);

  UPDATE flows
  SET name = CASE WHEN p_flow ? 'name' THEN p_flow->>'name' ELSE name END,
      description = CASE WHEN p_flow ? 'description' THEN p_flow->>'description' ELSE description END,
      trigger_type = CASE WHEN p_flow ? 'trigger_type' THEN p_flow->>'trigger_type' ELSE trigger_type END,
      trigger_config = CASE WHEN p_flow ? 'trigger_config' THEN p_flow->'trigger_config' ELSE trigger_config END,
      entry_node_id = CASE WHEN p_flow ? 'entry_node_id' THEN p_flow->>'entry_node_id' ELSE entry_node_id END,
      fallback_policy = CASE WHEN p_flow ? 'fallback_policy' THEN p_flow->'fallback_policy' ELSE fallback_policy END,
      product_id = CASE WHEN p_flow ? 'product_id' THEN (p_flow->>'product_id')::UUID ELSE product_id END,
      updated_at = NOW()
  WHERE id = p_flow_id;

  RETURN v_cancelled;
END;
$$;

-- As 074, plus the account's catalog.
CREATE OR REPLACE FUNCTION public.flow_context(
  p_account_id UUID,
  p_contact_id UUID,
  p_meta_message_id TEXT,
  p_context_message_id TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_runs JSONB;
  v_ids UUID[];
  v_active_flow UUID;
  v_duplicate BOOLEAN := FALSE;
  v_prompt_run UUID;
  v_flows JSONB;
  v_nodes JSONB;
  v_products JSONB;
  v_methods JSONB;
BEGIN
  SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.started_at DESC), '[]'::jsonb),
         array_agg(r.id)
    INTO v_runs, v_ids
    FROM flow_runs r
   WHERE r.account_id = p_account_id AND r.contact_id = p_contact_id;

  IF v_ids IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM flow_run_events e
       WHERE e.flow_run_id = ANY (v_ids)
         AND e.event_type IN ('started', 'reply_received')
         AND e.payload->>'meta_message_id' = p_meta_message_id
    ) INTO v_duplicate;

    IF p_context_message_id IS NOT NULL THEN
      SELECT e.flow_run_id INTO v_prompt_run
        FROM flow_run_events e
       WHERE e.flow_run_id = ANY (v_ids)
         AND e.event_type = 'message_sent'
         AND e.payload->>'whatsapp_message_id' = p_context_message_id
       LIMIT 1;
    END IF;
  END IF;

  SELECT r.flow_id INTO v_active_flow
    FROM flow_runs r
   WHERE r.account_id = p_account_id AND r.contact_id = p_contact_id AND r.status = 'active'
   LIMIT 1;

  SELECT COALESCE(jsonb_agg(to_jsonb(f) ORDER BY f.created_at), '[]'::jsonb)
    INTO v_flows
    FROM flows f
   WHERE f.account_id = p_account_id AND (f.status = 'active' OR f.id = v_active_flow);

  SELECT COALESCE(jsonb_agg(to_jsonb(n)), '[]'::jsonb)
    INTO v_nodes
    FROM flow_nodes n
    JOIN flows f ON f.id = n.flow_id
   WHERE f.account_id = p_account_id AND (f.status = 'active' OR f.id = v_active_flow);

  SELECT COALESCE(jsonb_agg(to_jsonb(p)), '[]'::jsonb)
    INTO v_products FROM products p WHERE p.account_id = p_account_id;

  SELECT COALESCE(jsonb_agg(to_jsonb(m)), '[]'::jsonb)
    INTO v_methods FROM payment_methods m WHERE m.account_id = p_account_id;

  RETURN jsonb_build_object(
    'runs', v_runs,
    'duplicate', v_duplicate,
    'prompt_run_id', v_prompt_run,
    'flows', v_flows,
    'nodes', v_nodes,
    'products', v_products,
    'payment_methods', v_methods
  );
END;
$$;

-- As 074, plus the price quote.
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
    SELECT jsonb_build_object('product_id', id, 'price', price, 'currency', currency)
      INTO v_quote FROM products WHERE id = v_flow.product_id;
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

  RETURN to_jsonb(v_run);
END;
$$;

-- As 071, also refusing to discard a workspace that holds a catalog.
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
