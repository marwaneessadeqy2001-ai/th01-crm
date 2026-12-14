-- Per-node reply wait limits in the timeout sweep, and larger flow documents.
--
-- 1. list_timed_out_flow_runs now honours `reply_wait_minutes` on the node a
--    run is waiting on, falling back to the flow's on_timeout_hours. The
--    return type gains a column, so the function is dropped and recreated.
--    Older app code ignores the extra column.
-- 2. flow-media accepts files up to 25 MB (was 16 MB). Meta's document cap is
--    100 MB; images and videos keep their lower limits in the builder.
-- Idempotent.

DROP FUNCTION IF EXISTS public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER);

CREATE FUNCTION public.list_timed_out_flow_runs(
  p_now TIMESTAMPTZ,
  p_limit INTEGER
) RETURNS TABLE (
  id UUID,
  last_advanced_at TIMESTAMPTZ,
  fallback_policy JSONB,
  reply_wait_minutes NUMERIC
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.id, r.last_advanced_at, f.fallback_policy, w.minutes
  FROM flow_runs r
  LEFT JOIN flows f ON f.id = r.flow_id
  LEFT JOIN LATERAL (
    SELECT CASE
      WHEN jsonb_typeof(n.config->'reply_wait_minutes') = 'number'
        AND (n.config->>'reply_wait_minutes')::NUMERIC > 0
      THEN (n.config->>'reply_wait_minutes')::NUMERIC
    END AS minutes
    FROM flow_nodes n
    WHERE n.flow_id = r.flow_id AND n.node_key = r.current_node_key
  ) w ON TRUE
  WHERE r.status = 'active'
    AND r.last_advanced_at <= p_now - make_interval(secs => COALESCE(
      60 * w.minutes,
      3600 * (
        CASE
          WHEN jsonb_typeof(f.fallback_policy->'on_timeout_hours') = 'number'
            AND (f.fallback_policy->>'on_timeout_hours')::NUMERIC > 0
          THEN LEAST((f.fallback_policy->>'on_timeout_hours')::NUMERIC, 87600)
          ELSE 24
        END
      )
    )::DOUBLE PRECISION)
  ORDER BY r.last_advanced_at, r.id
  LIMIT p_limit;
$$;

REVOKE ALL ON FUNCTION public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER) TO service_role;

UPDATE storage.buckets SET file_size_limit = 26214400 WHERE id = 'flow-media';
