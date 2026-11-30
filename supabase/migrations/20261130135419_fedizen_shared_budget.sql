-- Database-clock, cross-process Fedizen upstream transport budget.
-- This is intentionally independent of per-user moderation/account state:
-- no user IDs, bearer/token hashes, URLs, content or request payload stored.
-- Enforce one conservative REST pool and a distinct Bonfire GraphQL pool.
-- An authenticated browser MUST NOT be able to call these service-role RPCs.

CREATE TABLE IF NOT EXISTS public.atlas_fedizen_shared_budget (
  kind text PRIMARY KEY CHECK (kind IN ('rest', 'graphql')),
  sent_at timestamptz[] NOT NULL DEFAULT ARRAY[]::timestamptz[],
  cooling_until timestamptz NOT NULL DEFAULT '-infinity'::timestamptz
);
ALTER TABLE public.atlas_fedizen_shared_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.atlas_fedizen_shared_budget FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.atlas_fedizen_shared_budget TO service_role;

-- Each claim is serialized by SELECT ... FOR UPDATE on exactly one of two
-- rows. Appending a server-clock timestamp happens in that same transaction.
-- A one-minute rolling window avoids bursts across provider fixed windows.
CREATE OR REPLACE FUNCTION public.atlas_fedizen_budget_claim(
  p_kind text, p_class text, p_limit integer DEFAULT 54
)
RETURNS TABLE (admitted boolean, wait_ms integer)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz;
  v_sent timestamptz[];
  v_cool timestamptz;
  v_pruned timestamptz[];
  v_limit integer;
  v_cap integer;
  v_count integer;
  v_index integer;
  v_wait integer;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('rest', 'graphql') OR
     p_class IS NULL OR p_class NOT IN ('priority', 'ordinary', 'detail', 'background') OR
     p_limit IS NULL OR p_limit < 10 OR p_limit > 54 THEN
    RAISE EXCEPTION 'Invalid Fedizen budget arguments' USING ERRCODE = '22023';
  END IF;
  v_limit := p_limit;
  v_cap := CASE p_class
    WHEN 'priority' THEN v_limit
    WHEN 'ordinary' THEN GREATEST(1, v_limit - 6)
    WHEN 'detail' THEN GREATEST(1, LEAST(v_limit - 6, FLOOR(v_limit * 0.6)::integer))
    ELSE GREATEST(1, LEAST(v_limit - 6, FLOOR(v_limit * 0.2)::integer))
  END;

  INSERT INTO public.atlas_fedizen_shared_budget (kind)
  VALUES (p_kind) ON CONFLICT (kind) DO NOTHING;
  SELECT b.sent_at, b.cooling_until INTO v_sent, v_cool
    FROM public.atlas_fedizen_shared_budget AS b
    WHERE b.kind = p_kind FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing budget row' USING ERRCODE = 'P0001'; END IF;

  -- Capture time AFTER the row lock; concurrent transactions must not
  -- append timestamps older than the request that acquired the lock first.
  v_now := clock_timestamp();
  SELECT COALESCE(array_agg(t.ts ORDER BY t.ts), ARRAY[]::timestamptz[])
    INTO v_pruned
    FROM unnest(v_sent) AS t(ts)
    WHERE t.ts > v_now - interval '60 seconds';
  v_count := cardinality(v_pruned);

  IF v_cool > v_now THEN
    UPDATE public.atlas_fedizen_shared_budget SET sent_at = v_pruned WHERE kind = p_kind;
    v_wait := LEAST(120000, GREATEST(1, CEIL(EXTRACT(epoch FROM (v_cool - v_now)) * 1000)::integer));
    RETURN QUERY SELECT false, v_wait;
    RETURN;
  END IF;
  IF v_count >= v_cap THEN
    UPDATE public.atlas_fedizen_shared_budget SET sent_at = v_pruned WHERE kind = p_kind;
    v_index := v_count - v_cap + 1;
    v_wait := LEAST(60000, GREATEST(1,
      CEIL(EXTRACT(epoch FROM (v_pruned[v_index] + interval '60 seconds' - v_now)) * 1000)::integer));
    RETURN QUERY SELECT false, v_wait;
    RETURN;
  END IF;

  UPDATE public.atlas_fedizen_shared_budget
    SET sent_at = array_append(v_pruned, v_now)
    WHERE kind = p_kind;
  RETURN QUERY SELECT true, 0;
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_fedizen_budget_claim(text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_fedizen_budget_claim(text, text, integer)
  TO service_role;

-- On a real Fedizen 429, share Retry-After across Railway replicas. Clamp
-- delay and use the database clock. Each pool has its own cooldown.
CREATE OR REPLACE FUNCTION public.atlas_fedizen_budget_cooldown(
  p_kind text, p_wait_ms integer
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('rest', 'graphql') OR
     p_wait_ms IS NULL OR p_wait_ms < 1 THEN
    RAISE EXCEPTION 'Invalid Fedizen cooldown arguments' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.atlas_fedizen_shared_budget (kind)
  VALUES (p_kind) ON CONFLICT (kind) DO NOTHING;
  UPDATE public.atlas_fedizen_shared_budget
    SET cooling_until = GREATEST(cooling_until,
      clock_timestamp() + make_interval(secs => LEAST(120000, p_wait_ms) / 1000.0))
    WHERE kind = p_kind;
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_fedizen_budget_cooldown(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_fedizen_budget_cooldown(text, integer)
  TO service_role;
