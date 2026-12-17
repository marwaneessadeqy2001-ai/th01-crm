-- ============================================================
-- 079: free-tier quota accounting for late Meta pricing (T-003)
--
-- Needs 078. Additive: 078's functions and triggers are not redefined.
--
-- Problem: 078 counts a free-tier delivery only during a status change. Pricing
-- that arrives after the message is already delivered/read was never counted,
-- and 078 books a count in the month of the update, not of the delivery.
--
-- From here on this migration is the ONLY writer of the delivery count:
--   messages_count_late_free  (BEFORE, sorts before messages_track_delivery)
--       counts once, in the month of delivery, or records why it could not.
--   messages_track_delivery   (078, unchanged)
--       sees quota_counted_at set, so its own counting block never runs. Its
--       other side effects (timestamps, CTWA, opt-out, follow-up job) do.
--   messages_unmask_quota     (BEFORE, sorts after messages_track_delivery)
--       turns the "not counted" mask back into NULL before the row is stored.
-- Postgres fires same-event triggers in NAME order: do not rename any of them.
--
-- Accounting never fails the message update. Failures are stored in
-- messages.quota_error and raised as warnings:
--   SELECT id, quota_error FROM messages
--    WHERE quota_error IS NOT NULL AND pricing_subtype = 'free_tier';
-- Retry after fixing the cause (the webhook does not rewrite stored pricing):
--   UPDATE messages SET pricing_subtype = pricing_subtype WHERE id = '...';
--
-- To undo: drop both triggers (078 behaviour returns); the column may stay.
-- ============================================================

ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS quota_error TEXT;

CREATE OR REPLACE FUNCTION public.count_late_free_delivery()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
-- A held counter row must not stall (or time out) the status update.
SET lock_timeout = '2s'
AS $$
DECLARE
  -- "Do not count in this statement": non-NULL so 078 skips, undone by
  -- messages_unmask_quota. Never stored.
  c_mask CONSTANT TIMESTAMPTZ := '-infinity';
  v_delivered BOOLEAN := OLD.status IN ('delivered', 'read');
  v_free BOOLEAN := NEW.pricing_subtype IS NOT DISTINCT FROM 'free_tier';
  v_at TIMESTAMPTZ;
  v_account UUID;
  v_phone TEXT;
  v_error TEXT;
BEGIN
  -- A row delivered before 078 has no delivery time. 078 stamps one on a later
  -- delivered -> read, which would be the wrong month, so remember it for good.
  IF OLD.quota_error IS NOT DISTINCT FROM 'delivery_time_unknown'
     OR (v_delivered AND OLD.delivered_at IS NULL) THEN
    v_error := 'delivery_time_unknown';
  ELSIF v_free THEN
    BEGIN
      -- Already delivered: the recorded time. Delivering now: what 078 stamps.
      v_at := CASE WHEN v_delivered THEN OLD.delivered_at
                   ELSE COALESCE(NEW.delivered_at, now()) END;
      SELECT c.account_id, w.phone_number_id INTO v_account, v_phone
        FROM public.conversations c
        LEFT JOIN public.whatsapp_config w ON w.account_id = c.account_id
       WHERE c.id = NEW.conversation_id;

      IF v_account IS NULL OR v_phone IS NULL THEN
        v_error := 'missing_config';
      ELSIF btrim(v_phone) = '' THEN
        v_error := 'blank_phone';
      ELSE
        -- The counter row belongs to one account; never add to another's.
        INSERT INTO public.messaging_quota AS q
          (phone_number_id, period_start, account_id, confirmed_free)
        VALUES (v_phone, public.followup__period(v_account, v_at), v_account, 1)
        ON CONFLICT (phone_number_id, period_start) DO UPDATE
           SET confirmed_free = q.confirmed_free + 1, updated_at = now()
         WHERE q.account_id = EXCLUDED.account_id;
        IF FOUND THEN
          NEW.quota_counted_at := now();
          NEW.quota_error := NULL;
          RETURN NEW;
        END IF;
        v_error := 'account_mismatch';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_error := 'error:' || SQLSTATE;
    END;
  END IF;

  NEW.quota_counted_at := c_mask;
  IF v_error IS NOT NULL THEN
    NEW.quota_error := v_error;
    IF v_free THEN
      RAISE WARNING 'count_late_free_delivery: message % not counted (%)', NEW.id, v_error;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.unmask_free_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.quota_counted_at := NULL;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.count_late_free_delivery() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unmask_free_quota() FROM PUBLIC, anon, authenticated;

-- The WHEN clause must stay a superset of the counting condition in 078.
-- Concurrent updates of one row serialise on its lock, and the loser sees
-- quota_counted_at already set, so a message is counted once.
DROP TRIGGER IF EXISTS messages_count_late_free ON public.messages;
CREATE TRIGGER messages_count_late_free
  BEFORE UPDATE OF status, pricing_subtype ON public.messages
  FOR EACH ROW WHEN (
    NEW.sender_type <> 'customer'
    AND NEW.status IN ('delivered', 'read')
    AND NEW.quota_counted_at IS NULL
    AND (NEW.pricing_subtype = 'free_tier'
         OR (OLD.status IN ('delivered', 'read') AND OLD.delivered_at IS NULL))
  )
  EXECUTE FUNCTION public.count_late_free_delivery();

DROP TRIGGER IF EXISTS messages_unmask_quota ON public.messages;
CREATE TRIGGER messages_unmask_quota
  BEFORE UPDATE ON public.messages
  FOR EACH ROW WHEN (NEW.quota_counted_at = '-infinity'::timestamptz)
  EXECUTE FUNCTION public.unmask_free_quota();
