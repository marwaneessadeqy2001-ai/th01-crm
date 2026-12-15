-- ============================================================
-- 078: smart follow-ups (Phase 5.3)
--
-- Order-based follow-ups that stay inside WhatsApp's free service window.
--
--   * followup_rules     editable per account / product / order stage
--   * followup_jobs      one planned follow-up for one order; armed inside the
--                        order_write() transaction (trigger on order_events)
--   * followup_events    append-only history
--   * followup_tasks     manual follow-up when automation is blocked
--   * messaging_quota    free service-message tier per PHONE NUMBER and month,
--                        reserved atomically
--   * ctwa_windows       Click-to-WhatsApp free entry point windows
--   * messages.*         delivery time and Meta pricing for EVERY outbound
--                        message (flows included)
--
-- Policy encoded in the database, not only in code:
--   * automatic follow-ups only within 23 h (cutoff cannot exceed 23 h) of the
--     customer's last inbound message
--   * free-form messages only: no template action can be stored (paid
--     templates are deferred)
--   * at most 2 follow-ups per order by default, delays/limits configurable
--   * a send whose outcome is uncertain is never resent automatically
--
-- Nothing here changes an existing function, trigger body or flow path.
-- Follow-ups are OFF until an account turns them on. Additive only.
-- ============================================================

-- ---- settings ----------------------------------------------

CREATE TABLE IF NOT EXISTS public.followup_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  -- Never longer than 23 h: the customer's 24 h window minus a safety hour.
  window_cutoff_minutes INTEGER NOT NULL DEFAULT 1380
    CHECK (window_cutoff_minutes BETWEEN 60 AND 1380),
  max_followups_per_order INTEGER NOT NULL DEFAULT 2
    CHECK (max_followups_per_order BETWEEN 0 AND 10),
  min_gap_minutes INTEGER NOT NULL DEFAULT 60
    CHECK (min_gap_minutes BETWEEN 0 AND 1380),
  quiet_start TIME,
  quiet_end TIME,
  timezone TEXT NOT NULL DEFAULT 'UTC' CHECK (timezone ~ '^[A-Za-z0-9_+/-]{1,64}$'),
  -- Free service tier (per phone number, per month). Meta can change it.
  quota_safety_margin INTEGER NOT NULL DEFAULT 50 CHECK (quota_safety_margin >= 0),
  -- A number shared with another provider (e.g. Garean) is used by senders we
  -- cannot see. Until Meta's own usage figure is fetched, quota is "uncertain".
  quota_requires_reconciliation BOOLEAN NOT NULL DEFAULT TRUE,
  quota_max_reconcile_age_hours INTEGER NOT NULL DEFAULT 36 CHECK (quota_max_reconcile_age_hours > 0),
  optout_keywords TEXT[] NOT NULL DEFAULT ARRAY[
    'stop', 'unsubscribe', 'arret', 'arrêt', 'توقف', 'وقف', 'ايقاف', 'إيقاف'],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((quiet_start IS NULL) = (quiet_end IS NULL))
);

-- ---- rules -------------------------------------------------

-- Valid action list: free-form only. No template action exists.
CREATE OR REPLACE FUNCTION public.followup_actions_valid(p_actions JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  a JSONB;
  sends INTEGER := 0;
BEGIN
  IF p_actions IS NULL OR jsonb_typeof(p_actions) <> 'array'
     OR jsonb_array_length(p_actions) NOT BETWEEN 1 AND 10 THEN
    RETURN FALSE;
  END IF;
  FOR a IN SELECT * FROM jsonb_array_elements(p_actions) LOOP
    IF jsonb_typeof(a) <> 'object' THEN RETURN FALSE; END IF;
    CASE a->>'type'
      WHEN 'send_message' THEN
        sends := sends + 1;
        IF jsonb_typeof(a->'text') <> 'string' OR btrim(a->>'text') = ''
           OR length(a->>'text') > 1024 THEN
          RETURN FALSE;
        END IF;
      WHEN 'add_tag', 'remove_tag' THEN
        IF jsonb_typeof(a->'tag_id') <> 'string' THEN RETURN FALSE; END IF;
      WHEN 'set_order_stage' THEN
        IF (a->>'stage') IS NULL OR (a->>'stage') NOT IN
           ('interested', 'preview_sent', 'purchase_intent', 'payment_info_sent') THEN
          RETURN FALSE;
        END IF;
      WHEN 'create_task' THEN
        NULL;
      ELSE
        RETURN FALSE;  -- includes any template / paid action
    END CASE;
  END LOOP;
  -- One free-form message per follow-up keeps cost, delivery and quota exact.
  RETURN sends <= 1;
END;
$$;

CREATE TABLE IF NOT EXISTS public.followup_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  product_id UUID,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  trigger_stage TEXT NOT NULL CHECK (trigger_stage IN
    ('interested', 'preview_sent', 'purchase_intent', 'payment_info_sent')),
  delay_seconds INTEGER NOT NULL CHECK (delay_seconds BETWEEN 60 AND 82800),
  max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts BETWEEN 1 AND 5),
  rearm_after_reply BOOLEAN NOT NULL DEFAULT FALSE,
  conditions JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(conditions) = 'object'),
  actions JSONB NOT NULL CHECK (public.followup_actions_valid(actions)),
  manual_task_when_blocked BOOLEAN NOT NULL DEFAULT TRUE,
  -- Only free-form, free-tier sends exist. Paid sending is a later phase.
  spend_policy TEXT NOT NULL DEFAULT 'free_only' CHECK (spend_policy = 'free_only'),
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  -- Placeholder text must be edited (flag cleared) before a rule can go live.
  is_example BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT (is_example AND is_active)),
  CONSTRAINT followup_rules_product_same_account
    FOREIGN KEY (product_id, account_id) REFERENCES public.products (id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_followup_rules_lookup
  ON public.followup_rules (account_id, trigger_stage) WHERE is_active;

DROP TRIGGER IF EXISTS set_updated_at ON public.followup_rules;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.followup_rules
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.followup_settings;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.followup_settings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---- Meta pricing facts on every outbound message ----------

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pricing_type TEXT,
  ADD COLUMN IF NOT EXISTS pricing_category TEXT,
  ADD COLUMN IF NOT EXISTS pricing_subtype TEXT,
  ADD COLUMN IF NOT EXISTS pricing_model TEXT,
  ADD COLUMN IF NOT EXISTS quota_counted_at TIMESTAMPTZ;

ALTER TABLE public.pending_message_statuses
  ADD COLUMN IF NOT EXISTS pricing_type TEXT,
  ADD COLUMN IF NOT EXISTS pricing_category TEXT,
  ADD COLUMN IF NOT EXISTS pricing_subtype TEXT,
  ADD COLUMN IF NOT EXISTS pricing_model TEXT;

-- ---- free-tier quota per phone number ----------------------

CREATE TABLE IF NOT EXISTS public.messaging_quota (
  phone_number_id TEXT NOT NULL,
  period_start DATE NOT NULL,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  free_limit INTEGER NOT NULL DEFAULT 1000 CHECK (free_limit >= 0),
  -- Delivered free-tier messages this app saw (all origins, flows included).
  confirmed_free INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_free >= 0),
  -- Follow-ups sent or about to be sent whose delivery is not yet known.
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  -- Meta's own figure (pricing_analytics), which includes other providers.
  meta_reported_free INTEGER CHECK (meta_reported_free >= 0),
  reconciled_at TIMESTAMPTZ,
  -- Informational: usage Meta reports that this app did not send.
  external_estimate INTEGER GENERATED ALWAYS AS
    (GREATEST(COALESCE(meta_reported_free, 0) - confirmed_free, 0)) STORED,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (phone_number_id, period_start)
);
CREATE INDEX IF NOT EXISTS idx_messaging_quota_account ON public.messaging_quota (account_id);

-- Snapshots of Meta's pricing_analytics for reconciliation.
CREATE TABLE IF NOT EXISTS public.messaging_usage_snapshots (
  phone_number_id TEXT NOT NULL,
  period_start DATE NOT NULL,
  pricing_type TEXT NOT NULL,
  pricing_category TEXT NOT NULL,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  volume BIGINT NOT NULL CHECK (volume >= 0),
  cost NUMERIC,
  fetched_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (phone_number_id, period_start, pricing_type, pricing_category)
);

-- ---- Click-to-WhatsApp free entry point windows ------------

