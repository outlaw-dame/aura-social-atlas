/**
 * Independent-process PostgreSQL owner-grant witness acceptance (CI ONLY).
 * This runs TWO Bun OS processes, each holding a durable witness from the
 * same synthetic owner row. Parent mutates canonical SQL while they remain
 * alive. Never connects to a real Atlas/Fedizen environment or sends a token.
 *
 * This is NOT a Railway multi-replica or provider-side revocation test.
 *
 * Run from discovery-gateway/: bun ci/owner-grant-cross-process.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import postgres from 'postgres';

const target = process.env.GATEWAY_TEST_DATABASE_URL;
function requireDisposableDatabase(raw) {
  if (typeof raw !== 'string') throw new Error('DISPOSABLE_DATABASE_REQUIRED');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('DISPOSABLE_DATABASE_REQUIRED'); }
  if (parsed.protocol !== 'postgres:' || parsed.hostname !== '127.0.0.1' ||
      parsed.port !== '5432' || parsed.pathname !== '/gateway_integration' ||
      parsed.username !== 'gateway_ci') {
    throw new Error('DISPOSABLE_DATABASE_REQUIRED');
  }
  return raw;
}
requireDisposableDatabase(target);

const A = '10000000-0000-4000-8000-000000000001';
const B = '10000000-0000-4000-8000-000000000002';
const G1 = '20000000-0000-4000-8000-000000000001';
const G2 = '20000000-0000-4000-8000-000000000002';
const GB = '20000000-0000-4000-8000-000000000003';
const sha = value => createHash('sha256').update(value).digest('hex');
const HA = sha('synthetic-owner-a-only');
const HB = sha('synthetic-owner-b-only');
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function workerMain() {
  const db = postgres(target, { max: 1, connect_timeout: 3, idle_timeout: 3 });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  process.stdout.write('{"ready":true}\n');
  try {
    for await (const line of input) {
      let request;
      try { request = JSON.parse(line); } catch { continue; }
      const id = request?.id;
      if (!Number.isInteger(id) || id < 1 || id > 10000) continue;
      if (!UUID.test(request.owner ?? '') || !UUID.test(request.generation ?? '') ||
          !HEX.test(request.fingerprint ?? '')) {
        process.stdout.write(JSON.stringify({ id, status: 'invalid', allowed: false }) + '\n');
        continue;
      }
      try {
        const rows = await db.unsafe(
          'SELECT public.atlas_fedizen_grant_matches($1::uuid,$2::text,$3::uuid) AS allowed',
          [request.owner, request.fingerprint, request.generation],
        );
        process.stdout.write(JSON.stringify({
          id, status: 'complete', allowed: rows.length === 1 && rows[0].allowed === true,
        }) + '\n');
      } catch {
        // Postgres disconnect/missing function must not become authorization.
        process.stdout.write(JSON.stringify({ id, status: 'unavailable', allowed: false }) + '\n');
      }
    }
  } finally {
    await db.end({ timeout: 2 }).catch(() => {});
  }
}

function launch() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env },
  });
  let nextId = 1;
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const readyTimer = setTimeout(() => readyReject(new Error('WORKER_START_TIMEOUT')), 4000);
  ready.then(() => clearTimeout(readyTimer), () => clearTimeout(readyTimer));
  const pending = new Map();
  const rejectPending = () => {
    readyReject(new Error('WORKER_UNAVAILABLE'));
    for (const [id, item] of pending) {
      clearTimeout(item.timer);
      item.reject(new Error('WORKER_UNAVAILABLE'));
      pending.delete(id);
    }
  };
  child.once('error', rejectPending);
  child.once('exit', rejectPending);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    let packet;
    try { packet = JSON.parse(line); } catch { return; }
    if (packet?.ready === true) { readyResolve(); return; }
    const item = pending.get(packet?.id);
    if (!item) return;
    pending.delete(packet.id);
    clearTimeout(item.timer);
    item.resolve(packet);
  });
  const check = async (ownerId, fingerprint, generation) => {
    await ready;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('WORKER_TIMEOUT'));
      }, 4000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, owner: ownerId, fingerprint, generation }) + '\n', error => {
        if (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error('WORKER_WRITE_FAILED'));
        }
      });
    });
  };
  const stop = async () => {
    child.stdin.end();
    await Promise.race([
      new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); }),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
    lines.close();
  };
  return { ready, check, stop };
}

function accepts(result, expected) {
  assert.equal(result.status, 'complete', 'SQL query itself must complete');
  assert.equal(result.allowed, expected, 'point-in-time owner witness was incorrect');
}
async function parentMain() {
  const db = postgres(target, { max: 1, connect_timeout: 3 });
  let first = null, second = null, restarted = null;
  const started = performance.now();
  try {
    const [available] = await db.unsafe(
      "SELECT to_regprocedure('public.atlas_fedizen_grant_matches(uuid,text,uuid)') IS NOT NULL AS ready",
    );
    assert.equal(available.ready, true, 'exact production witness migration is mandatory');
    await db.unsafe(
      'DELETE FROM public.fedizen_connections WHERE user_id IN ($1::uuid,$2::uuid)',
      [A, B],
    );
    await db.unsafe(
      "INSERT INTO public.fedizen_connections (user_id,access_token,scope,account_handle,cache_generation) VALUES ($1::uuid,$2,'read','synthetic-a',$3::uuid),($4::uuid,$5,'read','synthetic-b',$6::uuid)",
      [A, 'synthetic-owner-a-only', G1, B, 'synthetic-owner-b-only', GB],
    );
    first = launch(); second = launch();
    await Promise.all([first.ready, second.ready]);
    const [beginA, beginB] = await Promise.all([
      first.check(A, HA, G1), second.check(B, HB, GB),
    ]);
    accepts(beginA, true); accepts(beginB, true);
    accepts(await second.check(A, HB, G1), false); // cross-owner fingerprint
    // Parent acts as a THIRD SQL session. A's remote OAuth revoke may fail:
    // deletion is already canonical and both long-lived workers must see it.
    await db.unsafe('DELETE FROM public.fedizen_connections WHERE user_id=$1::uuid', [A]);
    const [oldA, stillB] = await Promise.all([
      first.check(A, HA, G1), second.check(B, HB, GB),
    ]);
    accepts(oldA, false); accepts(stillB, true);
    // The provider may issue exactly the SAME bearer on renewed consent.
    // The generation, not merely the SHA-256 bearer, must rotate.
    await db.unsafe(
      "INSERT INTO public.fedizen_connections (user_id,access_token,scope,account_handle,cache_generation) VALUES ($1::uuid,$2,'read','synthetic-a',$3::uuid)",
      [A, 'synthetic-owner-a-only', G2],
    );
    accepts(await first.check(A, HA, G1), false);
    accepts(await first.check(A, HA, G2), true);
    accepts(await second.check(B, HB, GB), true);
    // A worker restart cannot resurrect an old witness held by its predecessor.
    await first.stop(); first = null;
    restarted = launch(); await restarted.ready;
    accepts(await restarted.check(A, HA, G1), false);
    accepts(await restarted.check(A, HA, G2), true);
    // A negative signature must be a verified SQL refusal, not a timeout.
    accepts(await restarted.check(A, '0'.repeat(64), G2), false);
    const elapsed = Math.round(performance.now() - started);
    console.log(JSON.stringify({
      check: 'durable-owner-grant-two-process-postgresql',
      result: 'PASS', workers: 2, processRestarts: 1,
      ownerIsolation: true, failRevokeContainment: true,
      sameBearerGenerationFence: true, elapsedSyntheticMs: elapsed,
    }));
  } finally {
    await Promise.allSettled([first?.stop(), second?.stop(), restarted?.stop()].filter(Boolean));
    await db.unsafe('DELETE FROM public.fedizen_connections WHERE user_id IN ($1::uuid,$2::uuid)', [A, B]).catch(() => {});
    await db.end({ timeout: 3 }).catch(() => {});
  }
}

if (process.argv.includes('--worker')) {
  await workerMain().catch(() => { process.exitCode = 1; });
} else {
  await parentMain().catch(() => {
    // Never print database errors, environment values, usernames or SQL bodies.
    console.error('FAIL: disposable two-process owner-grant witness');
    process.exitCode = 1;
  });
}
