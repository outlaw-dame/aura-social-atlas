-- Candidate only. Requires snapshot, index, revision and rolling journal SQL.
-- Small lifecycle markers, not a second index or an owner-specific ledger.
-- A deleted/reinserted object or source membership cannot revive an old proof.
BEGIN;
ALTER TABLE public.atlas_ingestion_objects ADD COLUMN membership_generation uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid();
ALTER TABLE public.atlas_ingestion_sources ADD COLUMN membership_generation uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid();
CREATE TABLE public.atlas_ingestion_index_head (
  config text PRIMARY KEY CHECK(config ~ '^[a-f0-9]{64}$'),
  revision text NOT NULL CHECK(revision ~ '^[a-f0-9]{64}$'),
  epoch uuid NOT NULL
);
ALTER TABLE public.atlas_ingestion_index_head ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.atlas_ingestion_index_head FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.atlas_ingestion_index_head TO service_role;

-- Reuse the exact existing lease-fenced writer. Its rolling snapshot,
-- canonical objects, source memberships, cap/expiry cleanup and this head
-- commit or roll back together. No additional provider work or writer.
CREATE FUNCTION public.atlas_ingestion_index_finish_versioned(p_config text,p_ticket uuid,p_candidates jsonb,
  p_limited boolean,p_progress jsonb,p_observations jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE rev text; prior text; next_epoch uuid;
BEGIN
  IF public.atlas_ingestion_index_finish(p_config,p_ticket,p_candidates,p_limited,p_progress,p_observations) IS DISTINCT FROM true THEN RETURN false; END IF;
  IF p_candidates IS NULL THEN RETURN true; END IF;
  rev:=public.atlas_ingestion_revision(p_config);
  IF rev IS NULL THEN RAISE EXCEPTION 'Missing committed ingestion revision'; END IF;
  SELECT previous_revision INTO prior FROM public.atlas_ingestion_change_journal WHERE config=p_config AND revision=rev;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing committed ingestion journal row'; END IF;
  -- The rolling journal cuts the predecessor on expiry or config changes.
  -- A non-versioned writer also leaves a different predecessor than our
  -- head. In all three cases rotate the epoch rather than claim continuity.
  SELECT epoch INTO next_epoch FROM public.atlas_ingestion_index_head WHERE config=p_config AND revision=prior;
  next_epoch:=coalesce(next_epoch,pg_catalog.gen_random_uuid());
  DELETE FROM public.atlas_ingestion_index_head WHERE config<>p_config;
  INSERT INTO public.atlas_ingestion_index_head(config,revision,epoch) VALUES(p_config,rev,next_epoch)
    ON CONFLICT(config) DO UPDATE SET revision=excluded.revision,epoch=excluded.epoch;
  RETURN true;
END;
$$;

-- One stable statement reads the live revision, matching versioned head,
-- and at most three exact object PKs / source-membership PKs. The caller
-- derives keys from server candidates or a verified receipt, never input
-- supplied by the viewer. A missing member is NOT a remote deletion proof.
CREATE FUNCTION public.atlas_ingestion_index_membership(p_config text,p_keys jsonb,p_relay text DEFAULT NULL,p_origin text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE result jsonb; rev text; head_epoch uuid; deadline timestamptz;
BEGIN
  IF p_config IS NULL OR p_config !~ '^[a-f0-9]{64}$' OR p_keys IS NULL OR jsonb_typeof(p_keys)<>'array' THEN RETURN NULL; END IF;
  -- Reject large arrays before expanding elements, including direct service
  -- calls that do not use the bounded TypeScript adapter.
  IF jsonb_array_length(p_keys) NOT BETWEEN 1 AND 3 OR octet_length(p_keys::text)>220 THEN RETURN NULL; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_keys) AS k(v) WHERE jsonb_typeof(v)<>'string' OR (v#>>'{}') !~ '^[a-f0-9]{64}$') OR
    (SELECT count(DISTINCT v) FROM jsonb_array_elements(p_keys) AS k(v))<>jsonb_array_length(p_keys) OR
    (p_relay IS NOT NULL AND (p_origin IS NOT NULL OR NOT public.atlas_ingestion_relay_valid(p_relay))) OR
    (p_origin IS NOT NULL AND (length(p_origin) NOT BETWEEN 1 AND 253 OR p_origin !~ '^[a-z0-9.-]+$')) THEN RETURN NULL; END IF;
  SELECT public.atlas_ingestion_revision(p_config),(value->>'snapshot_until')::timestamptz INTO rev,deadline
    FROM public.atlas_lookup_cache WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config;
  IF rev IS NULL THEN RETURN NULL; END IF;
  SELECT epoch INTO head_epoch FROM public.atlas_ingestion_index_head WHERE config=p_config AND revision=rev;
  IF head_epoch IS NULL THEN RETURN NULL; END IF;
  -- Explicit bounded nested lookups by primary key; no offset scan,
  -- whole-index aggregation, or unbounded join. Include exact selector
  -- in the opaque continuity digest so tokens cannot cross source scopes.
  WITH requested AS MATERIALIZED (
    SELECT v AS identity,decode(v,'hex') AS object_key FROM jsonb_array_elements_text(p_keys) AS k(v)
  ), matched AS (
    SELECT k.identity,o.candidate,encode(sha256(convert_to(jsonb_build_array(head_epoch,o.membership_generation,
      s.membership_generation,p_relay,p_origin)::text,'UTF8')),'hex') AS continuity,
      least(deadline,o.seen_at+interval '24 hours',coalesce(s.seen_at+interval '24 hours',deadline)) AS member_until
    FROM requested k
    CROSS JOIN LATERAL (
      SELECT x.candidate,x.membership_generation,x.seen_at FROM public.atlas_ingestion_objects x
      WHERE x.config=p_config AND x.object_key=k.object_key AND NOT x.conflicted
        AND x.seen_at>statement_timestamp()-interval '24 hours'
        AND (p_origin IS NULL OR x.origin_host=p_origin)
      LIMIT 1
    ) o
    LEFT JOIN LATERAL (
      SELECT m.membership_generation,m.seen_at FROM public.atlas_ingestion_sources m
      WHERE p_relay IS NOT NULL AND m.config=p_config AND m.object_key=k.object_key AND m.relay_actor=p_relay
        AND m.seen_at>statement_timestamp()-interval '24 hours'
      LIMIT 1
    ) s ON true
    WHERE p_relay IS NULL OR s.membership_generation IS NOT NULL
  )
  -- A signed receipt must not outlive a returned member's natural TTL.
  -- Missing members still project withdrawals, not remote deletion proof.
  SELECT jsonb_build_object('revision',rev,'expiresAt',floor(extract(epoch from least(deadline,coalesce(min(member_until),deadline)))*1000)::bigint,
    'members',coalesce(jsonb_agg(jsonb_build_object('identity',identity,'continuity',continuity,'candidate',candidate) ORDER BY identity),'[]'::jsonb))
    INTO result FROM matched;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_ingestion_index_finish_versioned(text,uuid,jsonb,boolean,jsonb,jsonb),
  public.atlas_ingestion_index_membership(text,jsonb,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_index_finish_versioned(text,uuid,jsonb,boolean,jsonb,jsonb),
  public.atlas_ingestion_index_membership(text,jsonb,text,text) TO service_role;
COMMIT;
