-- Quarantined candidate. Requires atlas_ingestion_snapshot.sql (v2).
-- No content, viewer data, bearer or permissions. One configured ingestion
-- namespace at a time, one canonical writer through the existing lease.
BEGIN;
CREATE TABLE public.atlas_ingestion_objects (
  config text NOT NULL CHECK (config ~ '^[a-f0-9]{64}$'),
  object_key bytea NOT NULL CHECK (octet_length(object_key)=32),
  candidate jsonb NOT NULL CHECK (jsonb_typeof(candidate)='object' AND octet_length(candidate::text)<=17000),
  origin_host text NOT NULL CHECK (length(origin_host) BETWEEN 1 AND 253),
  seen_at timestamptz NOT NULL,
  conflicted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (config,object_key)
);
CREATE INDEX atlas_ingestion_objects_recent ON public.atlas_ingestion_objects(config,seen_at DESC,object_key DESC);
CREATE INDEX atlas_ingestion_objects_origin ON public.atlas_ingestion_objects(config,origin_host,seen_at DESC,object_key DESC);
CREATE TABLE public.atlas_ingestion_sources (
  config text NOT NULL,
  object_key bytea NOT NULL,
  relay_actor text NOT NULL CHECK (length(relay_actor) BETWEEN 1 AND 300),
  seen_at timestamptz NOT NULL,
  PRIMARY KEY (config,object_key,relay_actor),
  FOREIGN KEY (config,object_key) REFERENCES public.atlas_ingestion_objects(config,object_key) ON DELETE CASCADE
);
CREATE INDEX atlas_ingestion_sources_recent ON public.atlas_ingestion_sources(config,relay_actor,seen_at DESC,object_key DESC);
CREATE INDEX atlas_ingestion_sources_expiry ON public.atlas_ingestion_sources(config,seen_at DESC,object_key DESC,relay_actor);
ALTER TABLE public.atlas_ingestion_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atlas_ingestion_sources ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.atlas_ingestion_objects,public.atlas_ingestion_sources FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.atlas_ingestion_objects,public.atlas_ingestion_sources TO service_role;

