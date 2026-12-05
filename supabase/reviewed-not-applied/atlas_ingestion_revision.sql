-- Quarantined candidate; apply after verified v2 snapshot SQL.
BEGIN;
CREATE FUNCTION public.atlas_ingestion_revision(p_config text)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT encode(sha256(convert_to(p_config||':'||(value->>'snapshot_until'),'UTF8')),'hex')
 FROM public.atlas_lookup_cache
 WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
   AND p_config ~ '^[a-f0-9]{64}$'
   AND (value->>'snapshot_until')::timestamptz>statement_timestamp()
   AND jsonb_typeof(value->'candidates')='array'
$$;
REVOKE ALL ON FUNCTION public.atlas_ingestion_revision(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_revision(text) TO service_role;
COMMIT;