CREATE TABLE IF NOT EXISTS public.ctwa_windows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  -- candidate: the lead arrived from an ad. confirmed: Meta billed a message
  -- as free_entry_point. Only a confirmed window lifts the quota need.
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'confirmed', 'expired')),
  source_id TEXT,
  source_type TEXT,
  inbound_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ctwa_windows_contact ON public.ctwa_windows (account_id, contact_id, expires_at DESC);

-- ---- jobs, events, tasks, opt-outs -------------------------

CREATE TABLE IF NOT EXISTS public.followup_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  rule_id UUID REFERENCES public.followup_rules(id) ON DELETE SET NULL,
  deal_id UUID NOT NULL REFERENCES public.deals(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  arm_stage TEXT NOT NULL,
  arm_key TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  -- The rule as it was when armed, so later edits do not rewrite history.
  rule_snapshot JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN (
    'scheduled', 'sending', 'sent', 'delivered', 'read', 'failed',
    'cancelled', 'skipped', 'blocked', 'unknown_outcome')),
  reason TEXT,
  run_at TIMESTAMPTZ NOT NULL,
  deadline_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  send_attempted_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  cost_class TEXT CHECK (cost_class IN ('free', 'free_entry_point', 'uncertain', 'billable', 'impossible')),
  quota_reserved BOOLEAN NOT NULL DEFAULT FALSE,
  quota_phone TEXT,
  quota_period DATE,
  message_id TEXT,
  delivery_status TEXT,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  error_code INTEGER,
  pricing_type TEXT,
  pricing_category TEXT,
  pricing_subtype TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Duplicate guard: one job per (order, rule, arming event).
CREATE UNIQUE INDEX IF NOT EXISTS uq_followup_jobs_arm
  ON public.followup_jobs (deal_id, rule_id, arm_key);
-- And only one live job per (order, rule).
CREATE UNIQUE INDEX IF NOT EXISTS uq_followup_jobs_live
  ON public.followup_jobs (deal_id, rule_id) WHERE status IN ('scheduled', 'sending');
CREATE INDEX IF NOT EXISTS idx_followup_jobs_due
  ON public.followup_jobs (run_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS idx_followup_jobs_contact
  ON public.followup_jobs (account_id, contact_id) WHERE status IN ('scheduled', 'sending');
CREATE INDEX IF NOT EXISTS idx_followup_jobs_deal ON public.followup_jobs (deal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_followup_jobs_wamid
  ON public.followup_jobs (account_id, message_id) WHERE message_id IS NOT NULL;
DROP TRIGGER IF EXISTS set_updated_at ON public.followup_jobs;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.followup_jobs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE IF NOT EXISTS public.followup_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  job_id UUID REFERENCES public.followup_jobs(id) ON DELETE CASCADE,
  deal_id UUID,
  contact_id UUID,
  event_type TEXT NOT NULL,
  reason TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('system', 'user', 'ai', 'customer', 'meta')),
  actor_role TEXT,
  actor_id UUID,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_followup_events_job ON public.followup_events (job_id, id);
CREATE INDEX IF NOT EXISTS idx_followup_events_deal ON public.followup_events (account_id, deal_id, id DESC);

CREATE TABLE IF NOT EXISTS public.followup_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  job_id UUID REFERENCES public.followup_jobs(id) ON DELETE CASCADE,
  deal_id UUID REFERENCES public.deals(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  suggestion JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
  due_at TIMESTAMPTZ,
  assigned_to UUID,
  completed_by UUID,
  completed_at TIMESTAMPTZ,
  note TEXT,
  created_by_role TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_followup_tasks_job
  ON public.followup_tasks (job_id) WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_followup_tasks_open
  ON public.followup_tasks (account_id, created_at DESC) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS public.contact_followup_optouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at TIMESTAMPTZ,
  cleared_by UUID
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_followup_optout_active
  ON public.contact_followup_optouts (account_id, contact_id) WHERE cleared_at IS NULL;

-- Which role (human or AI) may call which shared action.
CREATE TABLE IF NOT EXISTS public.agent_action_registry (
  action_key TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  allowed_roles TEXT[] NOT NULL,
  mutates BOOLEAN NOT NULL DEFAULT TRUE,
  -- NULL: reserved for a later phase, not callable yet.
  implemented_by TEXT
);

-- ---- row security ------------------------------------------

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['followup_settings', 'followup_rules', 'followup_jobs', 'followup_events',
    'followup_tasks', 'messaging_quota', 'messaging_usage_snapshots', 'ctwa_windows',
    'contact_followup_optouts', 'agent_action_registry']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;
GRANT USAGE, SELECT ON SEQUENCE public.followup_events_id_seq TO service_role;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['followup_settings', 'followup_rules', 'followup_jobs', 'followup_events',
    'followup_tasks', 'messaging_quota', 'messaging_usage_snapshots', 'ctwa_windows',
    'contact_followup_optouts']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.is_account_member(account_id))',
      t || '_select', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS agent_action_registry_select ON public.agent_action_registry;
CREATE POLICY agent_action_registry_select ON public.agent_action_registry
  FOR SELECT TO authenticated USING (TRUE);

-- Settings and rules are edited from the UI by admins, within the CHECKs above.
GRANT INSERT, UPDATE, DELETE ON TABLE public.followup_settings TO authenticated;
GRANT INSERT, UPDATE, DELETE ON TABLE public.followup_rules TO authenticated;
DROP POLICY IF EXISTS followup_settings_write ON public.followup_settings;
CREATE POLICY followup_settings_write ON public.followup_settings
  FOR ALL TO authenticated
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS followup_rules_write ON public.followup_rules;
CREATE POLICY followup_rules_write ON public.followup_rules
  FOR ALL TO authenticated
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));

-- ---- helpers -----------------------------------------------

