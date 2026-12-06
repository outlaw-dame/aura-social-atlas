-- Candidate only. Requires atlas_ingestion_index_membership.sql.
-- Exactly one configured namespace; no viewer relationship or credentials.
BEGIN;
CREATE TABLE public.atlas_ingestion_relay_identities(
  config text NOT NULL CHECK(config ~ '^[a-f0-9]{64}$'),
  actor text NOT NULL CHECK(public.atlas_ingestion_relay_valid(actor)),
  native_id text NOT NULL CHECK(native_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  seen_at timestamptz NOT NULL,
  fresh boolean NOT NULL DEFAULT true,
  PRIMARY KEY(config,actor,native_id)
);
CREATE INDEX atlas_ingestion_relay_identity_native ON public.atlas_ingestion_relay_identities(config,native_id);
CREATE TABLE public.atlas_ingestion_relay_catalog_head(
  config text PRIMARY KEY CHECK(config ~ '^[a-f0-9]{64}$'),
  revision text NOT NULL CHECK(revision ~ '^[a-f0-9]{64}$'),
  quarantine_until timestamptz
);
ALTER TABLE public.atlas_ingestion_relay_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atlas_ingestion_relay_catalog_head ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.atlas_ingestion_relay_identities,public.atlas_ingestion_relay_catalog_head FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.atlas_ingestion_relay_identities,public.atlas_ingestion_relay_catalog_head TO service_role;
-- Same lease transaction as rolling snapshot, index, membership and head.
CREATE FUNCTION public.atlas_ingestion_index_finish_catalog(p_config text,p_ticket uuid,p_candidates jsonb,
 p_limited boolean,p_progress jsonb,p_observations jsonb,p_relays jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE rev text; prior text; stamp timestamptz:=clock_timestamp(); quarantine timestamptz;
BEGIN
  IF p_relays IS NULL OR jsonb_typeof(p_relays)<>'array' THEN RETURN false; END IF;
  IF jsonb_array_length(p_relays)>120 OR octet_length(p_relays::text)>52000 OR
    (p_candidates IS NULL AND jsonb_array_length(p_relays)<>0) THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_relays) e(v) WHERE CASE WHEN jsonb_typeof(v)<>'object' THEN true ELSE
    NOT(v ?& ARRAY['actor','nativeId']) OR (v-ARRAY['actor','nativeId'])<>'{}'::jsonb OR
    jsonb_typeof(v->'actor')<>'string' OR NOT public.atlas_ingestion_relay_valid(v->>'actor') OR
    jsonb_typeof(v->'nativeId')<>'string' OR (v->>'nativeId') !~ '^[A-Za-z0-9_-]{1,64}$' END)
    OR (SELECT count(DISTINCT v) FROM jsonb_array_elements(p_relays) e(v))<>jsonb_array_length(p_relays) THEN RETURN false; END IF;
  IF public.atlas_ingestion_index_finish_versioned(p_config,p_ticket,p_candidates,p_limited,p_progress,p_observations) IS DISTINCT FROM true THEN RETURN false; END IF;
  IF p_candidates IS NULL THEN RETURN true; END IF;
  rev:=public.atlas_ingestion_revision(p_config);
  SELECT previous_revision INTO prior FROM public.atlas_ingestion_change_journal WHERE config=p_config AND revision=rev;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing catalog revision'; END IF;
  -- A gap invalidates positive freshness, not bounded ambiguity history.
  SELECT quarantine_until INTO quarantine FROM public.atlas_ingestion_relay_catalog_head WHERE config=p_config;
  DELETE FROM public.atlas_ingestion_relay_identities WHERE config<>p_config OR seen_at<=stamp-interval '24 hours';
  IF NOT EXISTS(SELECT 1 FROM public.atlas_ingestion_relay_catalog_head WHERE config=p_config AND revision=prior) THEN
    UPDATE public.atlas_ingestion_relay_identities SET fresh=false WHERE config=p_config;
  END IF;
  IF quarantine IS NULL OR quarantine<=stamp THEN
    quarantine:=NULL;
    INSERT INTO public.atlas_ingestion_relay_identities(config,actor,native_id,seen_at,fresh)
      SELECT p_config,v->>'actor',v->>'nativeId',stamp,true FROM jsonb_array_elements(p_relays) e(v)
      ON CONFLICT(config,actor,native_id) DO UPDATE SET seen_at=excluded.seen_at,fresh=true;
    -- Overflow stops the optional catalog, NOT ordinary ingestion.
    IF EXISTS(SELECT 1 FROM public.atlas_ingestion_relay_identities WHERE config=p_config OFFSET 256 LIMIT 1)
       OR (SELECT count(DISTINCT actor) FROM public.atlas_ingestion_relay_identities WHERE config=p_config)>128 THEN
      DELETE FROM public.atlas_ingestion_relay_identities WHERE config=p_config;
      quarantine:=stamp+interval '24 hours';
    END IF;
  ELSE
    IF jsonb_array_length(p_relays)>0 THEN quarantine:=stamp+interval '24 hours'; END IF;
  END IF;
  DELETE FROM public.atlas_ingestion_relay_catalog_head WHERE config<>p_config;
  INSERT INTO public.atlas_ingestion_relay_catalog_head(config,revision,quarantine_until) VALUES(p_config,rev,quarantine)
    ON CONFLICT(config) DO UPDATE SET revision=excluded.revision,quarantine_until=excluded.quarantine_until;
  RETURN true;
END;
$$;
CREATE FUNCTION public.atlas_ingestion_relay_catalog(p_config text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE rev text; deadline timestamptz; result jsonb;
BEGIN
  IF p_config IS NULL OR p_config !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  SELECT public.atlas_ingestion_revision(p_config),(value->>'snapshot_until')::timestamptz INTO rev,deadline
    FROM public.atlas_lookup_cache WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config;
  IF rev IS NULL OR NOT EXISTS(SELECT 1 FROM public.atlas_ingestion_relay_catalog_head WHERE config=p_config AND revision=rev AND quarantine_until IS NULL) OR
    NOT EXISTS(SELECT 1 FROM public.atlas_ingestion_index_head WHERE config=p_config AND revision=rev) THEN RETURN NULL; END IF;
  -- Both sides must be unambiguous among ALL unexpired observations.
  WITH live AS MATERIALIZED (
    SELECT actor,native_id,seen_at,fresh,count(*) OVER(PARTITION BY actor) AS actor_count,
      count(*) OVER(PARTITION BY native_id) AS native_count
    FROM public.atlas_ingestion_relay_identities WHERE config=p_config AND seen_at>statement_timestamp()-interval '24 hours'
  )
  SELECT jsonb_build_object('revision',rev,'expiresAt',floor(extract(epoch FROM least(deadline,coalesce(min(seen_at+interval '24 hours'),deadline)))*1000)::bigint,
    'relays',coalesce(jsonb_agg(jsonb_build_object('actor',actor,'nativeId',native_id) ORDER BY actor),'[]'::jsonb))
  INTO result FROM live WHERE fresh AND actor_count=1 AND native_count=1;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_ingestion_index_finish_catalog(text,uuid,jsonb,boolean,jsonb,jsonb,jsonb),public.atlas_ingestion_relay_catalog(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_index_finish_catalog(text,uuid,jsonb,boolean,jsonb,jsonb,jsonb),public.atlas_ingestion_relay_catalog(text) TO service_role;
COMMIT;
