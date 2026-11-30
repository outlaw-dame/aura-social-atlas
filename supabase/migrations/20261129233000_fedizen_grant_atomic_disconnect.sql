-- Atlas-only auth control-plane migration. Apply to each Atlas Supabase
-- project BEFORE deploying the caller; no Fedizen social state is stored.
--
-- A delayed disconnect must never delete a new bearer for the same owner.
-- DO NOT compare access_token with a PostgREST .eq() filter: this places the
-- bearer in a URL query string, which infrastructure may log.
--
-- POST /rpc/atlas_disconnect_fedizen_grant sends only an irreversible
-- SHA-256 fingerprint in its JSON body. The SQL delete is atomic; a false
-- result is a conflict, not a successful disconnect.
CREATE OR REPLACE FUNCTION public.atlas_disconnect_fedizen_grant(
  p_user_id uuid,
  p_grant_sha256 text
) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $atlas$
  WITH removed AS (
    DELETE FROM public.fedizen_connections
    WHERE user_id = p_user_id
      AND pg_catalog.length(p_grant_sha256) = 64
      AND p_grant_sha256 ~ '^[0-9a-f]{64}$'
      AND pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(access_token, 'UTF8')),
        'hex'
      ) = p_grant_sha256
    RETURNING 1
  )
  SELECT EXISTS(SELECT 1 FROM removed);
$atlas$;

-- Functions are executable by PUBLIC by default. This endpoint must
-- remain callable only by Atlas's server-side service role. SECURITY
-- INVOKER means no privileged SECURITY DEFINER bypass is introduced.
REVOKE ALL ON FUNCTION public.atlas_disconnect_fedizen_grant(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_disconnect_fedizen_grant(uuid, text)
  TO service_role;
