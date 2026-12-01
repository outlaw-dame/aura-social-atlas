-- Exact owner/grant publication fence for multi-process Atlas batches.
-- Requires the previously applied fedizen_connections.cache_generation UUID.
-- This checks ONE owner-keyed row, not all users, and returns no bearer.
-- Atlas must not treat a true result as a long-lived lease: another worker
-- can still revoke after this point-in-time statement. See issue #325.
CREATE OR REPLACE FUNCTION public.atlas_fedizen_grant_matches(
  p_user_id uuid,
  p_grant_sha256 text,
  p_generation uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $atlas$
  SELECT EXISTS (
    SELECT 1
    FROM public.fedizen_connections
    WHERE user_id = p_user_id
      AND cache_generation = p_generation
      AND pg_catalog.length(p_grant_sha256) = 64
      AND p_grant_sha256 ~ '^[0-9a-f]{64}$'
      AND pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(access_token, 'UTF8')),
        'hex'
      ) = p_grant_sha256
  );
$atlas$;

REVOKE ALL ON FUNCTION public.atlas_fedizen_grant_matches(uuid,text,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_fedizen_grant_matches(uuid,text,uuid)
  TO service_role;
