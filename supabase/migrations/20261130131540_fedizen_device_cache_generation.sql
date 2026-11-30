-- Atlas device feed cache grant-generation witness.
-- A display handle is NOT a stable authorization identity. A new OAuth grant,
-- including to the same Fedizen account with the same scopes, must rotate a
-- random opaque version before any browser may hydrate prior private pages.
--
-- No bearer, token hash, client secret or permission detail leaves this table.
-- Existing application paths tolerate this migration being pending by
-- disabling device cache hydration rather than disabling ordinary Fedizen use.
ALTER TABLE public.fedizen_connections
  ADD COLUMN IF NOT EXISTS cache_generation uuid NOT NULL DEFAULT gen_random_uuid();

-- Ensure direct provider-side edits of bearer/scope/owner also revoke old
-- browser snapshots. Normal reconnect explicitly generates a new version
-- even when an OAuth server reissues the same bearer and scopes.
CREATE OR REPLACE FUNCTION public.atlas_rotate_fedizen_device_cache_generation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.access_token IS DISTINCT FROM OLD.access_token
     OR NEW.scope IS DISTINCT FROM OLD.scope
     OR NEW.account_handle IS DISTINCT FROM OLD.account_handle THEN
    NEW.cache_generation := gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_rotate_fedizen_device_cache_generation() FROM PUBLIC;
DROP TRIGGER IF EXISTS atlas_fedizen_device_cache_generation ON public.fedizen_connections;
CREATE TRIGGER atlas_fedizen_device_cache_generation
BEFORE UPDATE ON public.fedizen_connections
FOR EACH ROW
EXECUTE FUNCTION public.atlas_rotate_fedizen_device_cache_generation();

-- The table keeps its existing RLS. Application server reads use the
-- service-role connection exclusively; no new grant to authenticated/anon.
