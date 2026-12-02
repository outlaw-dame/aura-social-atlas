-- Class-tagged shared Fedizen budget: the SAME admission rule as the per-process
-- pool (src/lib/fedizen-instance-budget.ts), so the two limiters cannot drift.
--
-- Until this migration the shared RPC capped detail and background on the
-- ENTIRE window: once timelines had used 60% of a minute, no single-post read
-- could go out at all (the starvation fixed locally in #390). Now each class has
--   * a ceiling on the whole window (how full it may be when that class sends):
--       priority = limit; ordinary = detail = limit - reserve;
--       background = min(limit - reserve, floor(limit * 2/3));
--   * and detail/background also a cap on what they THEMSELVES hold:
--       detail = floor(limit * 0.6); background = floor(limit * 0.2).
-- reserve = 6: kept for priority (writes, strict reads, opening a conversation).
--
-- Migration preserves every existing timestamp and cooling_until. Entries
-- recorded before this migration carry no class; they are tagged 'priority',
-- so they still count against every class's whole-window ceiling (the limit
-- that protects Fedizen) and against no class's own share. They leave the
-- window within 60 seconds.
--
-- Rollout remains OFF unless ATLAS_FEDIZEN_SHARED_BUDGET=verified on EVERY replica.

ALTER TABLE public.atlas_fedizen_shared_budget
  ADD COLUMN IF NOT EXISTS sent_class text[] NOT NULL DEFAULT ARRAY[]::text[];

-- Align any pre-existing rows: one class per timestamp, never dropping a timestamp.
UPDATE public.atlas_fedizen_shared_budget
   SET sent_class = array_fill('priority'::text, ARRAY[cardinality(sent_at)])
 WHERE cardinality(sent_class) <> cardinality(sent_at);

ALTER TABLE public.atlas_fedizen_shared_budget
  DROP CONSTRAINT IF EXISTS atlas_fedizen_shared_budget_class_aligned;
ALTER TABLE public.atlas_fedizen_shared_budget
  ADD CONSTRAINT atlas_fedizen_shared_budget_class_aligned
  CHECK (cardinality(sent_class) = cardinality(sent_at));

CREATE OR REPLACE FUNCTION public.atlas_fedizen_budget_claim(
  p_kind text, p_class text, p_limit integer DEFAULT 54
) RETURNS TABLE(admitted boolean, wait_ms integer)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, public
AS $budget$
DECLARE
  c_reserve CONSTANT integer := 6;
  c_detail_share CONSTANT numeric := 0.6;
  c_background_share CONSTANT numeric := 0.2;
  c_background_ceiling CONSTANT numeric := 2.0 / 3.0;
  v_now timestamptz;
  v_sent timestamptz[];
  v_cls text[];
  v_cool timestamptz;
  v_keep_at timestamptz[];
  v_keep_cls text[];
  v_mine timestamptz[];
  v_ordinary integer;
  v_ceiling integer;
  v_own integer;
  v_count integer;
  v_wait_ms integer := 0;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('rest', 'graphql') OR
     p_class IS NULL OR p_class NOT IN ('priority','ordinary','detail','background') OR
     p_limit IS NULL OR p_limit < 10 OR p_limit > 54 THEN
    RAISE EXCEPTION 'Invalid Fedizen budget arguments' USING ERRCODE='22023';
  END IF;
  v_ordinary := GREATEST(1, p_limit - c_reserve);
  v_ceiling := CASE p_class
    WHEN 'priority' THEN p_limit
    WHEN 'background' THEN GREATEST(1, LEAST(v_ordinary, FLOOR(p_limit * c_background_ceiling)::integer))
    ELSE v_ordinary
  END;
  v_own := CASE p_class
    WHEN 'detail' THEN GREATEST(1, FLOOR(p_limit * c_detail_share)::integer)
    WHEN 'background' THEN GREATEST(1, FLOOR(p_limit * c_background_share)::integer)
    ELSE NULL
  END;

  INSERT INTO public.atlas_fedizen_shared_budget(kind) VALUES (p_kind)
    ON CONFLICT(kind) DO NOTHING;
  SELECT b.sent_at, b.sent_class, b.cooling_until INTO v_sent, v_cls, v_cool
  FROM public.atlas_fedizen_shared_budget b
  WHERE b.kind = p_kind FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing budget row' USING ERRCODE='P0001'; END IF;
  v_now := clock_timestamp();

  -- Prune both arrays together, oldest first; keep at most limit*4 newest
  -- (writes are counted even when over the window, as locally).
  SELECT COALESCE(array_agg(t.ts ORDER BY t.ts, t.ord), ARRAY[]::timestamptz[]),
         COALESCE(array_agg(t.cls ORDER BY t.ts, t.ord), ARRAY[]::text[])
    INTO v_keep_at, v_keep_cls
  FROM (
    SELECT u.ts, u.cls, u.ord FROM unnest(v_sent, v_cls) WITH ORDINALITY AS u(ts, cls, ord)
    WHERE u.ts > v_now - interval '60 seconds'
    ORDER BY u.ts DESC, u.ord DESC
    LIMIT p_limit * 4
  ) t;
  v_count := cardinality(v_keep_at);

  IF v_cool > v_now THEN
    UPDATE public.atlas_fedizen_shared_budget SET sent_at = v_keep_at, sent_class = v_keep_cls WHERE kind = p_kind;
    RETURN QUERY SELECT false, LEAST(120000, GREATEST(1, CEIL(EXTRACT(epoch FROM (v_cool - v_now)) * 1000)::integer));
    RETURN;
  END IF;

  -- The whole window: room opens when enough of the oldest requests leave it.
  IF v_count >= v_ceiling THEN
    v_wait_ms := GREATEST(v_wait_ms,
      CEIL(EXTRACT(epoch FROM (v_keep_at[v_count - v_ceiling + 1] + interval '60 seconds' - v_now)) * 1000)::integer);
  END IF;
  -- This class's own share (detail, background).
  IF v_own IS NOT NULL THEN
    SELECT COALESCE(array_agg(u.ts ORDER BY u.ts, u.ord), ARRAY[]::timestamptz[]) INTO v_mine
    FROM unnest(v_keep_at, v_keep_cls) WITH ORDINALITY AS u(ts, cls, ord) WHERE u.cls = p_class;
    IF cardinality(v_mine) >= v_own THEN
      v_wait_ms := GREATEST(v_wait_ms,
        CEIL(EXTRACT(epoch FROM (v_mine[cardinality(v_mine) - v_own + 1] + interval '60 seconds' - v_now)) * 1000)::integer);
    END IF;
  END IF;

  IF v_wait_ms > 0 THEN
    UPDATE public.atlas_fedizen_shared_budget SET sent_at = v_keep_at, sent_class = v_keep_cls WHERE kind = p_kind;
    RETURN QUERY SELECT false, LEAST(60000, GREATEST(1, v_wait_ms));
    RETURN;
  END IF;
  UPDATE public.atlas_fedizen_shared_budget
     SET sent_at = array_append(v_keep_at, v_now), sent_class = array_append(v_keep_cls, p_class)
   WHERE kind = p_kind;
  RETURN QUERY SELECT true, 0;
END;
$budget$;
REVOKE ALL ON FUNCTION public.atlas_fedizen_budget_claim(text,text,integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_fedizen_budget_claim(text,text,integer)
  TO service_role;
