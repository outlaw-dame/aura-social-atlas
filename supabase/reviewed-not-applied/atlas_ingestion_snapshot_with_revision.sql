-- Candidate only. Requires the committed snapshot/revision and journal RPCs.
-- The returned membership and revision are read in one PostgreSQL statement,
-- never inferred from the larger indexed discovery membership.
BEGIN;
CREATE FUNCTION public.atlas_ingestion_snapshot_with_revision(p_config text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT jsonb_build_object(
    'revision',public.atlas_ingestion_revision(p_config),
    'expiresAt',floor(extract(epoch from (value->>'snapshot_until')::timestamptz)*1000)::bigint,
    'candidates',value->'candidates','limited',value->'limited')
  FROM public.atlas_lookup_cache
  WHERE kind='ingestion' AND key='fedizen:v2' AND value->>'config'=p_config
    AND p_config ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(value->'candidates')='array'
    AND (value->>'snapshot_until')::timestamptz>statement_timestamp()
$$;
REVOKE ALL ON FUNCTION public.atlas_ingestion_snapshot_with_revision(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_snapshot_with_revision(text) TO service_role;
COMMIT;
