-- Candidate only. Do not apply to a live database without reviewed rollout.
-- One fixed service-only row in the existing public lookup store. The
-- generic expiry sweep cannot remove an active lease; snapshot TTL is inside
-- the value. No timeline bodies, user permissions or credentials are stored.
BEGIN;
ALTER TABLE public.atlas_lookup_cache DROP CONSTRAINT atlas_lookup_cache_kind_check;
ALTER TABLE public.atlas_lookup_cache ADD CONSTRAINT atlas_lookup_cache_kind_check
  CHECK (kind IN ('avatar','authors','voices','voice-avatars','ingestion'));
GRANT SELECT, INSERT, UPDATE ON public.atlas_lookup_cache TO service_role;
REVOKE ALL ON public.atlas_lookup_cache FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.atlas_ingestion_claim(p_config text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  ticket uuid := pg_catalog.gen_random_uuid();
  claimed uuid;
BEGIN
  IF p_config IS NULL OR p_config !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  INSERT INTO public.atlas_lookup_cache AS existing(kind,key,value,expires_at)
  VALUES ('ingestion','fedizen:v2',
    jsonb_build_object('config',p_config,'lease',ticket,'lease_until',clock_timestamp()+interval '2 minutes',
      'next_at',clock_timestamp()+interval '2 minutes','failures',0),
    'infinity'::timestamptz)
  ON CONFLICT (kind,key) DO UPDATE SET
    value = (CASE WHEN existing.value->>'config'=p_config THEN existing.value
                   ELSE jsonb_build_object('config',p_config,'failures',0) END)
       || jsonb_build_object('lease',ticket,'lease_until',clock_timestamp()+interval '2 minutes',
         'next_at',clock_timestamp()+interval '2 minutes'),
    expires_at = 'infinity'::timestamptz, updated_at = clock_timestamp()
  WHERE (existing.value->>'lease_until')::timestamptz <= clock_timestamp()
    AND (existing.value->>'next_at')::timestamptz <= clock_timestamp()
  RETURNING (value->>'lease')::uuid INTO claimed;
  RETURN claimed;
END;
$$;

CREATE FUNCTION public.atlas_ingestion_finish(p_config text,p_ticket uuid,p_candidates jsonb,p_limited boolean,p_progress jsonb DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  n integer;
BEGIN
  IF p_config IS NULL OR p_config !~ '^[a-f0-9]{64}$' OR p_ticket IS NULL THEN RETURN false; END IF;
  -- SQL NULL denotes a failed sample, [] denotes successful empty.
  IF p_candidates IS NOT NULL THEN
    IF jsonb_typeof(p_candidates) <> 'array' OR p_limited IS NULL THEN RETURN false; END IF;
    IF p_progress IS NULL OR jsonb_typeof(p_progress)<>'object' THEN RETURN false; END IF;
    IF NOT (p_progress ?& ARRAY['anchor','head','cursor','pages','gap']) OR
       (p_progress-ARRAY['anchor','head','cursor','pages','gap'])<>'{}'::jsonb OR
       jsonb_typeof(p_progress->'gap')<>'boolean' OR jsonb_typeof(p_progress->'pages')<>'number' OR
       (p_progress->>'pages') !~ '^(0|[1-9][0-9]?)
    IF jsonb_array_length(p_candidates)>240 OR octet_length(p_candidates::text)>50000 THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_candidates) AS e(v)
      WHERE CASE WHEN jsonb_typeof(v) <> 'object' THEN true ELSE
        NOT (v ?& ARRAY['objectId','actorId','handle','statusId','observedAt'])
        OR (v - ARRAY['objectId','actorId','handle','statusId','observedAt']) <> '{}'::jsonb
        OR jsonb_typeof(v->'objectId') <> 'string' OR length(v->>'objectId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'actorId') <> 'string' OR length(v->>'actorId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'handle') <> 'string' OR length(v->>'handle') NOT BETWEEN 1 AND 320
        OR jsonb_typeof(v->'statusId') <> 'string' OR (v->>'statusId') !~ '^[A-Za-z0-9_-]{1,64}$'
        OR jsonb_typeof(v->'observedAt') <> 'string' OR length(v->>'observedAt') NOT BETWEEN 1 AND 32
      END) THEN RETURN false; END IF;
    IF (SELECT count(DISTINCT v->>'objectId') FROM jsonb_array_elements(p_candidates) AS e(v)) <> jsonb_array_length(p_candidates) THEN RETURN false; END IF;
  END IF;
  UPDATE public.atlas_lookup_cache
  SET value = (value - 'lease' - 'lease_until') ||
      CASE WHEN p_candidates IS NULL THEN
        jsonb_build_object('lease_until',clock_timestamp(),
          'failures',least(4,coalesce((value->>'failures')::integer,0)+1),
          'next_at',clock_timestamp()+make_interval(secs=>least(900,60*(2^least(4,coalesce((value->>'failures')::integer,0)+1))::integer)))
      ELSE jsonb_build_object('lease_until',clock_timestamp(),'next_at',clock_timestamp()+interval '1 minute',
          'failures',0,'candidates',p_candidates,'limited',p_limited,'progress',p_progress,'snapshot_until',clock_timestamp()+interval '5 minutes')
      END,
      updated_at = clock_timestamp()
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND value->>'lease'=p_ticket::text AND (value->>'lease_until')::timestamptz > clock_timestamp();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END;
$$;

