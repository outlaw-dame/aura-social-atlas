-- P0 #325: a stale disconnect MUST NOT delete a newly consented grant,
-- even when an OAuth issuer reissues the identical access_token.
-- Execute on the Atlas CONTROL-PLANE Supabase database, not on Fedizen.
-- Apply before deploying the v2 caller. Deliberately retain the legacy RPC
-- only until every caller has migrated; do not enable cross-replica rollout
-- based solely on this migration.
ALTER TABLE public.fedizen_connections
  ADD COLUMN IF NOT EXISTS cache_generation uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid();

-- Every successful OAuth reconnect uses UPSERT and therefore UPDATE for the
-- existing owner. Rotate even if bearer, handle and scope are unchanged.
-- Same-value updates are intentionally conservative: they revoke stale
-- device/feed consent generations rather than preserving ambiguous authority.
CREATE OR REPLACE FUNCTION public.atlas_rotate_fedizen_device_cache_generation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $rotate$
BEGIN
  NEW.cache_generation := pg_catalog.gen_random_uuid();
  RETURN NEW;
END;
$rotate$;
REVOKE ALL ON FUNCTION public.atlas_rotate_fedizen_device_cache_generation()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_rotate_fedizen_device_cache_generation()
  TO service_role;
DROP TRIGGER IF EXISTS atlas_fedizen_device_cache_generation ON public.fedizen_connections;
CREATE TRIGGER atlas_fedizen_device_cache_generation
BEFORE UPDATE ON public.fedizen_connections
FOR EACH ROW EXECUTE FUNCTION public.atlas_rotate_fedizen_device_cache_generation();

-- Versioned SQL CAS: a previously captured bearer AND consent generation
-- must still be the canonical owner row at the instant DELETE acquires it.
-- A new consent with the SAME bearer rotates cache_generation on UPDATE.
-- The raw bearer is never placed in PostgREST URL filters or response bodies.
CREATE OR REPLACE FUNCTION public.atlas_disconnect_fedizen_grant_generation(
  p_user_id uuid,
  p_grant_sha256 text,
  p_generation uuid
) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $disconnect$
  WITH removed AS (
    DELETE FROM public.fedizen_connections
     WHERE user_id = p_user_id
       AND cache_generation = p_generation
       AND pg_catalog.length(p_grant_sha256) = 64
       AND p_grant_sha256 ~ '^[0-9a-f]{64}$'
       AND pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to(access_token, 'UTF8')), 'hex'
       ) = p_grant_sha256
     RETURNING 1
  )
  SELECT EXISTS(SELECT 1 FROM removed);
$disconnect$;
REVOKE ALL ON FUNCTION public.atlas_disconnect_fedizen_grant_generation(uuid,text,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_disconnect_fedizen_grant_generation(uuid,text,uuid)
  TO service_role;