-- Private helpers accept only configured FediBuzz actor-shaped identifiers;
-- exact subscription membership is verified in the sampler projection.
CREATE FUNCTION public.atlas_ingestion_relay_valid(p_actor text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT coalesce(length(p_actor)<=300 AND
  (p_actor ~ '^https://relay[.]fedi[.]buzz/tag/[a-z0-9_]{1,100}$' OR
   p_actor ~ '^https://relay[.]fedi[.]buzz/instance/[a-z0-9]+([a-z0-9.-]*[a-z0-9])?$'
   AND substring(p_actor from 33) LIKE '%.%'),false)
$$;

CREATE FUNCTION public.atlas_ingestion_index_finish(p_config text,p_ticket uuid,p_candidates jsonb,
  p_limited boolean,p_progress jsonb,p_observations jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  entry jsonb; c jsonb; actor text; host text; k bytea;
  observed timestamptz; stamp timestamptz := clock_timestamp(); memberships integer := 0;
BEGIN
  IF p_observations IS NULL OR jsonb_typeof(p_observations)<>'array' THEN RETURN false; END IF;
  IF jsonb_array_length(p_observations)>120 OR octet_length(p_observations::text)>786432 THEN RETURN false; END IF;
  IF p_candidates IS NULL AND jsonb_array_length(p_observations)<>0 THEN RETURN false; END IF;
  -- Validate the entire batch BEFORE mutating the lease/checkpoint.
  FOR entry IN SELECT value FROM jsonb_array_elements(p_observations) LOOP
    IF jsonb_typeof(entry)<>'object' OR NOT(entry ?& ARRAY['candidate','relayActors']) OR
       (entry-ARRAY['candidate','relayActors'])<>'{}'::jsonb THEN RETURN false; END IF;
    c:=entry->'candidate';
    IF jsonb_typeof(c)<>'object' OR NOT(c ?& ARRAY['objectId','actorId','handle','statusId','observedAt']) OR
       (c-ARRAY['objectId','actorId','handle','statusId','observedAt'])<>'{}'::jsonb OR
       EXISTS(SELECT 1 FROM jsonb_each(c) WHERE jsonb_typeof(value)<>'string') THEN RETURN false; END IF;
    IF octet_length(c::text)>17000 OR length(c->>'objectId') NOT BETWEEN 1 AND 2048 OR length(c->>'actorId') NOT BETWEEN 1 AND 2048 OR
       length(c->>'handle') NOT BETWEEN 1 AND 320 OR (c->>'statusId') !~ '^[A-Za-z0-9_-]{1,64}$' OR
       length(c->>'observedAt') NOT BETWEEN 20 AND 32 THEN RETURN false; END IF;
    host:=lower(split_part(regexp_replace(c->>'handle','^@',''),'@',2));
    IF host !~ '^[a-z0-9.-]+$' OR length(host) NOT BETWEEN 1 AND 253 OR
       lower(substring(c->>'objectId' from '^[Hh][Tt][Tt][Pp][Ss]://([^/?#]+)')) NOT IN (host,host||':443') OR
       lower(substring(c->>'actorId' from '^[Hh][Tt][Tt][Pp][Ss]://([^/?#]+)')) NOT IN (host,host||':443') OR
       substring(c->>'objectId' from '^[Hh][Tt][Tt][Pp][Ss]://([^/?#]+)') IS NULL OR
       substring(c->>'actorId' from '^[Hh][Tt][Tt][Pp][Ss]://([^/?#]+)') IS NULL THEN RETURN false; END IF;
    BEGIN observed:=(c->>'observedAt')::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false; END;
    IF NOT isfinite(observed) OR observed<stamp-interval '5 minutes' OR observed>stamp+interval '5 seconds' THEN RETURN false; END IF;
    IF jsonb_typeof(entry->'relayActors')<>'array' THEN RETURN false; END IF;
    IF jsonb_array_length(entry->'relayActors') NOT BETWEEN 1 AND 120 THEN RETURN false; END IF;
    memberships:=memberships+jsonb_array_length(entry->'relayActors');
    IF memberships>120 OR EXISTS(SELECT 1 FROM jsonb_array_elements(entry->'relayActors') AS a(v)
      WHERE jsonb_typeof(v)<>'string' OR NOT public.atlas_ingestion_relay_valid(v#>>'{}')) THEN RETURN false; END IF;
    IF (SELECT count(DISTINCT v) FROM jsonb_array_elements(entry->'relayActors') AS a(v))<>jsonb_array_length(entry->'relayActors') THEN RETURN false; END IF;
  END LOOP;
  IF (SELECT count(DISTINCT v->'candidate'->>'objectId') FROM jsonb_array_elements(p_observations) AS a(v))<>jsonb_array_length(p_observations) THEN RETURN false; END IF;

  -- The existing fenced UPDATE obtains the canonical row lock. The lock
  -- remains held until this whole RPC commits; any subsequent error rolls
  -- back the checkpoint AND index changes. No separate ingestion writer.
  IF NOT public.atlas_ingestion_finish(p_config,p_ticket,p_candidates,p_limited,p_progress) THEN RETURN false; END IF;
  IF p_candidates IS NULL THEN RETURN true; END IF;

  DELETE FROM public.atlas_ingestion_objects WHERE config<>p_config OR seen_at<=stamp-interval '24 hours';
  DELETE FROM public.atlas_ingestion_sources WHERE config=p_config AND seen_at<=stamp-interval '24 hours';
  FOR entry IN SELECT value FROM jsonb_array_elements(p_observations) LOOP
    c:=entry->'candidate';
    k:=sha256(convert_to(c->>'objectId','UTF8'));
    host:=lower(split_part(regexp_replace(c->>'handle','^@',''),'@',2));
    INSERT INTO public.atlas_ingestion_objects AS old(config,object_key,candidate,origin_host,seen_at)
    VALUES(p_config,k,c,host,stamp)
    ON CONFLICT(config,object_key) DO UPDATE SET
      conflicted=old.conflicted OR old.candidate->>'objectId'<>c->>'objectId'
        OR old.candidate->>'actorId'<>c->>'actorId' OR old.candidate->>'statusId'<>c->>'statusId'
        OR lower(old.candidate->>'handle')<>lower(c->>'handle'),
      candidate=CASE WHEN old.conflicted OR old.candidate->>'objectId'<>c->>'objectId'
        OR old.candidate->>'actorId'<>c->>'actorId' OR old.candidate->>'statusId'<>c->>'statusId'
        OR lower(old.candidate->>'handle')<>lower(c->>'handle') THEN old.candidate ELSE c END,
      seen_at=CASE WHEN old.conflicted THEN old.seen_at ELSE stamp END;
    IF EXISTS(SELECT 1 FROM public.atlas_ingestion_objects WHERE config=p_config AND object_key=k AND conflicted) THEN
      DELETE FROM public.atlas_ingestion_sources WHERE config=p_config AND object_key=k;
      CONTINUE;
    END IF;
    FOR actor IN SELECT value FROM jsonb_array_elements_text(entry->'relayActors') LOOP
      INSERT INTO public.atlas_ingestion_sources(config,object_key,relay_actor,seen_at)
      VALUES(p_config,k,actor,stamp)
      ON CONFLICT(config,object_key,relay_actor) DO UPDATE SET seen_at=excluded.seen_at;
    END LOOP;
  END LOOP;
  -- Only rank retained rows when the global cap would be exceeded. With
  -- at most 128 configured sources, 48 reserved identities per source
  -- protect at most 6144 objects, leaving room for the recent global pool.
  -- A busy instance cannot evict every recently observed niche membership.
  IF EXISTS(SELECT 1 FROM public.atlas_ingestion_objects WHERE config=p_config OFFSET 10000 LIMIT 1) THEN
    WITH ranked AS MATERIALIZED (
      SELECT object_key,row_number() OVER(PARTITION BY relay_actor ORDER BY seen_at DESC,object_key DESC) AS source_rank
      FROM public.atlas_ingestion_sources WHERE config=p_config
    ), protected AS MATERIALIZED (
      SELECT DISTINCT object_key FROM ranked WHERE source_rank<=48
    ), excess AS (
      SELECT o.object_key FROM public.atlas_ingestion_objects o
      LEFT JOIN protected p USING(object_key) WHERE o.config=p_config
      ORDER BY (p.object_key IS NOT NULL AND NOT o.conflicted) DESC,o.seen_at DESC,o.object_key DESC OFFSET 10000
    )
    DELETE FROM public.atlas_ingestion_objects o USING excess
      WHERE o.config=p_config AND o.object_key=excess.object_key;
  END IF;
  IF EXISTS(SELECT 1 FROM public.atlas_ingestion_sources WHERE config=p_config OFFSET 30000 LIMIT 1) THEN
    WITH ranked AS MATERIALIZED (
      SELECT object_key,relay_actor,seen_at,row_number() OVER(PARTITION BY relay_actor ORDER BY seen_at DESC,object_key DESC) AS source_rank
      FROM public.atlas_ingestion_sources WHERE config=p_config
    ), excess AS (
      SELECT object_key,relay_actor FROM ranked
      ORDER BY (source_rank<=48) DESC,seen_at DESC,object_key DESC,relay_actor OFFSET 30000
    )
    DELETE FROM public.atlas_ingestion_sources s USING excess
      WHERE s.config=p_config AND s.object_key=excess.object_key AND s.relay_actor=excess.relay_actor;
  END IF;
  RETURN true;
END;
$$;

-- Exact topic/instance membership or origin-host selection. A bounded
-- keyset page, not an offset scan or per-reader table of copied objects.
CREATE FUNCTION public.atlas_ingestion_index_page(p_config text,p_relay text DEFAULT NULL,p_origin text DEFAULT NULL,
  p_limit integer DEFAULT 20,p_before text DEFAULT NULL,p_before_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE result jsonb; before_at timestamptz;
BEGIN
  IF p_config IS NULL OR p_config !~ '^[a-f0-9]{64}$' OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 40 OR
     (p_relay IS NOT NULL AND (p_origin IS NOT NULL OR NOT public.atlas_ingestion_relay_valid(p_relay))) OR
     (p_origin IS NOT NULL AND (length(p_origin) NOT BETWEEN 1 AND 253 OR p_origin !~ '^[a-z0-9.-]+$')) OR
     ((p_before IS NULL)<>(p_before_key IS NULL)) OR
     (p_before_key IS NOT NULL AND p_before_key !~ '^[a-f0-9]{64}$') THEN RETURN NULL; END IF;
  -- Keep timestamp text through PostgREST and SQL drivers: JavaScript Date
  -- rounds to milliseconds and can silently skip a tied microsecond page.
  IF p_before IS NOT NULL THEN
    IF length(p_before)>40 THEN RETURN NULL; END IF;
    BEGIN before_at:=p_before::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN NULL; END;
    IF NOT isfinite(before_at) THEN RETURN NULL; END IF;
  END IF;
  -- No live snapshot -> no discovery, even though identities are retained.
  IF NOT EXISTS(SELECT 1 FROM public.atlas_lookup_cache WHERE kind='ingestion' AND key='fedizen:v2'
    AND value->>'config'=p_config AND (value->>'snapshot_until')::timestamptz>statement_timestamp()) THEN RETURN NULL; END IF;
  WITH page AS MATERIALIZED (
    SELECT o.candidate,o.object_key,o.seen_at FROM public.atlas_ingestion_objects o
    WHERE p_relay IS NULL AND o.config=p_config AND NOT o.conflicted AND (p_origin IS NULL OR o.origin_host=p_origin)
      AND o.seen_at>statement_timestamp()-interval '24 hours'
      AND (p_before IS NULL OR (o.seen_at,o.object_key)<(before_at,decode(p_before_key,'hex')))
    UNION ALL
    SELECT o.candidate,s.object_key,s.seen_at FROM public.atlas_ingestion_sources s
    JOIN public.atlas_ingestion_objects o USING(config,object_key)
    WHERE p_relay IS NOT NULL AND s.config=p_config AND s.relay_actor=p_relay AND NOT o.conflicted
      AND s.seen_at>statement_timestamp()-interval '24 hours'
      AND (p_before IS NULL OR (s.seen_at,s.object_key)<(before_at,decode(p_before_key,'hex')))
    ORDER BY seen_at DESC,object_key DESC LIMIT p_limit+1
  ), selected AS (
    SELECT * FROM page ORDER BY seen_at DESC,object_key DESC LIMIT p_limit
  )
  SELECT jsonb_build_object('candidates',coalesce(jsonb_agg(candidate ORDER BY seen_at DESC,object_key DESC),'[]'::jsonb),
    'limited',(SELECT count(*)>p_limit FROM page),
    'next',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN
      (SELECT jsonb_build_object('seenAt',seen_at,'key',encode(object_key,'hex')) FROM selected ORDER BY seen_at,object_key LIMIT 1)
      ELSE NULL END) INTO result FROM selected;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_ingestion_relay_valid(text),
  public.atlas_ingestion_index_finish(text,uuid,jsonb,boolean,jsonb,jsonb),
  public.atlas_ingestion_index_page(text,text,text,integer,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_relay_valid(text),
  public.atlas_ingestion_index_finish(text,uuid,jsonb,boolean,jsonb,jsonb),
  public.atlas_ingestion_index_page(text,text,text,integer,text,text) TO service_role;
COMMIT;
