-- ============================================================
-- 072: atomic outbound reservation (concurrency-safe loop breaker)
-- ============================================================
-- Migration 071's loop breaker counted recent automated sends, sent, then
-- wrote a 'sent' audit row. Concurrent sends to one recipient all read the
-- same count and all went out, and a failed audit insert under-counted.
--
-- outbound_reserve_send() takes a per-(account, recipient) transaction
-- lock, counts automated sends ('pending' + 'sent') in the window and
-- inserts the reservation in the same transaction. The app then marks the
-- row 'sent' (Meta accepted) or 'failed' (Meta refused / network error).
-- A reservation left 'pending' by a crash still counts until it ages out
-- of the window, which errs on the safe side.

ALTER TABLE outbound_audit DROP CONSTRAINT IF EXISTS outbound_audit_decision_check;
ALTER TABLE outbound_audit
  ADD CONSTRAINT outbound_audit_decision_check
  CHECK (decision IN ('pending', 'sent', 'failed', 'blocked'));

DROP INDEX IF EXISTS idx_outbound_audit_recent_recipient;
CREATE INDEX IF NOT EXISTS idx_outbound_audit_recent_recipient
  ON outbound_audit (account_id, recipient, created_at DESC)
  WHERE decision IN ('pending', 'sent');

CREATE OR REPLACE FUNCTION public.outbound_reserve_send(
  p_account_id UUID,
  p_phone_number_id TEXT,
  p_recipient TEXT,
  p_conversation_id UUID,
  p_origin TEXT,
  p_message_type TEXT,
  p_preview TEXT,
  p_loop_window_seconds INTEGER,
  p_loop_max INTEGER -- NULL = no loop check (non-automated origins)
) RETURNS TABLE (audit_id BIGINT, allowed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INTEGER;
  v_id BIGINT;
BEGIN
  IF p_loop_max IS NOT NULL AND p_recipient IS NOT NULL THEN
    -- Serialise concurrent reservations for the same recipient.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::TEXT || '|' || p_recipient, 0));

    SELECT count(*) INTO v_count
    FROM outbound_audit
    WHERE account_id = p_account_id
      AND recipient = p_recipient
      AND decision IN ('pending', 'sent')
      AND origin IN ('automation', 'flow', 'ai')
      AND created_at >= now() - make_interval(secs => p_loop_window_seconds);

    IF v_count >= p_loop_max THEN
      INSERT INTO outbound_audit (account_id, phone_number_id, recipient, conversation_id,
                                  origin, message_type, decision, reason, preview)
      VALUES (p_account_id, p_phone_number_id, p_recipient, p_conversation_id,
              p_origin, p_message_type, 'blocked', 'loop_breaker', p_preview)
      RETURNING id INTO v_id;
      RETURN QUERY SELECT v_id, FALSE;
      RETURN;
    END IF;
  END IF;

  INSERT INTO outbound_audit (account_id, phone_number_id, recipient, conversation_id,
                              origin, message_type, decision, reason, preview)
  VALUES (p_account_id, p_phone_number_id, p_recipient, p_conversation_id,
          p_origin, p_message_type, 'pending', NULL, p_preview)
  RETURNING id INTO v_id;
  RETURN QUERY SELECT v_id, TRUE;
END;
$$;

ALTER FUNCTION public.outbound_reserve_send(UUID, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.outbound_reserve_send(UUID, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.outbound_reserve_send(UUID, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;
