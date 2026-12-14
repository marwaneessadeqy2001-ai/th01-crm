-- ============================================================
-- 074: fewer round trips on the bot reply path
--
-- A reply to a returning customer used to take about a dozen
-- sequential queries. These functions do each group of related
-- reads and writes in one transaction:
--
--   flow_context      a contact's runs, redelivery and stale-tap
--                     facts, and the flows/nodes needed to reply
--   inbound_ingest    store a returning customer's message and
--                     return the above plus pause / shadow state
--   flow_start_run    new run + 'started' event + counter
--   outbound_gate     fresh shadow / takeover / 24-hour-window
--                     check, loop breaker and send reservation
--
-- The kill switch and the recipient allowlist are environment
-- settings and stay in the application, checked before outbound_gate.
--
-- Additive only. The application falls back to the previous queries
-- when a function is missing or cannot handle a case.
-- All functions are service-role only.
-- ============================================================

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

  RETURN jsonb_build_object(
    'runs', v_runs,
    'duplicate', v_duplicate,
    'prompt_run_id', v_prompt_run,
    'flows', v_flows,
    'nodes', v_nodes
  );
END;
$$;

-- Handles only a known contact (exact BSUID or exact normalised phone)
-- with an existing conversation. Otherwise returns {"fast": false}
-- having written nothing, and the application takes its usual path.
CREATE OR REPLACE FUNCTION public.inbound_ingest(
  p_account_id UUID,
  p_wa_user_id TEXT,
  p_phone_normalized TEXT,
  p_message JSONB,
  p_context_message_id TEXT,
  p_preview TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact contacts%ROWTYPE;
  v_conversation conversations%ROWTYPE;
  v_in messages%ROWTYPE;
  v_reply_to UUID;
  v_message_id UUID;
  v_first BOOLEAN := FALSE;
  v_mode TEXT;
BEGIN
  IF p_wa_user_id IS NOT NULL THEN
    SELECT * INTO v_contact FROM contacts
     WHERE account_id = p_account_id AND wa_user_id = p_wa_user_id
     LIMIT 1;
  END IF;
  IF v_contact.id IS NULL AND COALESCE(p_phone_normalized, '') <> '' THEN
    SELECT * INTO v_contact FROM contacts
     WHERE account_id = p_account_id AND phone_normalized = p_phone_normalized
     LIMIT 1;
  END IF;
  IF v_contact.id IS NULL THEN
    RETURN jsonb_build_object('fast', FALSE);
  END IF;

  -- The row lock serialises concurrent deliveries for one conversation
  -- and pins the pause state read below.
  SELECT * INTO v_conversation FROM conversations
   WHERE account_id = p_account_id AND contact_id = v_contact.id
   ORDER BY created_at ASC
   LIMIT 1
   FOR UPDATE;
  IF v_conversation.id IS NULL THEN
    RETURN jsonb_build_object('fast', FALSE);
  END IF;

  IF p_context_message_id IS NOT NULL THEN
    SELECT id INTO v_reply_to FROM messages
     WHERE conversation_id = v_conversation.id AND message_id = p_context_message_id
     LIMIT 1;
  END IF;

  v_in := jsonb_populate_record(NULL::messages, p_message);

  -- The idempotency boundary: a redelivered message inserts nothing.
  INSERT INTO messages (
    conversation_id, sender_type, content_type, content_text, media_url, media_type,
    message_id, status, created_at, reply_to_message_id, interactive_reply_id,
    error_code, error_title, error_details
  ) VALUES (
    v_conversation.id, 'customer', v_in.content_type, v_in.content_text, v_in.media_url, v_in.media_type,
    v_in.message_id, 'delivered', v_in.created_at, v_reply_to, v_in.interactive_reply_id,
    v_in.error_code, v_in.error_title, v_in.error_details
  )
  ON CONFLICT (conversation_id, message_id) DO NOTHING
  RETURNING id INTO v_message_id;

  IF v_message_id IS NULL THEN
    RETURN jsonb_build_object('fast', TRUE, 'duplicate', TRUE);
  END IF;

  IF v_conversation.first_inbound_at IS NULL THEN
    UPDATE conversations SET first_inbound_at = v_in.created_at
     WHERE id = v_conversation.id AND first_inbound_at IS NULL;
    v_first := FOUND;
  END IF;

  UPDATE conversations
     SET unread_count      = COALESCE(unread_count, 0) + 1,
         last_message_text = p_preview,
         last_message_at   = now(),
         updated_at        = now(),
         status            = CASE WHEN status = 'closed' THEN 'open' ELSE status END
   WHERE id = v_conversation.id;

  SELECT outbound_mode INTO v_mode FROM whatsapp_config WHERE account_id = p_account_id LIMIT 1;

  RETURN jsonb_build_object(
    'fast', TRUE,
    'duplicate', FALSE,
    'contact', to_jsonb(v_contact),
    'conversation_id', v_conversation.id,
    'first_inbound', v_first,
    'bot_paused_until', v_conversation.bot_paused_until,
    'outbound_mode', v_mode,
    'context', flow_context(p_account_id, v_contact.id, p_message->>'message_id', p_context_message_id)
  );
END;
$$;

-- Returns the new run, or NULL when the contact already has an active one.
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

  BEGIN
    INSERT INTO flow_runs (flow_id, account_id, user_id, contact_id, conversation_id, status, current_node_key)
    VALUES (v_flow.id, v_flow.account_id, v_flow.user_id, p_contact_id, p_conversation_id, 'active', v_flow.entry_node_id)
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

-- Mirrors decideOutbound() (kill switch and allowlist excepted) and
-- reserves the send in the same transaction. Returns NULL when it cannot
-- decide (unknown number or conversation): the caller then uses its
-- previous queries.
CREATE OR REPLACE FUNCTION public.outbound_gate(
  p_phone_number_id TEXT,
  p_conversation_id UUID,
  p_recipient TEXT,
  p_origin TEXT,
  p_message_type TEXT,
  p_preview TEXT,
  p_test_recipient BOOLEAN,
  p_automated BOOLEAN,
  p_window_exempt BOOLEAN,
  p_window_seconds INTEGER,
  p_loop_window_seconds INTEGER,
  p_loop_max INTEGER
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_configs INTEGER;
  v_account UUID;
  v_mode TEXT;
  v_paused_until TIMESTAMPTZ;
  v_last_inbound TIMESTAMPTZ;
  v_reason TEXT;
  v_audit BIGINT;
  v_allowed BOOLEAN;
BEGIN
  SELECT count(*), (array_agg(account_id))[1], (array_agg(outbound_mode))[1]
    INTO v_configs, v_account, v_mode
    FROM whatsapp_config WHERE phone_number_id = p_phone_number_id;
  IF v_configs <> 1 THEN
    RETURN NULL;
  END IF;

  -- One send at a time per recipient, taken before the row lock.
  IF p_automated AND p_recipient IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(v_account::TEXT || '|' || p_recipient, 0));
  END IF;

  -- FOR SHARE waits for a takeover that is being written right now.
  SELECT bot_paused_until, last_inbound_at INTO v_paused_until, v_last_inbound
    FROM conversations WHERE id = p_conversation_id AND account_id = v_account
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_mode = 'shadow' AND NOT p_test_recipient THEN
    v_reason := 'shadow_mode';
  ELSIF p_automated AND v_paused_until IS NOT NULL AND v_paused_until > clock_timestamp() THEN
    v_reason := 'bot_paused';
  ELSIF NOT p_window_exempt AND (v_last_inbound IS NULL
        OR clock_timestamp() - v_last_inbound >= make_interval(secs => p_window_seconds)) THEN
    v_reason := 'window_closed';
  END IF;

  IF v_reason IS NOT NULL THEN
    INSERT INTO outbound_audit (account_id, phone_number_id, recipient, conversation_id,
                                origin, message_type, decision, reason, preview)
    VALUES (v_account, p_phone_number_id, p_recipient, p_conversation_id,
            p_origin, p_message_type, 'blocked', v_reason, p_preview);
    RETURN jsonb_build_object('allowed', FALSE, 'reason', v_reason);
  END IF;

  SELECT r.audit_id, r.allowed INTO v_audit, v_allowed
    FROM outbound_reserve_send(v_account, p_phone_number_id, p_recipient, p_conversation_id,
                               p_origin, p_message_type, p_preview,
                               p_loop_window_seconds,
                               CASE WHEN p_automated THEN p_loop_max ELSE NULL END) r;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'reason', CASE WHEN v_allowed THEN NULL ELSE 'loop_breaker' END,
    'audit_id', v_audit
  );
END;
$$;

REVOKE ALL ON FUNCTION public.flow_context(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.inbound_ingest(UUID, TEXT, TEXT, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flow_start_run(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.outbound_gate(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.flow_context(UUID, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.inbound_ingest(UUID, TEXT, TEXT, JSONB, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.flow_start_run(UUID, UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.outbound_gate(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, INTEGER, INTEGER, INTEGER) TO service_role;
