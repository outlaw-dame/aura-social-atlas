-- Atlas P0 #325: fail-closed, token-free private Realtime Broadcast hint.
--
-- This is a transport HINT, not a durable owner lease or authorization oracle.
-- The canonical indexed atlas_fedizen_grant_matches RPC remains mandatory
-- before releasing personally authorized content. A missing/delayed Broadcast
-- can NEVER authorize a session or stream.
--
-- Security review rejected Postgres Changes: DELETE events bypass RLS and
-- could expose owner IDs to unintended subscribers. Instead the canonical
-- grant writer sends one PRIVATE Broadcast inside its own SQL transaction.
-- No token-bearing table enters a publication. No signal-history table,
-- per-owner WebSocket, duplicated social authority or unbounded data scan.

DO $atlas$
BEGIN
  IF to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN
    RAISE EXCEPTION 'Atlas private Broadcast requires Supabase realtime.send';
  END IF;
  IF NOT (SELECT relrowsecurity
    FROM pg_catalog.pg_class
    WHERE oid = 'realtime.messages'::regclass) THEN
    RAISE EXCEPTION 'Atlas private Broadcast requires Realtime messages RLS';
  END IF;
END;
$atlas$;

-- Defense-in-depth: even if a future policy allows regular users to join
-- other private topics, the owner-grant topic remains service-role only.
-- service_role BYPASSRLS continues to allow the Nitro server subscribers.
CREATE POLICY atlas_restrict_owner_grant_broadcast
ON realtime.messages
AS RESTRICTIVE
FOR SELECT TO anon, authenticated
USING (
  topic IS DISTINCT FROM 'atlas-server-owner-grant-changes'
  AND topic IS DISTINCT FROM 'realtime:atlas-server-owner-grant-changes'
);

-- Minimal privileged surface: SECURITY INVOKER, static topic and event,
-- fully qualified function names, empty search path. Only the canonical
-- Fedizen writer's prior database privileges can run this trigger.
CREATE FUNCTION public.atlas_live_owner_grant_broadcast()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = ''
AS $atlas$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- OLD cache_generation is the consent being withdrawn, not new consent.
    PERFORM realtime.send(
      pg_catalog.jsonb_build_object(
        'owner_id', OLD.user_id::text,
        'previous_generation', OLD.cache_generation::text
      ),
      'retire', 'atlas-server-owner-grant-changes', true
    );
  ELSIF TG_OP = 'UPDATE' AND (
      OLD.cache_generation IS DISTINCT FROM NEW.cache_generation
      OR OLD.access_token IS DISTINCT FROM NEW.access_token
  ) THEN
    PERFORM realtime.send(
      pg_catalog.jsonb_build_object(
        'owner_id', OLD.user_id::text,
        'previous_generation', OLD.cache_generation::text
      ),
      'retire', 'atlas-server-owner-grant-changes', true
    );
  END IF;
  RETURN NULL; -- AFTER row trigger; does not change canonical grant data
END;
$atlas$;

REVOKE ALL ON FUNCTION public.atlas_live_owner_grant_broadcast()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_live_owner_grant_broadcast()
  TO service_role;

-- The Broadcast insert is part of the SAME database transaction as
-- rotation/withdrawal; an error rolls back the grant change, not just the
-- signal. Delivery over Realtime still occurs asynchronously after commit.
-- Never broadcast on INSERT: no previously issued consent is being retired.
CREATE TRIGGER atlas_live_owner_grant_broadcast_change
AFTER UPDATE OF access_token, cache_generation OR DELETE
ON public.fedizen_connections
FOR EACH ROW EXECUTE FUNCTION public.atlas_live_owner_grant_broadcast();
