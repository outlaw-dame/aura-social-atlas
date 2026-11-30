-- Run only against the disposable GitHub Actions PostgreSQL test database.
-- The migration under test is applied immediately before this fixture.
DO $$
DECLARE
  uid uuid := '123e4567-e89b-42d3-a456-426614174000';
  initial uuid;
  same uuid;
  changed_scope uuid;
  changed_bearer uuid;
  changed_handle uuid;
  renewed_nonce uuid;
BEGIN
  INSERT INTO public.fedizen_connections (user_id, access_token, scope, account_handle)
  VALUES (uid, 'synthetic-bearer-1', 'read', 'reader@fedizen.net');
  SELECT cache_generation INTO initial FROM public.fedizen_connections WHERE user_id = uid;
  IF initial IS NULL THEN RAISE EXCEPTION 'inserted row missing random generation'; END IF;

  UPDATE public.fedizen_connections SET account_handle = 'reader@fedizen.net' WHERE user_id = uid;
  SELECT cache_generation INTO same FROM public.fedizen_connections WHERE user_id = uid;
  IF same IS DISTINCT FROM initial THEN
    RAISE EXCEPTION 'unchanged credential metadata must not spuriously rotate';
  END IF;

  UPDATE public.fedizen_connections SET scope = 'read write' WHERE user_id = uid;
  SELECT cache_generation INTO changed_scope FROM public.fedizen_connections WHERE user_id = uid;
  IF changed_scope IS NULL OR changed_scope = initial THEN
    RAISE EXCEPTION 'scope replacement failed to rotate grant generation';
  END IF;

  UPDATE public.fedizen_connections SET access_token = 'synthetic-bearer-2' WHERE user_id = uid;
  SELECT cache_generation INTO changed_bearer FROM public.fedizen_connections WHERE user_id = uid;
  IF changed_bearer IS NULL OR changed_bearer = changed_scope THEN
    RAISE EXCEPTION 'bearer replacement failed to rotate grant generation';
  END IF;

  UPDATE public.fedizen_connections SET account_handle = 'other@fedizen.net' WHERE user_id = uid;
  SELECT cache_generation INTO changed_handle FROM public.fedizen_connections WHERE user_id = uid;
  IF changed_handle IS NULL OR changed_handle = changed_bearer THEN
    RAISE EXCEPTION 'account replacement failed to rotate grant generation';
  END IF;

  UPDATE public.fedizen_connections SET cache_generation = gen_random_uuid() WHERE user_id = uid;
  SELECT cache_generation INTO renewed_nonce FROM public.fedizen_connections WHERE user_id = uid;
  IF renewed_nonce IS NULL OR renewed_nonce = changed_handle THEN
    RAISE EXCEPTION 'same-handle renewed consent failed explicit generation rotation';
  END IF;
  RAISE NOTICE 'PASS: OAuth cache generation is unique, rotates on sensitive changes and supports same-handle renewed consent';
END
$$;
