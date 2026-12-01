/**
 * P0: dispose-only real PostgreSQL regression for identical-bearer reconnect.
 * A stale disconnect must NOT delete a fresh consent even if OAuth issued the
 * exact same bearer. Uses two INDEPENDENT SQL sessions; no real Fedizen API.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { safeDisposablePostgresUrl } from './disposable-postgres-url.mjs';

const url = process.env['ATLAS_MIGRATION_TEST_DATABASE_URL'];
if (!safeDisposablePostgresUrl(url))
  throw new Error('Requires disposable local atlas_migration_test database');
const writer = postgres(url, { max: 1, prepare: false });
const otherSession = postgres(url, { max: 1, prepare: false });
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000003';
const digest = token => createHash('sha256').update(token, 'utf8').digest('hex');
const rpc = 'public.atlas_disconnect_fedizen_grant_generation(uuid,text,uuid)';
try {
  // Exercise the EXACT production migration, including idempotent replay.
  // Never create these DDL objects on a non-disposable database.
  const migration = readFileSync(new URL(
    '../supabase/migrations/20261201043000_fedizen_disconnect_consent_generation.sql',
    import.meta.url), 'utf8');
  await writer.unsafe(migration);
  await writer.unsafe(migration);
  const [acl] = await otherSession`SELECT
    has_function_privilege('service_role', ${rpc}, 'EXECUTE') AS service,
    has_function_privilege('anon', ${rpc}, 'EXECUTE') AS anon,
    has_function_privilege('authenticated', ${rpc}, 'EXECUTE') AS member`;
  assert.equal(acl.service, true);
  assert.equal(acl.anon, false);
  assert.equal(acl.member, false);
  const [definition] = await otherSession`SELECT prosecdef FROM pg_proc WHERE oid = ${rpc}::regprocedure`;
  assert.equal(definition.prosecdef, false);
  await writer`INSERT INTO auth.users (id) VALUES (${A}::uuid), (${B}::uuid) ON CONFLICT DO NOTHING`;
  await writer`DELETE FROM public.fedizen_connections WHERE user_id IN (${A}::uuid, ${B}::uuid)`;
  await writer`INSERT INTO public.fedizen_connections (user_id, access_token, scope)
    VALUES (${A}::uuid, 'dummy-same-bearer', 'read'),
           (${B}::uuid, 'dummy-other-owner', 'read')`;
  const [old] = await writer`SELECT cache_generation FROM public.fedizen_connections WHERE user_id=${A}::uuid`;
  assert.ok(old.cache_generation);
  // A second consent is a same-value UPSERT/update, not a different token.
  // The trigger MUST rotate for the same bearer+scope+handle.
  await otherSession`UPDATE public.fedizen_connections SET
    access_token='dummy-same-bearer',scope='read'
    WHERE user_id=${A}::uuid`;
  const [replacement] = await writer`SELECT cache_generation FROM public.fedizen_connections WHERE user_id=${A}::uuid`;
  assert.notEqual(replacement.cache_generation, old.cache_generation,
    'same-bearer OAuth reconnect MUST rotate the consent generation');
  const [stale] = await writer`SELECT public.atlas_disconnect_fedizen_grant_generation(
    ${A}::uuid,${digest('dummy-same-bearer')},${old.cache_generation}::uuid) AS removed`;
  assert.equal(stale.removed, false, 'old generation may not delete reconsent');
  const [remains] = await otherSession`SELECT count(*)::int AS n
    FROM public.fedizen_connections WHERE user_id=${A}::uuid`;
  assert.equal(remains.n, 1);
  const [badHash] = await writer`SELECT public.atlas_disconnect_fedizen_grant_generation(
    ${A}::uuid,${digest('other-token')},${replacement.cache_generation}::uuid) AS removed`;
  assert.equal(badHash.removed, false);
  const [badOwner] = await writer`SELECT public.atlas_disconnect_fedizen_grant_generation(
    ${B}::uuid,${digest('dummy-same-bearer')},${replacement.cache_generation}::uuid) AS removed`;
  assert.equal(badOwner.removed, false);
  // Only a disconnect carrying the exact NEW consent generation may delete.
  const [accepted] = await otherSession`SELECT public.atlas_disconnect_fedizen_grant_generation(
    ${A}::uuid,${digest('dummy-same-bearer')},${replacement.cache_generation}::uuid) AS removed`;
  assert.equal(accepted.removed, true);
  const [absent] = await writer`SELECT count(*)::int AS n FROM public.fedizen_connections WHERE user_id=${A}::uuid`;
  const [other] = await writer`SELECT count(*)::int AS n FROM public.fedizen_connections WHERE user_id=${B}::uuid`;
  assert.equal(absent.n, 0);
  assert.equal(other.n, 1);
  // Idempotent disconnect: a repeated old/new CAS never reports success.
  const [repeat] = await otherSession`SELECT public.atlas_disconnect_fedizen_grant_generation(
    ${A}::uuid,${digest('dummy-same-bearer')},${replacement.cache_generation}::uuid) AS removed`;
  assert.equal(repeat.removed, false);
  // Adversarial migration ordering: a prior Phase 10 migration may later
  // replace the unconditional v2 update trigger with a narrower trigger that
  // checks only changed token, scope and account handle. That trigger does
  // not generate a new UUID for a SAME-bearer reconnect on its own.
  // The OAuth callback MUST supply cache_generation explicitly instead.
  // Simulate the narrower trigger in this disposable database ONLY.
  await writer.unsafe(`
    CREATE OR REPLACE FUNCTION public.atlas_rotate_fedizen_device_cache_generation()
    RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $older$
    BEGIN
      IF NEW.access_token IS DISTINCT FROM OLD.access_token
         OR NEW.scope IS DISTINCT FROM OLD.scope
         OR NEW.account_handle IS DISTINCT FROM OLD.account_handle THEN
        NEW.cache_generation := pg_catalog.gen_random_uuid();
      END IF;
      RETURN NEW;
    END;
    $older$;
  `);
  const [oldB] = await writer`SELECT cache_generation
    FROM public.fedizen_connections WHERE user_id=${B}::uuid`;
  // This is the same explicit-generation UPDATE performed by a successful
  // OAuth upsert; bearer, scope and handle remain unchanged.
  const newConsentB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await otherSession`UPDATE public.fedizen_connections
    SET access_token='dummy-other-owner', scope='read',
        cache_generation=${newConsentB}::uuid WHERE user_id=${B}::uuid`;
  const [newB] = await writer`SELECT cache_generation, access_token
    FROM public.fedizen_connections WHERE user_id=${B}::uuid`;
  assert.equal(newB.cache_generation, newConsentB);
  assert.equal(newB.access_token, 'dummy-other-owner');
  assert.notEqual(oldB.cache_generation, newB.cache_generation);
  const [staleB] = await writer`SELECT public.atlas_disconnect_fedizen_grant_generation(
    ${B}::uuid,${digest('dummy-other-owner')},${oldB.cache_generation}::uuid) AS removed`;
  assert.equal(staleB.removed, false,
    'migration ordering must not permit old same-bearer consent deletion');
  const [stillB] = await otherSession`SELECT count(*)::int AS n
    FROM public.fedizen_connections WHERE user_id=${B}::uuid`;
  assert.equal(stillB.n, 1);
  console.log('PASS: independent SQL connections, same-bearer consent rotation, exact-generation CAS and owner isolation');
} finally {
  await otherSession.end({ timeout: 5 });
  await writer.end({ timeout: 5 });
}