CREATE OR REPLACE FUNCTION public.followup_norm_text(p_text TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT lower(btrim(regexp_replace(COALESCE(p_text, ''),
    '^[\s[:punct:]،؟!]+|[\s[:punct:]،؟!]+$', '', 'g')))
$$;

CREATE OR REPLACE FUNCTION public.followup__log(
  p_account UUID, p_job UUID, p_deal UUID, p_contact UUID, p_type TEXT, p_reason TEXT,
  p_actor_type TEXT DEFAULT 'system', p_role TEXT DEFAULT 'system', p_actor_id UUID DEFAULT NULL,
  p_detail JSONB DEFAULT '{}'::jsonb
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO followup_events (account_id, job_id, deal_id, contact_id, event_type, reason,
                               actor_type, actor_role, actor_id, detail)
  VALUES (p_account, p_job, p_deal, p_contact, p_type, p_reason, p_actor_type, p_role, p_actor_id,
          COALESCE(p_detail, '{}'::jsonb))
$$;

CREATE OR REPLACE FUNCTION public.followup__period(p_account UUID, p_now TIMESTAMPTZ)
RETURNS DATE
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT date_trunc('month', p_now AT TIME ZONE COALESCE(
    (SELECT timezone FROM followup_settings WHERE account_id = p_account), 'UTC'))::DATE
$$;

-- Atomic reservation: either the whole unit fits under the limit or nothing
-- changes. One UPDATE, so concurrent callers serialise on the row.
CREATE OR REPLACE FUNCTION public.followup__reserve(
  p_account UUID, p_phone TEXT, p_period DATE, p_n INTEGER, p_margin INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ok INTEGER;
BEGIN
  INSERT INTO messaging_quota (phone_number_id, period_start, account_id)
  VALUES (p_phone, p_period, p_account)
  ON CONFLICT (phone_number_id, period_start) DO NOTHING;

  UPDATE messaging_quota
     SET reserved = reserved + p_n, updated_at = now()
   WHERE phone_number_id = p_phone AND period_start = p_period AND account_id = p_account
     AND GREATEST(confirmed_free, COALESCE(meta_reported_free, 0)) + reserved + p_n + p_margin <= free_limit;
  GET DIAGNOSTICS v_ok = ROW_COUNT;
  RETURN v_ok = 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.followup__release(p_job UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM followup_jobs WHERE id = p_job AND quota_reserved FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE messaging_quota SET reserved = GREATEST(reserved - 1, 0), updated_at = now()
   WHERE phone_number_id = j.quota_phone AND period_start = j.quota_period;
  UPDATE followup_jobs SET quota_reserved = FALSE WHERE id = p_job;
END;
$$;

CREATE OR REPLACE FUNCTION public.followup__task(
  p_job UUID, p_reason TEXT, p_role TEXT DEFAULT 'system'
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM followup_jobs WHERE id = p_job;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO followup_tasks (account_id, job_id, deal_id, contact_id, conversation_id, reason,
                              suggestion, created_by_role)
  VALUES (j.account_id, j.id, j.deal_id, j.contact_id, j.conversation_id, p_reason,
          jsonb_build_object('actions', j.rule_snapshot->'actions', 'rule', j.rule_snapshot->>'name'),
          p_role)
  ON CONFLICT (job_id) WHERE job_id IS NOT NULL DO NOTHING;
END;
$$;

-- Ends a job that will not be sent. Releases any quota it held.
CREATE OR REPLACE FUNCTION public.followup__finish(
  p_job UUID, p_status TEXT, p_reason TEXT, p_task BOOLEAN DEFAULT FALSE,
  p_actor_type TEXT DEFAULT 'system', p_role TEXT DEFAULT 'system', p_actor_id UUID DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
BEGIN
  PERFORM followup__release(p_job);
  UPDATE followup_jobs SET status = p_status, reason = p_reason
   WHERE id = p_job RETURNING * INTO j;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, p_status, p_reason,
                        p_actor_type, p_role, p_actor_id);
  IF p_task AND COALESCE((j.rule_snapshot->>'manual_task_when_blocked')::BOOLEAN, TRUE) THEN
    PERFORM followup__task(j.id, p_reason);
  END IF;
END;
$$;

-- Cancels live jobs (scheduled, or claimed but not yet handed to Meta).
CREATE OR REPLACE FUNCTION public.followup_cancel_jobs(
  p_account UUID, p_deal UUID, p_contact UUID, p_reason TEXT,
  p_except_stage TEXT DEFAULT NULL,
  p_actor_type TEXT DEFAULT 'system', p_role TEXT DEFAULT 'system', p_actor_id UUID DEFAULT NULL
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
  v_n INTEGER := 0;
BEGIN
  FOR v_id IN
    SELECT id FROM followup_jobs
     WHERE account_id = p_account
       AND (p_deal IS NULL OR deal_id = p_deal)
       AND (p_contact IS NULL OR contact_id = p_contact)
       AND (status = 'scheduled' OR (status = 'sending' AND send_attempted_at IS NULL))
       AND (p_except_stage IS NULL OR arm_stage <> p_except_stage)
     FOR UPDATE
  LOOP
    PERFORM followup__finish(v_id, 'cancelled', p_reason, FALSE, p_actor_type, p_role, p_actor_id);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- ---- opt-out -----------------------------------------------

CREATE OR REPLACE FUNCTION public.followup_opt_out_set(
  p_account UUID, p_contact UUID, p_source TEXT, p_role TEXT DEFAULT 'system', p_actor_id UUID DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows INTEGER;
  v_new BOOLEAN;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contacts WHERE id = p_contact AND account_id = p_account) THEN
    RETURN FALSE;
  END IF;
  INSERT INTO contact_followup_optouts (account_id, contact_id, source)
  VALUES (p_account, p_contact, p_source)
  ON CONFLICT (account_id, contact_id) WHERE cleared_at IS NULL DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  v_new := v_rows > 0;
  PERFORM followup_cancel_jobs(p_account, NULL, p_contact, 'opted_out', NULL,
                               CASE WHEN p_role LIKE '%ai' THEN 'ai' WHEN p_role = 'human_agent' THEN 'user' ELSE 'system' END,
                               p_role, p_actor_id);
  IF v_new THEN
    PERFORM followup__log(p_account, NULL, NULL, p_contact, 'opt_out', p_source,
                          CASE WHEN p_source LIKE 'meta%' THEN 'meta' WHEN p_source = 'keyword' THEN 'customer' ELSE 'system' END,
                          p_role, p_actor_id);
  END IF;
  RETURN v_new;
END;
$$;

-- Clearing an opt-out is a human decision only.
CREATE OR REPLACE FUNCTION public.followup_opt_out_clear(p_contact UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_n INTEGER;
BEGIN
  SELECT account_id INTO v_account FROM contacts WHERE id = p_contact;
  IF v_account IS NULL OR NOT is_account_member(v_account, 'agent') THEN
    RAISE EXCEPTION 'contact not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE contact_followup_optouts SET cleared_at = now(), cleared_by = auth.uid()
   WHERE account_id = v_account AND contact_id = p_contact AND cleared_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN
    PERFORM followup__log(v_account, NULL, NULL, p_contact, 'opt_out_cleared', 'staff',
                          'user', 'human_agent', auth.uid());
  END IF;
  RETURN v_n > 0;
END;
$$;

-- ---- planning ----------------------------------------------

CREATE OR REPLACE FUNCTION public.followup_plan(
  p_deal UUID,
  p_arm_key TEXT,
  p_base TIMESTAMPTZ DEFAULT clock_timestamp(),
  p_only_rule UUID DEFAULT NULL,
  p_rearm_only BOOLEAN DEFAULT FALSE,
  p_actor_type TEXT DEFAULT 'system',
  p_role TEXT DEFAULT 'system',
  p_actor_id UUID DEFAULT NULL
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  d deals%ROWTYPE;
  s followup_settings%ROWTYPE;
  r followup_rules%ROWTYPE;
  v_conv UUID;
  v_last_inbound TIMESTAMPTZ;
  v_deadline TIMESTAMPTZ;
  v_run TIMESTAMPTZ;
  v_total INTEGER;
  v_rule_n INTEGER;
  v_last_sent TIMESTAMPTZ;
  v_job UUID;
  v_status TEXT;
  v_reason TEXT;
  v_made INTEGER := 0;
BEGIN
  SELECT * INTO d FROM deals WHERE id = p_deal AND product_id IS NOT NULL;
  IF NOT FOUND OR d.order_stage NOT IN ('interested', 'preview_sent', 'purchase_intent', 'payment_info_sent') THEN
    RETURN 0;
  END IF;
  SELECT * INTO s FROM followup_settings WHERE account_id = d.account_id;
  IF NOT FOUND OR NOT s.enabled THEN RETURN 0; END IF;
  IF EXISTS (SELECT 1 FROM contact_followup_optouts
              WHERE account_id = d.account_id AND contact_id = d.contact_id AND cleared_at IS NULL) THEN
    RETURN 0;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('followup|' || p_deal::TEXT, 0));

  SELECT id, last_inbound_at INTO v_conv, v_last_inbound FROM conversations
   WHERE account_id = d.account_id AND contact_id = d.contact_id
     AND (d.conversation_id IS NULL OR id = d.conversation_id)
   ORDER BY last_inbound_at DESC NULLS LAST LIMIT 1;
  v_deadline := v_last_inbound + make_interval(mins => s.window_cutoff_minutes);

  SELECT count(*), max(sent_at) INTO v_total, v_last_sent FROM followup_jobs
   WHERE deal_id = p_deal AND status NOT IN ('cancelled', 'skipped', 'blocked');

  FOR r IN
    SELECT * FROM followup_rules
     WHERE account_id = d.account_id AND is_active AND trigger_stage = d.order_stage
       AND (product_id IS NULL OR product_id = d.product_id)
       AND (p_only_rule IS NULL OR id = p_only_rule)
       AND (NOT p_rearm_only OR rearm_after_reply)
     ORDER BY created_at
  LOOP
    IF v_total >= s.max_followups_per_order THEN
      PERFORM followup__log(d.account_id, NULL, p_deal, d.contact_id, 'not_armed', 'cap_reached',
                            p_actor_type, p_role, p_actor_id, jsonb_build_object('rule_id', r.id));
      EXIT;
    END IF;
    SELECT count(*) INTO v_rule_n FROM followup_jobs
     WHERE deal_id = p_deal AND rule_id = r.id AND status NOT IN ('cancelled', 'skipped', 'blocked');
    IF v_rule_n >= r.max_attempts THEN CONTINUE; END IF;

    v_run := p_base + make_interval(secs => r.delay_seconds);
    IF v_last_sent IS NOT NULL THEN
      v_run := GREATEST(v_run, v_last_sent + make_interval(mins => s.min_gap_minutes));
    END IF;

    IF v_last_inbound IS NULL OR v_run >= v_deadline THEN
      v_status := 'skipped';
      v_reason := 'outside_window';
    ELSE
      v_status := 'scheduled';
      v_reason := NULL;
    END IF;

    INSERT INTO followup_jobs (account_id, rule_id, deal_id, contact_id, conversation_id, arm_stage,
                               arm_key, attempt, rule_snapshot, status, reason, run_at, deadline_at)
    VALUES (d.account_id, r.id, p_deal, d.contact_id, v_conv, d.order_stage, p_arm_key, v_rule_n + 1,
            jsonb_build_object('name', r.name, 'actions', r.actions, 'delay_seconds', r.delay_seconds,
                               'conditions', r.conditions,
                               'manual_task_when_blocked', r.manual_task_when_blocked),
            v_status, v_reason, v_run, v_deadline)
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_job;

    IF v_job IS NOT NULL THEN
      v_made := v_made + 1;
      IF v_status = 'scheduled' THEN v_total := v_total + 1; END IF;
      PERFORM followup__log(d.account_id, v_job, p_deal, d.contact_id,
                            CASE WHEN v_status = 'scheduled' THEN 'armed' ELSE 'skipped' END, v_reason,
                            p_actor_type, p_role, p_actor_id,
                            jsonb_build_object('run_at', v_run, 'deadline_at', v_deadline, 'arm_key', p_arm_key));
      IF v_status = 'skipped' THEN
        PERFORM followup__task(v_job, 'outside_window', p_role);
      END IF;
      v_job := NULL;
    END IF;
  END LOOP;
  RETURN v_made;
END;
$$;

-- Arming happens in the order_write() transaction: order_write appends an
-- order_events row and this trigger runs in the same transaction, under the
-- same per-order lock. A failure here must never undo an order change.
CREATE OR REPLACE FUNCTION public.followup_on_order_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.event_type = 'receipt_candidate' THEN
    PERFORM followup_cancel_jobs(NEW.account_id, NEW.deal_id, NULL, 'receipt_candidate');
  ELSIF NEW.event_type IN ('created', 'stage_changed') THEN
    PERFORM followup_cancel_jobs(NEW.account_id, NEW.deal_id, NULL,
      CASE WHEN NEW.to_stage IN ('proof_received', 'paid', 'preparing', 'delivered', 'cancelled')
           THEN 'order_' || NEW.to_stage ELSE 'stage_changed' END,
      NEW.to_stage);
    PERFORM followup_plan(NEW.deal_id, 'event:' || NEW.id::TEXT, clock_timestamp(), NULL, FALSE,
      CASE NEW.actor_type WHEN 'user' THEN 'user' ELSE 'system' END,
      CASE NEW.actor_type WHEN 'user' THEN 'human_agent' ELSE 'system' END, NEW.actor_id);
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'followup_on_order_event: %', SQLERRM;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS order_events_followups ON public.order_events;
CREATE TRIGGER order_events_followups AFTER INSERT ON public.order_events
  FOR EACH ROW EXECUTE FUNCTION public.followup_on_order_event();

-- A customer message: cancel what is scheduled, honour opt-out words, and
-- re-arm rules that ask for it. Runs in the inbound transaction, so it is
-- cheap and never raises.
CREATE OR REPLACE FUNCTION public.followup_on_inbound()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_contact UUID;
  v_kw TEXT[];
  v_norm TEXT;
  v_deal UUID;
BEGIN
  SELECT account_id, contact_id INTO v_account, v_contact
    FROM conversations WHERE id = NEW.conversation_id;
  IF v_account IS NULL THEN RETURN NEW; END IF;

  IF NEW.content_type = 'text' AND NEW.content_text IS NOT NULL AND length(NEW.content_text) <= 40 THEN
    SELECT optout_keywords INTO v_kw FROM followup_settings WHERE account_id = v_account;
    v_kw := COALESCE(v_kw, ARRAY['stop', 'unsubscribe', 'arret', 'arrêt', 'توقف', 'وقف', 'ايقاف', 'إيقاف']);
    v_norm := followup_norm_text(NEW.content_text);
    IF v_norm <> '' AND EXISTS (SELECT 1 FROM unnest(v_kw) k WHERE followup_norm_text(k) = v_norm) THEN
      PERFORM followup_opt_out_set(v_account, v_contact, 'keyword');
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM followup_jobs
              WHERE account_id = v_account AND contact_id = v_contact
                AND (status = 'scheduled' OR (status = 'sending' AND send_attempted_at IS NULL))) THEN
    PERFORM followup_cancel_jobs(v_account, NULL, v_contact, 'customer_replied', NULL,
                                 'system', 'system');
  END IF;

  FOR v_deal IN
    SELECT d.id FROM deals d
     WHERE d.account_id = v_account AND d.contact_id = v_contact AND d.product_id IS NOT NULL
       AND d.order_stage IN ('interested', 'preview_sent', 'purchase_intent', 'payment_info_sent')
       AND EXISTS (SELECT 1 FROM followup_rules fr WHERE fr.account_id = v_account AND fr.is_active
                    AND fr.rearm_after_reply AND fr.trigger_stage = d.order_stage)
  LOOP
    PERFORM followup_plan(v_deal, 'reply:' || NEW.id::TEXT, clock_timestamp(), NULL, TRUE);
  END LOOP;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'followup_on_inbound: %', SQLERRM;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS messages_followup_inbound ON public.messages;
CREATE TRIGGER messages_followup_inbound AFTER INSERT ON public.messages
  FOR EACH ROW WHEN (NEW.sender_type = 'customer')
  EXECUTE FUNCTION public.followup_on_inbound();

-- Human takeover (CRM reply, phone echo or manual pause) cancels follow-ups
-- whichever code path set the pause.
CREATE OR REPLACE FUNCTION public.followup_on_takeover()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM followup_cancel_jobs(NEW.account_id, NULL, NEW.contact_id, 'human_takeover');
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'followup_on_takeover: %', SQLERRM;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS conversations_followup_takeover ON public.conversations;
CREATE TRIGGER conversations_followup_takeover AFTER UPDATE OF bot_paused_until ON public.conversations
  FOR EACH ROW WHEN (NEW.bot_paused_until IS NOT NULL AND NEW.bot_paused_until > now()
                     AND NEW.bot_paused_until IS DISTINCT FROM OLD.bot_paused_until)
  EXECUTE FUNCTION public.followup_on_takeover();

-- A lead from a Click-to-WhatsApp ad: candidate free entry point window.
CREATE OR REPLACE FUNCTION public.ctwa_note_referral()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.referral_received_at IS NOT NULL THEN
    INSERT INTO ctwa_windows (account_id, contact_id, source_id, source_type, inbound_at, expires_at)
    VALUES (NEW.account_id, NEW.id, NEW.referral_source->>'source_id', NEW.referral_source->>'source_type',
            NEW.referral_received_at, NEW.referral_received_at + interval '24 hours');
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'ctwa_note_referral: %', SQLERRM;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS contacts_ctwa_referral_ins ON public.contacts;
CREATE TRIGGER contacts_ctwa_referral_ins AFTER INSERT ON public.contacts
  FOR EACH ROW WHEN (NEW.referral_received_at IS NOT NULL)
  EXECUTE FUNCTION public.ctwa_note_referral();
DROP TRIGGER IF EXISTS contacts_ctwa_referral_upd ON public.contacts;
CREATE TRIGGER contacts_ctwa_referral_upd AFTER UPDATE OF referral_received_at ON public.contacts
  FOR EACH ROW WHEN (NEW.referral_received_at IS NOT NULL
                     AND NEW.referral_received_at IS DISTINCT FROM OLD.referral_received_at)
  EXECUTE FUNCTION public.ctwa_note_referral();

-- ---- delivery, pricing, quota (every outbound message) -----

CREATE OR REPLACE FUNCTION public.messages_track_delivery()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_contact UUID;
  v_phone TEXT;
  j followup_jobs%ROWTYPE;
  v_rank_old INTEGER;
  v_rank_new INTEGER;
BEGIN
  IF NEW.status = 'delivered' THEN
    NEW.delivered_at := COALESCE(NEW.delivered_at, now());
  ELSIF NEW.status = 'read' THEN
    NEW.delivered_at := COALESCE(NEW.delivered_at, now());
    NEW.read_at := COALESCE(NEW.read_at, now());
  ELSIF NEW.status = 'failed' THEN
    NEW.failed_at := COALESCE(NEW.failed_at, now());
  END IF;

  SELECT c.account_id, c.contact_id, w.phone_number_id INTO v_account, v_contact, v_phone
    FROM conversations c LEFT JOIN whatsapp_config w ON w.account_id = c.account_id
   WHERE c.id = NEW.conversation_id;
  IF v_account IS NULL THEN RETURN NEW; END IF;

  -- Free service tier: counted once per delivered message, per phone number.
  IF NEW.status IN ('delivered', 'read') AND NEW.quota_counted_at IS NULL
     AND NEW.pricing_subtype = 'free_tier' AND v_phone IS NOT NULL THEN
    INSERT INTO messaging_quota (phone_number_id, period_start, account_id, confirmed_free)
    VALUES (v_phone, followup__period(v_account, now()), v_account, 1)
    ON CONFLICT (phone_number_id, period_start)
    DO UPDATE SET confirmed_free = messaging_quota.confirmed_free + 1, updated_at = now();
    NEW.quota_counted_at := now();
  END IF;

  -- A message Meta billed as free entry point confirms the window.
  IF NEW.pricing_type = 'free_entry_point' AND NEW.status IN ('delivered', 'read') THEN
    UPDATE ctwa_windows SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, now()),
           expires_at = LEAST(now() + interval '7 days', GREATEST(expires_at, now() + interval '24 hours'))
     WHERE id = (SELECT id FROM ctwa_windows WHERE account_id = v_account AND contact_id = v_contact
                  AND status IN ('candidate', 'confirmed') ORDER BY inbound_at DESC LIMIT 1);
    IF NOT FOUND THEN
      INSERT INTO ctwa_windows (account_id, contact_id, status, inbound_at, confirmed_at, expires_at)
      VALUES (v_account, v_contact, 'confirmed', now(), now(), now() + interval '24 hours');
    END IF;
  END IF;

  -- Meta says the person stopped marketing messages or the business blocked them.
  IF NEW.status = 'failed' AND NEW.error_code IN (131050, 130403) THEN
    PERFORM followup_opt_out_set(v_account, v_contact, 'meta_error_' || NEW.error_code);
  END IF;

  -- The follow-up this message belongs to.
  IF NEW.message_id IS NOT NULL THEN
    SELECT * INTO j FROM followup_jobs
     WHERE account_id = v_account AND message_id = NEW.message_id FOR UPDATE;
    IF FOUND THEN
      v_rank_old := array_position(ARRAY['sent', 'delivered', 'read'], j.status);
      v_rank_new := array_position(ARRAY['sent', 'delivered', 'read'], NEW.status);
      IF NEW.status = 'failed' AND j.status IN ('sent', 'sending', 'unknown_outcome') THEN
        PERFORM followup__release(j.id);
        UPDATE followup_jobs SET status = 'failed', delivery_status = 'failed', failed_at = NEW.failed_at,
               error_code = NEW.error_code, reason = COALESCE(reason, 'delivery_failed')
         WHERE id = j.id;
        PERFORM followup__log(v_account, j.id, j.deal_id, j.contact_id, 'failed',
          CASE NEW.error_code WHEN 131049 THEN 'engagement_block_131049' ELSE 'delivery_failed' END,
          'meta', 'system', NULL, jsonb_build_object('error_code', NEW.error_code));
      ELSIF v_rank_new IS NOT NULL AND (v_rank_old IS NULL OR v_rank_new > v_rank_old)
            AND j.status IN ('sent', 'unknown_outcome', 'delivered') THEN
        PERFORM followup__release(j.id);
        UPDATE followup_jobs SET status = NEW.status, delivery_status = NEW.status,
               delivered_at = COALESCE(NEW.delivered_at, delivered_at), read_at = COALESCE(NEW.read_at, read_at),
               pricing_type = COALESCE(NEW.pricing_type, pricing_type),
               pricing_category = COALESCE(NEW.pricing_category, pricing_category),
               pricing_subtype = COALESCE(NEW.pricing_subtype, pricing_subtype)
         WHERE id = j.id;
        PERFORM followup__log(v_account, j.id, j.deal_id, j.contact_id, NEW.status, NULL, 'meta', 'system', NULL,
          jsonb_build_object('pricing_type', NEW.pricing_type, 'pricing_category', NEW.pricing_category,
                             'pricing_subtype', NEW.pricing_subtype));
      END IF;
    END IF;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'messages_track_delivery: %', SQLERRM;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS messages_track_delivery ON public.messages;
CREATE TRIGGER messages_track_delivery BEFORE UPDATE OF status ON public.messages
  FOR EACH ROW WHEN (NEW.sender_type <> 'customer' AND NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.messages_track_delivery();

-- ---- due jobs ----------------------------------------------

-- Claims due jobs and re-checks every condition in the same transaction.
-- Returns only the jobs that may be sent now; everything else is closed with
-- a recorded reason. Never touches Meta.
CREATE OR REPLACE FUNCTION public.followup_claim_due(
  p_limit INTEGER DEFAULT 20,
  p_now TIMESTAMPTZ DEFAULT clock_timestamp()
) RETURNS SETOF JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
  s followup_settings%ROWTYPE;
  d deals%ROWTYPE;
  cv conversations%ROWTYPE;
  v_phone TEXT;
  v_deadline TIMESTAMPTZ;
  v_period DATE;
  v_local TIME;
  v_sent INTEGER;
  v_cost TEXT;
  v_recon TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_cond JSONB;
  v_ok BOOLEAN;
BEGIN
  FOR j IN
    SELECT * FROM followup_jobs
     WHERE status = 'scheduled' AND run_at <= p_now
     ORDER BY run_at LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    SELECT * INTO s FROM followup_settings WHERE account_id = j.account_id;
    SELECT * INTO d FROM deals WHERE id = j.deal_id;
    SELECT * INTO cv FROM conversations WHERE id = j.conversation_id;
    SELECT phone_number_id INTO v_phone FROM whatsapp_config WHERE account_id = j.account_id;

    IF s.account_id IS NULL OR NOT s.enabled THEN
      PERFORM followup__finish(j.id, 'cancelled', 'followups_disabled'); CONTINUE;
    END IF;
    IF NOT COALESCE((SELECT is_active FROM followup_rules WHERE id = j.rule_id), FALSE) THEN
      PERFORM followup__finish(j.id, 'cancelled', 'rule_inactive'); CONTINUE;
    END IF;
    IF d.id IS NULL OR d.order_stage <> j.arm_stage THEN
      PERFORM followup__finish(j.id, 'cancelled', 'stage_changed'); CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM contact_followup_optouts
                WHERE account_id = j.account_id AND contact_id = j.contact_id AND cleared_at IS NULL) THEN
      PERFORM followup__finish(j.id, 'cancelled', 'opted_out'); CONTINUE;
    END IF;
    IF cv.id IS NULL OR v_phone IS NULL THEN
      PERFORM followup__finish(j.id, 'cancelled', 'no_conversation'); CONTINUE;
    END IF;
    IF cv.bot_paused_until IS NOT NULL AND cv.bot_paused_until > p_now THEN
      PERFORM followup__finish(j.id, 'cancelled', 'human_takeover'); CONTINUE;
    END IF;
    IF cv.last_inbound_at IS NOT NULL AND cv.last_inbound_at > j.created_at THEN
      PERFORM followup__finish(j.id, 'cancelled', 'customer_replied'); CONTINUE;
    END IF;
    IF j.arm_stage = 'payment_info_sent' AND d.last_file_at IS NOT NULL THEN
      PERFORM followup__finish(j.id, 'cancelled', 'receipt_candidate'); CONTINUE;
    END IF;

    v_cond := COALESCE(j.rule_snapshot->'conditions', '{}'::jsonb);
    v_ok := TRUE;
    IF jsonb_typeof(v_cond->'tags_absent') = 'array' AND EXISTS (
         SELECT 1 FROM contact_tags ct, jsonb_array_elements_text(v_cond->'tags_absent') t(id)
          WHERE ct.contact_id = j.contact_id AND ct.tag_id::TEXT = t.id) THEN
      v_ok := FALSE;
    END IF;
    IF v_ok AND jsonb_typeof(v_cond->'tags_present') = 'array' AND EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(v_cond->'tags_present') t(id)
          WHERE NOT EXISTS (SELECT 1 FROM contact_tags ct
                             WHERE ct.contact_id = j.contact_id AND ct.tag_id::TEXT = t.id)) THEN
      v_ok := FALSE;
    END IF;
    IF NOT v_ok THEN
      PERFORM followup__finish(j.id, 'cancelled', 'condition_failed'); CONTINUE;
    END IF;

    -- The strict window: never past last inbound + cutoff.
    v_deadline := cv.last_inbound_at + make_interval(mins => s.window_cutoff_minutes);
    IF cv.last_inbound_at IS NULL OR p_now >= v_deadline THEN
      PERFORM followup__finish(j.id, 'skipped', 'window_closed', TRUE); CONTINUE;
    END IF;

    SELECT count(*) INTO v_sent FROM followup_jobs
     WHERE deal_id = j.deal_id AND id <> j.id
       AND status IN ('sending', 'sent', 'delivered', 'read', 'failed', 'unknown_outcome');
    IF v_sent >= s.max_followups_per_order THEN
      PERFORM followup__finish(j.id, 'skipped', 'cap_reached'); CONTINUE;
    END IF;

    IF s.quiet_start IS NOT NULL THEN
      v_local := (p_now AT TIME ZONE s.timezone)::TIME;
      IF (s.quiet_start <= s.quiet_end AND v_local >= s.quiet_start AND v_local < s.quiet_end)
         OR (s.quiet_start > s.quiet_end AND (v_local >= s.quiet_start OR v_local < s.quiet_end)) THEN
        v_end := p_now + ((CASE WHEN v_local < s.quiet_end THEN s.quiet_end - v_local
                                ELSE (interval '24 hours' - (v_local - s.quiet_end)) END));
        IF v_end >= v_deadline THEN
          PERFORM followup__finish(j.id, 'skipped', 'quiet_hours', TRUE);
        ELSE
          UPDATE followup_jobs SET run_at = v_end, deadline_at = v_deadline WHERE id = j.id;
          PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, 'rescheduled', 'quiet_hours',
                                'system', 'system', NULL, jsonb_build_object('run_at', v_end));
        END IF;
        CONTINUE;
      END IF;
    END IF;

    -- Cost: free entry point (confirmed) needs no quota; otherwise one
    -- free-tier message is reserved atomically, or the job is blocked.
    v_period := followup__period(j.account_id, p_now);
    IF EXISTS (SELECT 1 FROM ctwa_windows WHERE account_id = j.account_id AND contact_id = j.contact_id
                AND status = 'confirmed' AND expires_at > p_now) THEN
      v_cost := 'free_entry_point';
    ELSE
      SELECT reconciled_at INTO v_recon FROM messaging_quota
       WHERE phone_number_id = v_phone AND period_start = v_period;
      IF s.quota_requires_reconciliation AND (v_recon IS NULL
         OR v_recon < p_now - make_interval(hours => s.quota_max_reconcile_age_hours)) THEN
        PERFORM followup__finish(j.id, 'blocked', 'quota_uncertain', TRUE); CONTINUE;
      END IF;
      IF NOT followup__reserve(j.account_id, v_phone, v_period, 1, s.quota_safety_margin) THEN
        PERFORM followup__finish(j.id, 'blocked', 'quota_exhausted', TRUE); CONTINUE;
      END IF;
      v_cost := 'free';
    END IF;

    UPDATE followup_jobs SET status = 'sending', claimed_at = p_now, cost_class = v_cost,
           deadline_at = v_deadline, quota_reserved = (v_cost = 'free'),
           quota_phone = CASE WHEN v_cost = 'free' THEN v_phone END,
           quota_period = CASE WHEN v_cost = 'free' THEN v_period END
     WHERE id = j.id;
    PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, 'claimed', v_cost);

    RETURN NEXT jsonb_build_object(
      'job_id', j.id, 'account_id', j.account_id, 'deal_id', j.deal_id, 'contact_id', j.contact_id,
      'conversation_id', j.conversation_id, 'phone_number_id', v_phone, 'cost_class', v_cost,
      'actions', j.rule_snapshot->'actions', 'deadline_at', v_deadline, 'attempt', j.attempt);
  END LOOP;
  RETURN;
END;
$$;

-- Called immediately before the request to Meta. After this, a crash or a
-- timeout leaves the outcome UNKNOWN and the job is never sent again.
CREATE OR REPLACE FUNCTION public.followup_begin_send(p_job UUID, p_now TIMESTAMPTZ DEFAULT clock_timestamp())
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
  cv conversations%ROWTYPE;
BEGIN
  SELECT * INTO j FROM followup_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'sending' OR j.send_attempted_at IS NOT NULL THEN
    RETURN FALSE;
  END IF;
  SELECT * INTO cv FROM conversations WHERE id = j.conversation_id FOR SHARE;
  IF cv.bot_paused_until IS NOT NULL AND cv.bot_paused_until > p_now THEN
    PERFORM followup__finish(j.id, 'cancelled', 'human_takeover'); RETURN FALSE;
  ELSIF cv.last_inbound_at > j.created_at THEN
    PERFORM followup__finish(j.id, 'cancelled', 'customer_replied'); RETURN FALSE;
  ELSIF j.deadline_at IS NULL OR p_now >= j.deadline_at THEN
    PERFORM followup__finish(j.id, 'skipped', 'window_closed', TRUE); RETURN FALSE;
  END IF;
  UPDATE followup_jobs SET send_attempted_at = p_now WHERE id = j.id;
  PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, 'send_attempt', NULL);
  RETURN TRUE;
END;
$$;

-- outcome: accepted (Meta returned a message id) | blocked (our guard refused)
--        | rejected (Meta refused with a definite error) | unknown (timeout, crash, no answer)
CREATE OR REPLACE FUNCTION public.followup_record_result(
  p_job UUID, p_outcome TEXT, p_wamid TEXT DEFAULT NULL, p_reason TEXT DEFAULT NULL,
  p_error_code INTEGER DEFAULT NULL
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
  v_task BOOLEAN;
BEGIN
  SELECT * INTO j FROM followup_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'sending' THEN RETURN 'ignored'; END IF;

  IF p_outcome = 'accepted' AND p_wamid IS NOT NULL THEN
    UPDATE followup_jobs SET status = 'sent', message_id = p_wamid, sent_at = clock_timestamp(),
           delivery_status = 'sent' WHERE id = j.id;
    PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, 'sent', NULL, 'system', 'system', NULL,
                          jsonb_build_object('wamid', p_wamid));
    RETURN 'sent';
  ELSIF p_outcome = 'blocked' THEN
    -- Kill switch, shadow mode, allowlist: a system decision, not a task.
    v_task := COALESCE(p_reason, '') IN ('window_closed', 'bot_paused', 'loop_breaker');
    PERFORM followup__finish(j.id, 'blocked', COALESCE(p_reason, 'blocked'), v_task);
    RETURN 'blocked';
  ELSIF p_outcome = 'rejected' THEN
    UPDATE followup_jobs SET error_code = p_error_code, failed_at = clock_timestamp() WHERE id = j.id;
    PERFORM followup__finish(j.id, 'failed', COALESCE(p_reason, 'rejected_by_meta'), TRUE);
    IF p_error_code IN (131050, 130403) THEN
      PERFORM followup_opt_out_set(j.account_id, j.contact_id, 'meta_error_' || p_error_code);
    END IF;
    RETURN 'failed';
  END IF;

  -- Unknown: keep the quota reserved (it may have been sent), never retry.
  IF j.send_attempted_at IS NULL THEN
    PERFORM followup__finish(j.id, 'cancelled', COALESCE(p_reason, 'not_attempted'));
    RETURN 'cancelled';
  END IF;
  UPDATE followup_jobs SET status = 'unknown_outcome', reason = COALESCE(p_reason, 'acceptance_unknown') WHERE id = j.id;
  PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, 'unknown_outcome',
                        COALESCE(p_reason, 'acceptance_unknown'));
  PERFORM followup__task(j.id, 'verify_delivery');
  RETURN 'unknown_outcome';
