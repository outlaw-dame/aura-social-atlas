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

-- Private Broadcast authorization can allow a client to join with
-- EITHER SELECT or INSERT permission. Restrict both: a future broad INSERT
-- policy for another feature must never let a browser join this server-only
-- channel or forge a retirement event (availability/privacy DoS).
CREATE POLICY atlas_restrict_owner_grant_broadcast_send
ON realtime.messages
AS RESTRICTIVE
FOR INSERT TO anon, authenticated
WITH CHECK (
  topic IS DISTINCT FROM 'atlas-server-owner-grant-changes'
  AND topic IS DISTINCT FROM 'realtime:atlas-server-owner-grant-changes'
);

-- Bounded SECURITY DEFINER exception: Supabase's supabase_auth_admin role
-- deletes auth.users without Realtime schema USAGE. Its FK cascade must NOT
-- fail because this optional signal trigger executes under that restricted
-- caller. Running as the explicitly pinned 'postgres' owner allows that
-- cascade to proceed. The trigger has NO arguments, NO dynamic SQL, an empty
-- search_path, fixed private topic and only two UUID fields from the
-- already-owned canonical grant row. Trigger functions cannot be invoked as
-- ordinary public RPCs; EXECUTE is revoked from all browser-facing roles.
CREATE FUNCTION public.atlas_live_owner_grant_broadcast()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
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

-- Do not inherit an arbitrary deployer's owner: the implementation requires
-- Supabase's trusted postgres role for account-deletion FK cascade safety.
ALTER FUNCTION public.atlas_live_owner_grant_broadcast()
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.atlas_live_owner_grant_broadcast()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_live_owner_grant_broadcast()
  TO service_role;

-- When realtime.send successfully inserts, its message participates in the
-- SAME database transaction as the grant change and cannot commit earlier.
-- Actual Supabase realtime.send CATCHES insert errors and issues
-- WarnSendingBroadcastMessage rather than aborting the grant transaction
-- (e.g. when today's managed Realtime partition has not been created).
-- Therefore a committed grant change can lack its Broadcast hint. This is
-- intentional best-effort acceleration: mandatory canonical SQL witnesses
-- remain authoritative even if the hint is missing/delayed/dropped.
-- Supabase also appends a generated 'id' to the message payload.
-- Never broadcast on INSERT: no previously issued consent is being retired.
CREATE TRIGGER atlas_live_owner_grant_broadcast_change
AFTER UPDATE OF access_token, cache_generation OR DELETE
ON public.fedizen_connections
FOR EACH ROW EXECUTE FUNCTION public.atlas_live_owner_grant_broadcast();
