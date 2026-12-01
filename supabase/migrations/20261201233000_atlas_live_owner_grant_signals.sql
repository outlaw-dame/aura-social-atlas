-- Atlas P0 #325: token-free committed grant-change signal for Railway replicas.
-- This is only a best-effort fast invalidation hint. No recipient may treat
-- a notification (or lack of one) as consent. Existing service-only canonical
-- SQL owner/grant witness remains authoritative before private publication.
--
-- Exactly ONE signal row per actively connected owner; ON DELETE CASCADE
-- removes it at the same commit that withdraws the canonical grant. It has
-- no OAuth token, bearer hash, private post, client metadata, or social data.
--
-- The composite PRIMARY KEY makes the *old* consent generation available
-- with UPDATE/DELETE events even when Realtime only transmits old PK fields.
-- A UNIQUE owner_id key makes writes bounded (one row per connected owner).
CREATE TABLE public.atlas_live_owner_grant_signals (
  owner_id uuid NOT NULL REFERENCES public.fedizen_connections(user_id)
    ON DELETE CASCADE,
  consent_generation uuid NOT NULL,
  event_nonce uuid NOT NULL DEFAULT gen_random_uuid(),
  CONSTRAINT atlas_live_owner_grant_signals_pkey
    PRIMARY KEY (owner_id, consent_generation),
  CONSTRAINT atlas_live_owner_grant_signals_one_owner UNIQUE (owner_id)
);

ALTER TABLE public.atlas_live_owner_grant_signals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.atlas_live_owner_grant_signals
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.atlas_live_owner_grant_signals
  TO service_role;

-- SECURITY INVOKER: the canonical writer must have an authorized service
-- role. No new SECURITY DEFINER entry point or client-callable RPC is added.
CREATE FUNCTION public.atlas_live_owner_grant_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = ''
AS $atlas$
BEGIN
  IF TG_OP = 'INSERT'
    OR OLD.cache_generation IS DISTINCT FROM NEW.cache_generation
    OR OLD.access_token IS DISTINCT FROM NEW.access_token THEN
    INSERT INTO public.atlas_live_owner_grant_signals
      (owner_id, consent_generation, event_nonce)
    VALUES (NEW.user_id, NEW.cache_generation, pg_catalog.gen_random_uuid())
    ON CONFLICT (owner_id) DO UPDATE
      SET consent_generation = EXCLUDED.consent_generation,
          event_nonce = EXCLUDED.event_nonce;
  END IF;
  RETURN NEW;
END;
$atlas$;
REVOKE ALL ON FUNCTION public.atlas_live_owner_grant_changed()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_live_owner_grant_changed()
  TO service_role;

-- AFTER trigger executes inside the canonical connection transaction.
-- A failed signal write fails the grant mutation; no successful consent
-- change can silently omit its associated signal row after installation.
CREATE TRIGGER atlas_live_owner_grant_signal_change
AFTER INSERT OR UPDATE OF access_token, cache_generation
ON public.fedizen_connections
FOR EACH ROW EXECUTE FUNCTION public.atlas_live_owner_grant_changed();

-- Backfill exactly one row per currently connected owner, without scanning
-- any other private account tables or emitting historic token details.
INSERT INTO public.atlas_live_owner_grant_signals
  (owner_id, consent_generation)
SELECT user_id, cache_generation FROM public.fedizen_connections
ON CONFLICT (owner_id) DO UPDATE
SET consent_generation = EXCLUDED.consent_generation,
    event_nonce = pg_catalog.gen_random_uuid();

-- Supabase Postgres Changes uses a publication, not logical decode of the
-- token-bearing fedizen_connections. Publish ONLY this safe, token-free table.
-- No automatic browser grants: the table has RLS and no public policy.
ALTER PUBLICATION supabase_realtime
  ADD TABLE public.atlas_live_owner_grant_signals;