END;
$$;

-- Housekeeping, run by the scheduler with the due-job pass.
--  * claimed but never attempted: back to scheduled (safe: nothing was sent)
--  * attempted but never answered: unknown outcome, never resent
--  * sent, no delivery news for a long time: release the reservation
CREATE OR REPLACE FUNCTION public.followup_settle(
  p_claim_after INTERVAL DEFAULT interval '10 minutes',
  p_unconfirmed_after INTERVAL DEFAULT interval '6 hours',
  p_now TIMESTAMPTZ DEFAULT clock_timestamp()
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
  v_requeued INTEGER := 0;
  v_unknown INTEGER := 0;
  v_released INTEGER := 0;
BEGIN
  FOR v_id IN SELECT id FROM followup_jobs
               WHERE status = 'sending' AND send_attempted_at IS NULL AND claimed_at < p_now - p_claim_after
               FOR UPDATE SKIP LOCKED LOOP
    PERFORM followup__release(v_id);
    UPDATE followup_jobs SET status = 'scheduled', claimed_at = NULL, cost_class = NULL WHERE id = v_id;
    PERFORM followup__log((SELECT account_id FROM followup_jobs WHERE id = v_id), v_id, NULL, NULL, 'requeued', 'claim_expired');
    v_requeued := v_requeued + 1;
  END LOOP;

  FOR v_id IN SELECT id FROM followup_jobs
               WHERE status = 'sending' AND send_attempted_at IS NOT NULL AND send_attempted_at < p_now - p_claim_after
               FOR UPDATE SKIP LOCKED LOOP
    PERFORM followup_record_result(v_id, 'unknown', NULL, 'no_answer_from_meta');
    v_unknown := v_unknown + 1;
  END LOOP;

  FOR v_id IN SELECT id FROM followup_jobs
               WHERE status = 'sent' AND quota_reserved AND sent_at < p_now - p_unconfirmed_after
               FOR UPDATE SKIP LOCKED LOOP
    PERFORM followup__release(v_id);
    UPDATE followup_jobs SET delivery_status = 'unconfirmed' WHERE id = v_id;
    v_released := v_released + 1;
  END LOOP;
  RETURN jsonb_build_object('requeued', v_requeued, 'unknown', v_unknown, 'released', v_released);
END;
$$;

-- ---- reconciliation with Meta's own usage figures ----------

CREATE OR REPLACE FUNCTION public.quota_apply_reconciliation(
  p_account UUID, p_phone TEXT, p_period DATE, p_rows JSONB, p_fetched_at TIMESTAMPTZ DEFAULT now()
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r JSONB;
  v_free BIGINT := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM whatsapp_config WHERE account_id = p_account AND phone_number_id = p_phone) THEN
    RAISE EXCEPTION 'phone number outside the account' USING ERRCODE = '42501';
  END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb)) LOOP
    INSERT INTO messaging_usage_snapshots (phone_number_id, period_start, pricing_type, pricing_category,
                                           account_id, volume, cost, fetched_at)
    VALUES (p_phone, p_period, upper(r->>'pricing_type'), upper(r->>'pricing_category'), p_account,
            (r->>'volume')::BIGINT, NULLIF(r->>'cost', '')::NUMERIC, p_fetched_at)
    ON CONFLICT (phone_number_id, period_start, pricing_type, pricing_category)
    DO UPDATE SET volume = EXCLUDED.volume, cost = EXCLUDED.cost, fetched_at = EXCLUDED.fetched_at;
    -- Upper bound for the free tier: all free customer-service volume.
    IF upper(r->>'pricing_type') = 'FREE_CUSTOMER_SERVICE' AND upper(r->>'pricing_category') = 'SERVICE' THEN
      v_free := v_free + (r->>'volume')::BIGINT;
    END IF;
  END LOOP;
  INSERT INTO messaging_quota (phone_number_id, period_start, account_id, meta_reported_free, reconciled_at)
  VALUES (p_phone, p_period, p_account, v_free, p_fetched_at)
  ON CONFLICT (phone_number_id, period_start) DO UPDATE
    SET meta_reported_free = GREATEST(COALESCE(messaging_quota.meta_reported_free, 0), EXCLUDED.meta_reported_free),
        reconciled_at = EXCLUDED.reconciled_at, updated_at = now();
  RETURN v_free;
