-- ============================================================
-- 077: a customer's file is a candidate receipt, never proof
--
-- 076 moved an order to "proof_received" on any image or document sent
-- after payment details. A random photo would have counted. Now the file
-- is only recorded (event + flag on the order); a person looks at it and
-- moves the order. Nothing here can reach "paid".
-- ============================================================

ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS last_file_at TIMESTAMPTZ;

ALTER TABLE public.order_events DROP CONSTRAINT IF EXISTS order_events_event_type_check;
ALTER TABLE public.order_events ADD CONSTRAINT order_events_event_type_check CHECK (event_type IN
  ('created', 'stage_changed', 'payment_method', 'receipt_unassigned', 'receipt_candidate'));

CREATE OR REPLACE FUNCTION public.order_note_receipt()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_contact UUID;
  v_deal RECORD;
BEGIN
  SELECT account_id, contact_id INTO v_account, v_contact
    FROM conversations WHERE id = NEW.conversation_id;
  FOR v_deal IN
    SELECT id, product_id, order_stage FROM deals
     WHERE account_id = v_account AND contact_id = v_contact AND product_id IS NOT NULL
       AND order_stage = 'payment_info_sent'
  LOOP
    UPDATE deals SET last_file_at = NEW.created_at WHERE id = v_deal.id;
    INSERT INTO order_events (account_id, deal_id, contact_id, product_id, event_type, from_stage, to_stage, actor_type, source, idempotency_key)
    VALUES (v_account, v_deal.id, v_contact, v_deal.product_id, 'receipt_candidate',
            v_deal.order_stage, v_deal.order_stage, 'system',
            jsonb_build_object('message_id', NEW.id, 'content_type', NEW.content_type),
            'receipt:' || NEW.id::TEXT)
    ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Order tracking must never lose a customer's message.
  RAISE WARNING 'order_note_receipt: %', SQLERRM;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.order_note_receipt() FROM PUBLIC, anon, authenticated;
