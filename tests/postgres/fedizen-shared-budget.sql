-- Run on a disposable PostgreSQL 16+ database, NEVER production.
DO $$
DECLARE
  i integer;
  ok boolean;
  wait integer;
BEGIN
  -- Re-run safe: migration was already applied twice in CI.
  TRUNCATE public.atlas_fedizen_shared_budget;

  FOR i IN 1..48 LOOP
    SELECT admitted, wait_ms INTO ok, wait
      FROM public.atlas_fedizen_budget_claim('rest', 'ordinary', 54);
    IF NOT ok OR wait <> 0 THEN
      RAISE EXCEPTION 'Ordinary REST claim % unexpectedly refused', i;
    END IF;
  END LOOP;
  SELECT admitted, wait_ms INTO ok, wait
    FROM public.atlas_fedizen_budget_claim('rest', 'ordinary', 54);
  IF ok OR wait <= 0 THEN
    RAISE EXCEPTION 'Ordinary requests spent the priority reserve';
  END IF;
  -- Six remaining requests are reserved for foreground and moderation.
  FOR i IN 1..6 LOOP
    SELECT admitted, wait_ms INTO ok, wait
      FROM public.atlas_fedizen_budget_claim('rest', 'priority', 54);
    IF NOT ok OR wait <> 0 THEN
      RAISE EXCEPTION 'Priority REST claim % refused despite reserve', i;
    END IF;
  END LOOP;
  SELECT admitted, wait_ms INTO ok, wait
    FROM public.atlas_fedizen_budget_claim('rest', 'priority', 54);
  IF ok OR wait <= 0 THEN RAISE EXCEPTION 'REST rolling 54/min cap exceeded'; END IF;
  IF (SELECT cardinality(sent_at) FROM public.atlas_fedizen_shared_budget WHERE kind='rest') <> 54
  THEN RAISE EXCEPTION 'REST budget ledger did not contain exactly 54 claims'; END IF;

  -- GraphQL has its own provider-side limit and independent reserve.
  SELECT admitted, wait_ms INTO ok, wait
    FROM public.atlas_fedizen_budget_claim('graphql', 'ordinary', 54);
  IF NOT ok OR wait <> 0 THEN RAISE EXCEPTION 'REST incorrectly consumed GraphQL budget'; END IF;

  TRUNCATE public.atlas_fedizen_shared_budget;
  FOR i IN 1..10 LOOP
    SELECT admitted, wait_ms INTO ok, wait
      FROM public.atlas_fedizen_budget_claim('rest', 'background', 54);
    IF NOT ok OR wait <> 0 THEN RAISE EXCEPTION 'Background claim % unexpectedly refused', i; END IF;
  END LOOP;
  SELECT admitted, wait_ms INTO ok, wait
    FROM public.atlas_fedizen_budget_claim('rest', 'background', 54);
  IF ok THEN RAISE EXCEPTION 'Background work exhausted the foreground reserve'; END IF;

  -- A provider Retry-After must stop all classes and never affect GraphQL.
  PERFORM public.atlas_fedizen_budget_cooldown('rest', 60000);
  SELECT admitted, wait_ms INTO ok, wait
    FROM public.atlas_fedizen_budget_claim('rest', 'priority', 54);
  IF ok OR wait < 59000 OR wait > 60000 THEN
    RAISE EXCEPTION 'Provider REST cooldown not applied to priority reads';
  END IF;
  SELECT admitted, wait_ms INTO ok, wait
    FROM public.atlas_fedizen_budget_claim('graphql', 'priority', 54);
  IF NOT ok THEN RAISE EXCEPTION 'REST cooldown incorrectly stopped GraphQL'; END IF;

  -- Strict invalid arguments never create arbitrary budget rows.
  BEGIN
    PERFORM public.atlas_fedizen_budget_claim('other', 'ordinary', 54);
    RAISE EXCEPTION 'Invalid pool was accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN
    PERFORM public.atlas_fedizen_budget_claim('rest', 'unknown', 54);
    RAISE EXCEPTION 'Invalid class was accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN
    PERFORM public.atlas_fedizen_budget_claim('rest', 'ordinary', 55);
    RAISE EXCEPTION 'Invalid per-minute limit was accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  IF (SELECT count(*) FROM public.atlas_fedizen_shared_budget) > 2
  THEN RAISE EXCEPTION 'Unexpected dynamic budget keys created'; END IF;

  RAISE NOTICE 'PASS: bounded rolling REST/GraphQL budget, class reserves, 429 cooldown, strict arguments';
END $$;

DO $$
BEGIN
  IF has_table_privilege('anon', 'public.atlas_fedizen_shared_budget', 'SELECT')
    OR has_table_privilege('authenticated', 'public.atlas_fedizen_shared_budget', 'SELECT')
    OR has_function_privilege('anon',
      'public.atlas_fedizen_budget_claim(text,text,integer)', 'EXECUTE')
    OR has_function_privilege('authenticated',
      'public.atlas_fedizen_budget_claim(text,text,integer)', 'EXECUTE')
    OR has_function_privilege('anon',
      'public.atlas_fedizen_budget_cooldown(text,integer)', 'EXECUTE')
  THEN RAISE EXCEPTION 'Public data API access to shared budget was granted'; END IF;
  IF NOT has_function_privilege('service_role',
    'public.atlas_fedizen_budget_claim(text,text,integer)', 'EXECUTE')
  THEN RAISE EXCEPTION 'Service-role budget admission is unavailable'; END IF;
  RAISE NOTICE 'PASS: service-only budget and cooldown RPC privileges';
END $$;