END;
$$;

-- ---- shared actions for humans and (later) AI agents -------

INSERT INTO public.agent_action_registry (action_key, description, allowed_roles, mutates, implemented_by) VALUES
  ('followup.cancel', 'Cancel scheduled follow-ups for an order or contact',
     ARRAY['human_agent', 'sales_ai', 'admin_ai', 'system'], TRUE, 'followup_action_cancel'),
  ('followup.schedule', 'Arm the active follow-up rules for an order',
     ARRAY['human_agent', 'sales_ai', 'system'], TRUE, 'followup_action_schedule'),
  ('followup.task.create', 'Create a manual follow-up task',
     ARRAY['human_agent', 'sales_ai', 'admin_ai', 'system'], TRUE, 'followup_action_task'),
  ('followup.optout.set', 'Stop automatic follow-ups for a contact',
     ARRAY['human_agent', 'sales_ai', 'admin_ai', 'system'], TRUE, 'followup_opt_out_set'),
  ('followup.optout.clear', 'Allow follow-ups again for a contact',
     ARRAY['human_agent'], TRUE, 'followup_opt_out_clear'),
  ('followup.rule.draft', 'Create an INACTIVE follow-up rule for human review',
     ARRAY['human_agent', 'admin_ai'], TRUE, 'followup_action_rule_draft'),
  ('followup.rule.activate', 'Activate a follow-up rule',
     ARRAY['human_agent'], TRUE, NULL),
  ('followup.settings.update', 'Change follow-up limits, windows or quota settings',
     ARRAY['human_agent'], TRUE, NULL),
  ('followup.report', 'Read follow-up history and delivery results',
     ARRAY['human_agent', 'sales_ai', 'admin_ai', 'system'], FALSE, NULL),
  ('order.stage.advance', 'Move an order forward, never past proof_received',
     ARRAY['human_agent', 'sales_ai', 'system'], TRUE, 'order_write'),
  ('order.payment.confirm', 'Confirm payment, preparation, delivery or cancellation',
     ARRAY['human_agent'], TRUE, 'order_set_stage')