CREATE FUNCTION public.atlas_ingestion_progress(p_config text,p_ticket uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $
  SELECT jsonb_build_object('candidates',coalesce(value->'candidates','[]'::jsonb),
    'limited',coalesce(value->'limited','false'::jsonb),
    'progress',coalesce(value->'progress','{"anchor":null,"head":null,"cursor":null,"pages":0,"gap":false}'::jsonb))
  FROM public.atlas_lookup_cache
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND value->>'lease'=p_ticket::text AND (value->>'lease_until')::timestamptz>statement_timestamp();
$;

CREATE FUNCTION public.atlas_ingestion_snapshot(p_config text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('candidates',value->'candidates','limited',value->'limited')
  FROM public.atlas_lookup_cache
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND p_config ~ '^[a-f0-9]{64}$' AND jsonb_typeof(value->'candidates')='array'
    AND (value->>'snapshot_until')::timestamptz > statement_timestamp();
$$;

REVOKE ALL ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) TO service_role;
COMMIT;
 OR (p_progress->>'pages')::integer>=60 OR
       (p_progress->'anchor'<>'null'::jsonb AND (jsonb_typeof(p_progress->'anchor')<>'string' OR (p_progress->>'anchor') !~ '^[A-Za-z0-9_-]{1,64}
    IF jsonb_array_length(p_candidates)>240 OR octet_length(p_candidates::text)>50000 THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_candidates) AS e(v)
      WHERE CASE WHEN jsonb_typeof(v) <> 'object' THEN true ELSE
        NOT (v ?& ARRAY['objectId','actorId','handle','statusId','observedAt'])
        OR (v - ARRAY['objectId','actorId','handle','statusId','observedAt']) <> '{}'::jsonb
        OR jsonb_typeof(v->'objectId') <> 'string' OR length(v->>'objectId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'actorId') <> 'string' OR length(v->>'actorId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'handle') <> 'string' OR length(v->>'handle') NOT BETWEEN 1 AND 320
        OR jsonb_typeof(v->'statusId') <> 'string' OR (v->>'statusId') !~ '^[A-Za-z0-9_-]{1,64}$'
        OR jsonb_typeof(v->'observedAt') <> 'string' OR length(v->>'observedAt') NOT BETWEEN 1 AND 32
      END) THEN RETURN false; END IF;
    IF (SELECT count(DISTINCT v->>'objectId') FROM jsonb_array_elements(p_candidates) AS e(v)) <> jsonb_array_length(p_candidates) THEN RETURN false; END IF;
  END IF;
  UPDATE public.atlas_lookup_cache
  SET value = (value - 'lease' - 'lease_until') ||
      CASE WHEN p_candidates IS NULL THEN
        jsonb_build_object('lease_until',clock_timestamp(),
          'failures',least(4,coalesce((value->>'failures')::integer,0)+1),
          'next_at',clock_timestamp()+make_interval(secs=>least(900,60*(2^least(4,coalesce((value->>'failures')::integer,0)+1))::integer)))
      ELSE jsonb_build_object('lease_until',clock_timestamp(),'next_at',clock_timestamp()+interval '1 minute',
          'failures',0,'candidates',p_candidates,'limited',p_limited,'snapshot_until',clock_timestamp()+interval '5 minutes')
      END,
      updated_at = clock_timestamp()
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND value->>'lease'=p_ticket::text AND (value->>'lease_until')::timestamptz > clock_timestamp();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END;
$$;

CREATE FUNCTION public.atlas_ingestion_snapshot(p_config text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('candidates',value->'candidates','limited',value->'limited')
  FROM public.atlas_lookup_cache
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND p_config ~ '^[a-f0-9]{64}$' AND jsonb_typeof(value->'candidates')='array'
    AND (value->>'snapshot_until')::timestamptz > statement_timestamp();
$$;

REVOKE ALL ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) TO service_role;
COMMIT;
)) OR
       (p_progress->'head'<>'null'::jsonb AND (jsonb_typeof(p_progress->'head')<>'string' OR (p_progress->>'head') !~ '^[A-Za-z0-9_-]{1,64}
    IF jsonb_array_length(p_candidates)>240 OR octet_length(p_candidates::text)>50000 THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_candidates) AS e(v)
      WHERE CASE WHEN jsonb_typeof(v) <> 'object' THEN true ELSE
        NOT (v ?& ARRAY['objectId','actorId','handle','statusId','observedAt'])
        OR (v - ARRAY['objectId','actorId','handle','statusId','observedAt']) <> '{}'::jsonb
        OR jsonb_typeof(v->'objectId') <> 'string' OR length(v->>'objectId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'actorId') <> 'string' OR length(v->>'actorId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'handle') <> 'string' OR length(v->>'handle') NOT BETWEEN 1 AND 320
        OR jsonb_typeof(v->'statusId') <> 'string' OR (v->>'statusId') !~ '^[A-Za-z0-9_-]{1,64}$'
        OR jsonb_typeof(v->'observedAt') <> 'string' OR length(v->>'observedAt') NOT BETWEEN 1 AND 32
      END) THEN RETURN false; END IF;
    IF (SELECT count(DISTINCT v->>'objectId') FROM jsonb_array_elements(p_candidates) AS e(v)) <> jsonb_array_length(p_candidates) THEN RETURN false; END IF;
  END IF;
  UPDATE public.atlas_lookup_cache
  SET value = (value - 'lease' - 'lease_until') ||
      CASE WHEN p_candidates IS NULL THEN
        jsonb_build_object('lease_until',clock_timestamp(),
          'failures',least(4,coalesce((value->>'failures')::integer,0)+1),
          'next_at',clock_timestamp()+make_interval(secs=>least(900,60*(2^least(4,coalesce((value->>'failures')::integer,0)+1))::integer)))
      ELSE jsonb_build_object('lease_until',clock_timestamp(),'next_at',clock_timestamp()+interval '1 minute',
          'failures',0,'candidates',p_candidates,'limited',p_limited,'snapshot_until',clock_timestamp()+interval '5 minutes')
      END,
      updated_at = clock_timestamp()
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND value->>'lease'=p_ticket::text AND (value->>'lease_until')::timestamptz > clock_timestamp();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END;
$$;

