-- ============================================================
-- 071: WhatsApp Coexistence safety
--
-- Prepares the CRM to share a WhatsApp Business app number
-- ("Coexistence") with humans replying from the phone.
--
--   whatsapp_config.outbound_mode    'live' | 'shadow'. Shadow = the CRM
--                                    processes everything but NEVER calls
--                                    Meta's /messages endpoint; would-be
--                                    sends are written to outbound_audit.
--   whatsapp_config.is_coexistence   number is also on the WhatsApp
--                                    Business app (Meta is_on_biz_app).
--                                    Blocks /register and auto-subscribe.
--   whatsapp_config.bot_pause_minutes how long bots stay silent after a
--                                    human reply (0 = no pause).
--   conversations.bot_paused_until   human takeover: flows, automations
--                                    and AI do not send until this time.
--   conversations.last_human_reply_* who replied last (crm / business_app).
--   messages.source                  'cloud_api' (sent/received through the
--                                    API) or 'business_app' (mirrored from
--                                    the phone via smb_message_echoes).
--   outbound_audit                   one row per outbound decision
--                                    (sent / blocked + reason).
--
-- Additive only. Defaults keep existing behaviour: outbound_mode='live',
-- is_coexistence=false, no conversation paused.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS outbound_mode TEXT NOT NULL DEFAULT 'live',
  ADD COLUMN IF NOT EXISTS is_coexistence BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS bot_pause_minutes INTEGER NOT NULL DEFAULT 720;

DO $$ BEGIN
  ALTER TABLE whatsapp_config
    ADD CONSTRAINT whatsapp_config_outbound_mode_check
    CHECK (outbound_mode IN ('live', 'shadow'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE whatsapp_config
    ADD CONSTRAINT whatsapp_config_bot_pause_minutes_check
    CHECK (bot_pause_minutes BETWEEN 0 AND 43200);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS bot_paused_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_human_reply_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_human_reply_source TEXT;

DO $$ BEGIN
  ALTER TABLE conversations
    ADD CONSTRAINT conversations_last_human_reply_source_check
    CHECK (last_human_reply_source IS NULL OR last_human_reply_source IN ('crm', 'business_app'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cloud_api';

DO $$ BEGIN
  ALTER TABLE messages
    ADD CONSTRAINT messages_source_check
    CHECK (source IN ('cloud_api', 'business_app'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS outbound_audit (
  id BIGSERIAL PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone_number_id TEXT NOT NULL,
  recipient TEXT,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  origin TEXT NOT NULL,
  message_type TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('sent', 'blocked')),
  reason TEXT,
  preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_outbound_audit_account_created
  ON outbound_audit (account_id, created_at DESC);

-- Loop breaker: recent bot sends to one recipient.
CREATE INDEX IF NOT EXISTS idx_outbound_audit_recent_recipient
  ON outbound_audit (account_id, recipient, created_at DESC)
  WHERE decision = 'sent';

ALTER TABLE outbound_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS outbound_audit_select_members ON outbound_audit;
CREATE POLICY outbound_audit_select_members ON outbound_audit
  FOR SELECT TO authenticated
  USING (is_account_member(account_id));

-- Writes happen only through the service role (server code).
REVOKE ALL ON outbound_audit FROM anon;
REVOKE INSERT, UPDATE, DELETE ON outbound_audit FROM authenticated;
GRANT SELECT ON outbound_audit TO authenticated;
GRANT ALL ON outbound_audit TO service_role;
GRANT USAGE, SELECT ON SEQUENCE outbound_audit_id_seq TO service_role;

-- redeem_invitation must treat outbound_audit rows as account data (same
-- body as migration 047 plus one line), so an account with send history is
-- never deleted when its owner joins another account.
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

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
