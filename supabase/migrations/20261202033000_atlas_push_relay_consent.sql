-- #325: generation-bound push relay, with local transactional enrollment/withdrawal.
-- Legacy subscriptions have no provable grant generation. Never silently
-- bind or delete them. This migration requires empty push storage; if it is
-- nonempty, stop and arrange a separately reviewed retirement/re-enrollment.
-- Apply only after reviewed migration acceptance and coordinated web rollout.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE public.fedizen_connections IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.atlas_push_relays, public.atlas_push_devices IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atlas_push_devices)
    OR EXISTS (SELECT 1 FROM public.atlas_push_relays) THEN
    RAISE EXCEPTION 'ATLAS_PUSH_LEGACY_STATE_REQUIRES_REVIEW';
  END IF;
END;
$guard$;
ALTER TABLE public.fedizen_connections
  ADD CONSTRAINT atlas_push_grant_owner_generation_unique UNIQUE (user_id, cache_generation);
ALTER TABLE public.atlas_push_relays
  ADD COLUMN grant_generation uuid NOT NULL,
  ADD COLUMN grant_sha256 text NOT NULL CHECK (grant_sha256 ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT atlas_push_relay_owner_id_unique UNIQUE (user_id, relay_id),
  ADD CONSTRAINT atlas_push_relay_grant_fk FOREIGN KEY (user_id, grant_generation)
    REFERENCES public.fedizen_connections(user_id, cache_generation)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.atlas_push_devices
  ADD COLUMN relay_id text NOT NULL,
  ADD COLUMN enrollment_id uuid NOT NULL,
  ADD COLUMN ready boolean NOT NULL DEFAULT false,
  ADD COLUMN reserved_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT atlas_push_device_relay_fk FOREIGN KEY (user_id, relay_id)
    REFERENCES public.atlas_push_relays(user_id, relay_id) ON DELETE CASCADE;

-- Existing grant-generation rotation runs BEFORE UPDATE. AFTER observes its
-- final value, and the owning grant row serializes reserve/finalize with revoke.
-- DELETE uses the foreign-key cascade, including restricted auth-admin account
-- deletion; no invoker trigger needs push-table permission on that path.
-- The deferred generation FK allows AFTER UPDATE to retire rather than rebind.
CREATE FUNCTION public.atlas_push_retire_grant()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $fn$
BEGIN
  IF NEW.cache_generation IS DISTINCT FROM OLD.cache_generation
     OR NEW.access_token IS DISTINCT FROM OLD.access_token THEN
    DELETE FROM public.atlas_push_relays WHERE user_id = OLD.user_id;
  END IF;
  RETURN NULL;
END;
$fn$;
CREATE TRIGGER atlas_push_retire_grant
AFTER UPDATE ON public.fedizen_connections
FOR EACH ROW EXECUTE FUNCTION public.atlas_push_retire_grant();

-- All writers lock grant first, then relay. No transaction spans provider I/O.
CREATE FUNCTION public.atlas_push_reserve(
  p_user_id uuid, p_generation uuid, p_hash text, p_candidate jsonb, p_device jsonb, p_enrollment uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $fn$
DECLARE current_relay public.atlas_push_relays%ROWTYPE;
  affected integer;
BEGIN
  PERFORM 1 FROM public.fedizen_connections
    WHERE user_id = p_user_id FOR UPDATE;
  IF NOT public.atlas_fedizen_grant_matches(p_user_id,p_hash,p_generation) THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.atlas_push_relays
    (user_id,relay_id,sealed_private,iv,public_key,auth_secret,grant_generation,grant_sha256)
    VALUES (p_user_id,p_candidate->>'relay_id',p_candidate->>'sealed_private',
      p_candidate->>'iv',p_candidate->>'public_key',p_candidate->>'auth_secret',p_generation,p_hash)
    ON CONFLICT (user_id) DO NOTHING;
  SELECT * INTO current_relay FROM public.atlas_push_relays WHERE user_id = p_user_id FOR UPDATE;
  IF current_relay.grant_generation IS DISTINCT FROM p_generation
     OR current_relay.grant_sha256 IS DISTINCT FROM p_hash THEN RETURN NULL; END IF;
  -- Expired incomplete enrollments cannot consume slots indefinitely.
  DELETE FROM public.atlas_push_devices WHERE user_id = p_user_id AND NOT ready
    AND reserved_at < pg_catalog.now() - interval '10 minutes';
  IF NOT EXISTS (SELECT 1 FROM public.atlas_push_devices WHERE user_id = p_user_id
    AND relay_id = current_relay.relay_id AND endpoint = p_device->>'endpoint')
    AND (SELECT count(*) FROM public.atlas_push_devices WHERE user_id = p_user_id) >= 20
    THEN RETURN NULL; END IF;
  INSERT INTO public.atlas_push_devices(user_id,relay_id,endpoint,p256dh,auth,enrollment_id,ready)
    VALUES(p_user_id,current_relay.relay_id,p_device->>'endpoint',p_device->>'p256dh',p_device->>'auth',p_enrollment,false)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
      enrollment_id = EXCLUDED.enrollment_id, ready = false, reserved_at = pg_catalog.now()
    WHERE atlas_push_devices.user_id = p_user_id AND atlas_push_devices.relay_id = current_relay.relay_id;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN RETURN NULL; END IF;
  RETURN pg_catalog.to_jsonb(current_relay);
END;
$fn$;

-- A delayed provider response can only finish the exact still-current relay.
-- Endpoint conflict never reassigns an endpoint from another owner.
CREATE FUNCTION public.atlas_push_finish(
  p_user_id uuid, p_generation uuid, p_hash text, p_relay_id text,
  p_server_key text, p_alerts jsonb, p_policy text, p_device jsonb, p_enrollment uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $fn$
DECLARE affected integer;
BEGIN
  PERFORM 1 FROM public.fedizen_connections WHERE user_id = p_user_id FOR UPDATE;
  IF NOT public.atlas_fedizen_grant_matches(p_user_id,p_hash,p_generation) THEN RETURN false; END IF;
  PERFORM 1 FROM public.atlas_push_relays WHERE user_id = p_user_id AND relay_id = p_relay_id
    AND grant_generation = p_generation AND grant_sha256 = p_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_device IS NOT NULL AND p_device <> 'null'::jsonb THEN
    UPDATE public.atlas_push_devices SET ready = true
      WHERE user_id = p_user_id AND relay_id = p_relay_id AND endpoint = p_device->>'endpoint'
        AND p256dh = p_device->>'p256dh' AND auth = p_device->>'auth'
        AND enrollment_id = p_enrollment AND NOT ready;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 1 THEN RETURN false; END IF;
  END IF;
  UPDATE public.atlas_push_relays SET server_key = p_server_key, alerts = p_alerts, policy = p_policy
    WHERE user_id = p_user_id AND relay_id = p_relay_id;
  RETURN true;
END;
$fn$;

CREATE FUNCTION public.atlas_push_remove(p_user_id uuid,p_endpoint text,
  p_expected_relay text DEFAULT NULL,p_expected_enrollment uuid DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $fn$
DECLARE current_id text;
BEGIN
  PERFORM 1 FROM public.fedizen_connections WHERE user_id = p_user_id FOR UPDATE;
  SELECT relay_id INTO current_id FROM public.atlas_push_relays WHERE user_id = p_user_id FOR UPDATE;
  IF current_id IS NULL THEN RETURN true; END IF;
  -- The asynchronous Gone path is an exact CAS, unlike explicit owner removal.
  IF (p_expected_relay IS NULL) <> (p_expected_enrollment IS NULL) THEN RETURN false; END IF;
  IF p_expected_relay IS NOT NULL AND (p_endpoint IS NULL OR current_id <> p_expected_relay) THEN RETURN false; END IF;
  DELETE FROM public.atlas_push_devices WHERE user_id = p_user_id AND relay_id = current_id
    AND (p_endpoint IS NULL OR endpoint = p_endpoint)
    AND (p_expected_enrollment IS NULL OR enrollment_id = p_expected_enrollment);
  IF NOT EXISTS (SELECT 1 FROM public.atlas_push_devices WHERE user_id = p_user_id AND relay_id = current_id) THEN
    DELETE FROM public.atlas_push_relays WHERE user_id = p_user_id AND relay_id = current_id;
  END IF;
  RETURN true;
END;
$fn$;

-- Single owner-keyed query returns only currently eligible device IDs.
-- The caller must compare the snapshot's device keys as well (no stale refresh).
CREATE FUNCTION public.atlas_push_current_devices(
  p_user_id uuid,p_relay_id text,p_generation uuid,p_hash text
) RETURNS TABLE(id uuid,endpoint text,p256dh text,auth text,enrollment_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
  SELECT d.id,d.endpoint,d.p256dh,d.auth,d.enrollment_id FROM public.atlas_push_devices d
  JOIN public.atlas_push_relays r ON r.user_id = d.user_id AND r.relay_id = d.relay_id
  WHERE r.user_id = p_user_id AND r.relay_id = p_relay_id AND r.grant_generation = p_generation
    AND r.grant_sha256 = p_hash AND r.server_key IS NOT NULL AND d.ready
    AND public.atlas_fedizen_grant_matches(p_user_id,p_hash,p_generation)
  LIMIT 20;
$fn$;
REVOKE ALL ON FUNCTION public.atlas_push_retire_grant() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.atlas_push_reserve(uuid,uuid,text,jsonb,jsonb,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.atlas_push_finish(uuid,uuid,text,text,text,jsonb,text,jsonb,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.atlas_push_remove(uuid,text,text,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.atlas_push_current_devices(uuid,text,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_push_retire_grant() TO service_role;
GRANT EXECUTE ON FUNCTION public.atlas_push_reserve(uuid,uuid,text,jsonb,jsonb,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.atlas_push_finish(uuid,uuid,text,text,text,jsonb,text,jsonb,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.atlas_push_remove(uuid,text,text,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.atlas_push_current_devices(uuid,text,uuid,text) TO service_role;
CREATE FUNCTION public.atlas_push_current_relay(
  p_user_id uuid,p_relay_id text,p_generation uuid,p_hash text,p_enrollment uuid DEFAULT NULL
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
  SELECT EXISTS (SELECT 1 FROM public.atlas_push_relays r
    WHERE r.user_id = p_user_id AND r.relay_id = p_relay_id AND r.grant_generation = p_generation
      AND r.grant_sha256 = p_hash AND public.atlas_fedizen_grant_matches(p_user_id,p_hash,p_generation)
      AND (p_enrollment IS NULL OR EXISTS (SELECT 1 FROM public.atlas_push_devices d
        WHERE d.user_id = p_user_id AND d.relay_id = p_relay_id AND d.enrollment_id = p_enrollment)));
$fn$;
REVOKE ALL ON FUNCTION public.atlas_push_current_relay(uuid,text,uuid,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_push_current_relay(uuid,text,uuid,text,uuid) TO service_role;
COMMIT;
