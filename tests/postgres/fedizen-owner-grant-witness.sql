-- Run against a DISPOSABLE CI PostgreSQL database ONLY.
-- The existing device-cache migration must have created cache_generation.
-- Canonical grant comparison uses the PRIMARY KEY user_id and one row.
BEGIN;
DO $roles$
BEGIN
  IF has_function_privilege('anon','public.atlas_fedizen_grant_matches(uuid,text,uuid)','EXECUTE') OR
     has_function_privilege('authenticated','public.atlas_fedizen_grant_matches(uuid,text,uuid)','EXECUTE') OR
     NOT has_function_privilege('service_role','public.atlas_fedizen_grant_matches(uuid,text,uuid)','EXECUTE')
  THEN RAISE EXCEPTION 'unsafe owner witness function grants'; END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.atlas_fedizen_grant_matches(uuid,text,uuid)'::regprocedure)
  THEN RAISE EXCEPTION 'owner witness must not be SECURITY DEFINER'; END IF;
END $roles$;

DELETE FROM public.fedizen_connections;
INSERT INTO public.fedizen_connections (user_id,access_token,scope,account_handle,cache_generation)
VALUES
('00000000-0000-4000-8000-000000000001', 'dummy-test-token-owner-a', 'read', 'alice', '00000000-0000-4000-8000-000000000011'),
('00000000-0000-4000-8000-000000000002', 'dummy-test-token-owner-b', 'read', 'bob', '00000000-0000-4000-8000-000000000022');

DO $witness$
DECLARE
 a uuid := '00000000-0000-4000-8000-000000000001';
 b uuid := '00000000-0000-4000-8000-000000000002';
 ga uuid := '00000000-0000-4000-8000-000000000011';
 gb uuid := '00000000-0000-4000-8000-000000000022';
 ha text := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('dummy-test-token-owner-a','UTF8')),'hex');
 hb text := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('dummy-test-token-owner-b','UTF8')),'hex');
BEGIN
 IF NOT public.atlas_fedizen_grant_matches(a,ha,ga) THEN RAISE EXCEPTION 'owner A should be current'; END IF;
 IF NOT public.atlas_fedizen_grant_matches(b,hb,gb) THEN RAISE EXCEPTION 'owner B should be current'; END IF;
 IF public.atlas_fedizen_grant_matches(b,ha,ga) THEN RAISE EXCEPTION 'wrong owner can reuse A'; END IF;
 IF public.atlas_fedizen_grant_matches(a,hb,ga) THEN RAISE EXCEPTION 'wrong bearer can reuse B'; END IF;
 IF public.atlas_fedizen_grant_matches(a,ha,gb) THEN RAISE EXCEPTION 'wrong generation can reuse A'; END IF;
 IF public.atlas_fedizen_grant_matches(a,'short',ga) THEN RAISE EXCEPTION 'bad fingerprint passed'; END IF;
 IF public.atlas_fedizen_grant_matches(a,upper(ha),ga) THEN RAISE EXCEPTION 'uppercase fingerprint passed'; END IF;
 UPDATE public.fedizen_connections SET cache_generation='00000000-0000-4000-8000-000000000033' WHERE user_id=a;
 IF public.atlas_fedizen_grant_matches(a,ha,ga) THEN RAISE EXCEPTION 'same bearer reconsent accepted old generation'; END IF;
 IF NOT public.atlas_fedizen_grant_matches(a,ha,'00000000-0000-4000-8000-000000000033') THEN
   RAISE EXCEPTION 'new consent generation should be current'; END IF;
 DELETE FROM public.fedizen_connections WHERE user_id=a;
 IF public.atlas_fedizen_grant_matches(a,ha,'00000000-0000-4000-8000-000000000033') THEN
   RAISE EXCEPTION 'disconnected grant still current'; END IF;
 IF NOT public.atlas_fedizen_grant_matches(b,hb,gb) THEN
   RAISE EXCEPTION 'other owner unexpectedly invalidated'; END IF;
 RAISE NOTICE 'PASS: service-only owner witness, no cross-owner lookup, reconsent and disconnect CAS';
END $witness$;
ROLLBACK;