ON CONFLICT (action_key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.agent_role_can(p_role TEXT, p_action TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM agent_action_registry
                  WHERE action_key = p_action AND implemented_by IS NOT NULL
                    AND p_role = ANY (allowed_roles))
$$;

-- Server-side only: the caller states the role; permission is checked here.
CREATE OR REPLACE FUNCTION public.followup_action_cancel(
  p_role TEXT, p_deal UUID, p_reason TEXT DEFAULT 'cancelled_by_agent'
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  d deals%ROWTYPE;
BEGIN
  IF NOT agent_role_can(p_role, 'followup.cancel') THEN
    RAISE EXCEPTION 'role % may not cancel follow-ups', p_role USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM deals WHERE id = p_deal AND product_id IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002'; END IF;
  RETURN followup_cancel_jobs(d.account_id, d.id, NULL, p_reason, NULL,
                              CASE WHEN p_role LIKE '%ai' THEN 'ai' ELSE 'system' END, p_role);
END;
$$;

CREATE OR REPLACE FUNCTION public.followup_action_schedule(p_role TEXT, p_deal UUID, p_rule UUID DEFAULT NULL)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT agent_role_can(p_role, 'followup.schedule') THEN
    RAISE EXCEPTION 'role % may not schedule follow-ups', p_role USING ERRCODE = '42501';
  END IF;
  -- Only ACTIVE rules, through the same planner and limits as automatic arming.
  RETURN followup_plan(p_deal, 'action:' || gen_random_uuid()::TEXT, clock_timestamp(), p_rule, FALSE,
                       CASE WHEN p_role LIKE '%ai' THEN 'ai' ELSE 'system' END, p_role);
END;
$$;

CREATE OR REPLACE FUNCTION public.followup_action_task(
  p_role TEXT, p_contact UUID, p_reason TEXT, p_deal UUID DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_id UUID;
BEGIN
  IF NOT agent_role_can(p_role, 'followup.task.create') THEN
    RAISE EXCEPTION 'role % may not create tasks', p_role USING ERRCODE = '42501';
  END IF;
  SELECT account_id INTO v_account FROM contacts WHERE id = p_contact;
  IF v_account IS NULL THEN RAISE EXCEPTION 'contact not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO followup_tasks (account_id, deal_id, contact_id, reason, created_by_role)
  VALUES (v_account, p_deal, p_contact, left(p_reason, 500), p_role) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.followup_action_rule_draft(
  p_role TEXT, p_account UUID, p_name TEXT, p_stage TEXT, p_delay_seconds INTEGER, p_actions JSONB,
  p_product UUID DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF NOT agent_role_can(p_role, 'followup.rule.draft') THEN
    RAISE EXCEPTION 'role % may not draft rules', p_role USING ERRCODE = '42501';
  END IF;
  -- Always inactive: a person reviews and activates.
  INSERT INTO followup_rules (account_id, product_id, name, trigger_stage, delay_seconds, actions, is_active)
  VALUES (p_account, p_product, p_name, p_stage, p_delay_seconds, p_actions, FALSE)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---- staff actions -----------------------------------------

CREATE OR REPLACE FUNCTION public.followup_task_complete(p_task UUID, p_status TEXT, p_note TEXT DEFAULT NULL)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  t followup_tasks%ROWTYPE;
BEGIN
  IF p_status NOT IN ('done', 'dismissed') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO t FROM followup_tasks WHERE id = p_task;
  IF NOT FOUND OR NOT is_account_member(t.account_id, 'agent') THEN
    RAISE EXCEPTION 'task not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE followup_tasks SET status = p_status, note = left(p_note, 1000),
         completed_by = auth.uid(), completed_at = now()
   WHERE id = p_task AND status = 'open';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.followup_cancel_job(p_job UUID, p_reason TEXT DEFAULT 'cancelled_by_staff')
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM followup_jobs WHERE id = p_job;
  IF NOT FOUND OR NOT is_account_member(j.account_id, 'agent') THEN
    RAISE EXCEPTION 'follow-up not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (j.status = 'scheduled' OR (j.status = 'sending' AND j.send_attempted_at IS NULL)) THEN
    RETURN FALSE;
  END IF;
  PERFORM followup__finish(j.id, 'cancelled', left(p_reason, 100), FALSE, 'user', 'human_agent', auth.uid());
  RETURN TRUE;
END;
$$;

-- A person checked WhatsApp for a message whose acceptance was unknown.
CREATE OR REPLACE FUNCTION public.followup_resolve_unknown(p_job UUID, p_was_sent BOOLEAN, p_note TEXT DEFAULT NULL)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j followup_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM followup_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR NOT is_account_member(j.account_id, 'agent') THEN
    RAISE EXCEPTION 'follow-up not found' USING ERRCODE = 'P0002';
  END IF;
  IF j.status <> 'unknown_outcome' THEN RETURN FALSE; END IF;
  IF p_was_sent THEN
    UPDATE followup_jobs SET status = 'sent', sent_at = COALESCE(sent_at, send_attempted_at),
           delivery_status = 'unverified', reason = 'confirmed_sent_by_staff' WHERE id = j.id;
    PERFORM followup__log(j.account_id, j.id, j.deal_id, j.contact_id, 'resolved_sent', left(p_note, 200),
                          'user', 'human_agent', auth.uid());
  ELSE
    PERFORM followup__finish(j.id, 'cancelled', 'confirmed_not_sent_by_staff', FALSE, 'user', 'human_agent', auth.uid());
  END IF;
  UPDATE followup_tasks SET status = 'done', completed_by = auth.uid(), completed_at = now(), note = left(p_note, 1000)
   WHERE job_id = j.id AND status = 'open';
  RETURN TRUE;
END;
$$;

-- Defaults for an account: settings (OFF) and inactive example rules.
CREATE OR REPLACE FUNCTION public.followup_ensure_defaults(p_account UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO followup_settings (account_id) VALUES (p_account) ON CONFLICT DO NOTHING;
  IF EXISTS (SELECT 1 FROM followup_rules WHERE account_id = p_account) THEN RETURN; END IF;
  INSERT INTO followup_rules (account_id, name, trigger_stage, delay_seconds, actions, is_example) VALUES
    (p_account, 'EXAMPLE — reminder after the preview', 'preview_sent', 7200,
     '[{"type":"send_message","text":"[EXAMPLE — edit before activating] Bonjour, avez-vous des questions sur {{product.name}} ?"}]'::jsonb, TRUE),
    (p_account, 'EXAMPLE — reminder after the price', 'purchase_intent', 3600,
     '[{"type":"send_message","text":"[EXAMPLE — edit before activating] Souhaitez-vous passer à la commande de {{product.name}} ?"}]'::jsonb, TRUE),
    (p_account, 'EXAMPLE — reminder after the payment details', 'payment_info_sent', 10800,
     '[{"type":"send_message","text":"[EXAMPLE — edit before activating] Avez-vous pu effectuer le paiement de {{product.name}} ?"}]'::jsonb, TRUE);
END;
$$;

-- Delivery results for every outbound message, flows included.
CREATE OR REPLACE VIEW public.message_delivery_outcomes
WITH (security_invoker = true) AS
SELECT c.account_id, m.conversation_id, m.id AS message_row_id, m.message_id AS wamid,
       m.sender_type, m.content_type, m.status, m.created_at, m.delivered_at, m.read_at,
       m.failed_at, m.error_code, m.pricing_type, m.pricing_category, m.pricing_subtype,
       j.id AS followup_job_id
  FROM public.messages m
  JOIN public.conversations c ON c.id = m.conversation_id
  LEFT JOIN public.followup_jobs j ON j.account_id = c.account_id AND j.message_id = m.message_id
 WHERE m.sender_type <> 'customer';
GRANT SELECT ON public.message_delivery_outcomes TO authenticated;

-- ---- grants ------------------------------------------------

REVOKE ALL ON FUNCTION
  public.followup__log(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, UUID, JSONB),
  public.followup__period(UUID, TIMESTAMPTZ),
  public.followup__reserve(UUID, TEXT, DATE, INTEGER, INTEGER),
  public.followup__release(UUID), public.followup__task(UUID, TEXT, TEXT),
  public.followup__finish(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT, UUID),
  public.followup_cancel_jobs(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, UUID),
  public.followup_opt_out_set(UUID, UUID, TEXT, TEXT, UUID),
  public.followup_plan(UUID, TEXT, TIMESTAMPTZ, UUID, BOOLEAN, TEXT, TEXT, UUID),
  public.followup_on_order_event(), public.followup_on_inbound(), public.followup_on_takeover(),
  public.ctwa_note_referral(), public.messages_track_delivery(),
  public.followup_claim_due(INTEGER, TIMESTAMPTZ), public.followup_begin_send(UUID, TIMESTAMPTZ),
  public.followup_record_result(UUID, TEXT, TEXT, TEXT, INTEGER),
  public.followup_settle(INTERVAL, INTERVAL, TIMESTAMPTZ),
  public.quota_apply_reconciliation(UUID, TEXT, DATE, JSONB, TIMESTAMPTZ),
  public.agent_role_can(TEXT, TEXT),
  public.followup_action_cancel(TEXT, UUID, TEXT), public.followup_action_schedule(TEXT, UUID, UUID),
  public.followup_action_task(TEXT, UUID, TEXT, UUID),
  public.followup_action_rule_draft(TEXT, UUID, TEXT, TEXT, INTEGER, JSONB, UUID),
  public.followup_task_complete(UUID, TEXT, TEXT), public.followup_cancel_job(UUID, TEXT),
  public.followup_resolve_unknown(UUID, BOOLEAN, TEXT), public.followup_opt_out_clear(UUID),
  public.followup_ensure_defaults(UUID)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.followup_opt_out_set(UUID, UUID, TEXT, TEXT, UUID),
  public.followup_plan(UUID, TEXT, TIMESTAMPTZ, UUID, BOOLEAN, TEXT, TEXT, UUID),
  public.followup_cancel_jobs(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, UUID),
  public.followup_claim_due(INTEGER, TIMESTAMPTZ), public.followup_begin_send(UUID, TIMESTAMPTZ),
  public.followup_record_result(UUID, TEXT, TEXT, TEXT, INTEGER),
  public.followup_settle(INTERVAL, INTERVAL, TIMESTAMPTZ),
  public.quota_apply_reconciliation(UUID, TEXT, DATE, JSONB, TIMESTAMPTZ),
  public.agent_role_can(TEXT, TEXT),
  public.followup_action_cancel(TEXT, UUID, TEXT), public.followup_action_schedule(TEXT, UUID, UUID),
  public.followup_action_task(TEXT, UUID, TEXT, UUID),
  public.followup_action_rule_draft(TEXT, UUID, TEXT, TEXT, INTEGER, JSONB, UUID),
  public.followup_ensure_defaults(UUID)
TO service_role;

-- Staff, through the app: membership is checked inside each function.
GRANT EXECUTE ON FUNCTION
  public.followup_task_complete(UUID, TEXT, TEXT), public.followup_cancel_job(UUID, TEXT),
  public.followup_resolve_unknown(UUID, BOOLEAN, TEXT), public.followup_opt_out_clear(UUID)
TO authenticated, service_role;

-- Existing accounts get the (inactive) defaults.
SELECT public.followup_ensure_defaults(id) FROM public.accounts;