CREATE FUNCTION public.atlas_ingestion_snapshot(p_config text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('candidates',value->'candidates','limited',value->'limited')
  FROM public.atlas_lookup_cache
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND p_config ~ '^[a-f0-9]{64}$' AND jsonb_typeof(value->'candidates')='array'
    AND (value->>'snapshot_until')::timestamptz > statement_timestamp();
$$;

REVOKE ALL ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) TO service_role;
COMMIT;
)) OR
       (p_progress->'cursor'<>'null'::jsonb AND (jsonb_typeof(p_progress->'cursor')<>'string' OR length(p_progress->>'cursor') NOT BETWEEN 1 AND 512)) THEN RETURN false; END IF;
    IF (p_progress->'cursor'='null'::jsonb AND (p_progress->'head'<>'null'::jsonb OR (p_progress->>'pages')::integer<>0)) OR
       (p_progress->'cursor'<>'null'::jsonb AND (p_progress->'anchor'='null'::jsonb OR p_progress->'head'='null'::jsonb OR (p_progress->>'pages')::integer<1)) THEN RETURN false; END IF;
    IF jsonb_array_length(p_candidates)>240 OR octet_length(p_candidates::text)>50000 THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_candidates) AS e(v)
      WHERE CASE WHEN jsonb_typeof(v) <> 'object' THEN true ELSE
        NOT (v ?& ARRAY['objectId','actorId','handle','statusId','observedAt'])
        OR (v - ARRAY['objectId','actorId','handle','statusId','observedAt']) <> '{}'::jsonb
        OR jsonb_typeof(v->'objectId') <> 'string' OR length(v->>'objectId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'actorId') <> 'string' OR length(v->>'actorId') NOT BETWEEN 1 AND 2048
        OR jsonb_typeof(v->'handle') <> 'string' OR length(v->>'handle') NOT BETWEEN 1 AND 320
        OR jsonb_typeof(v->'statusId') <> 'string' OR (v->>'statusId') !~ '^[A-Za-z0-9_-]{1,64}$'
        OR jsonb_typeof(v->'observedAt') <> 'string' OR length(v->>'observedAt') NOT BETWEEN 1 AND 32
      END) THEN RETURN false; END IF;
    IF (SELECT count(DISTINCT v->>'objectId') FROM jsonb_array_elements(p_candidates) AS e(v)) <> jsonb_array_length(p_candidates) THEN RETURN false; END IF;
  END IF;
  UPDATE public.atlas_lookup_cache
  SET value = (value - 'lease' - 'lease_until') ||
      CASE WHEN p_candidates IS NULL THEN
        jsonb_build_object('lease_until',clock_timestamp(),
          'failures',least(4,coalesce((value->>'failures')::integer,0)+1),
          'next_at',clock_timestamp()+make_interval(secs=>least(900,60*(2^least(4,coalesce((value->>'failures')::integer,0)+1))::integer)))
      ELSE jsonb_build_object('lease_until',clock_timestamp(),'next_at',clock_timestamp()+interval '1 minute',
          'failures',0,'candidates',p_candidates,'limited',p_limited,'snapshot_until',clock_timestamp()+interval '5 minutes')
      END,
      updated_at = clock_timestamp()
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND value->>'lease'=p_ticket::text AND (value->>'lease_until')::timestamptz > clock_timestamp();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END;
$$;

CREATE FUNCTION public.atlas_ingestion_snapshot(p_config text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('candidates',value->'candidates','limited',value->'limited')
  FROM public.atlas_lookup_cache
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND p_config ~ '^[a-f0-9]{64}$' AND jsonb_typeof(value->'candidates')='array'
    AND (value->>'snapshot_until')::timestamptz > statement_timestamp();
$$;

REVOKE ALL ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_claim(text),public.atlas_ingestion_finish(text,uuid,jsonb,boolean,jsonb),public.atlas_ingestion_progress(text,uuid),public.atlas_ingestion_snapshot(text) TO service_role;
COMMIT;
