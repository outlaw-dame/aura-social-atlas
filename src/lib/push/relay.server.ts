/**
 * Push notifications through Atlas's relay (see supabase/migrations/20261117020000_push_relay.sql for why).
 *
 *   browser ──PushManager.subscribe(Atlas VAPID)──▶ Atlas stores the device (atlas_push_devices)
 *   Atlas ──POST /api/v1/push/subscription {endpoint: Atlas relay URL, keys: relay keys}──▶ Fedizen
 *   Fedizen ──Web Push (RFC 8291, its VAPID)──▶ /api/push/relay/<id>  — checked, decrypted, token dropped
 *   Atlas ──Web Push (RFC 8291, Atlas VAPID): Declarative Web Push + {title, body, kind}──▶ each of the person's browsers
 *
 * Mastodon allows one push subscription per access token, and Atlas holds one token per person, so there is one relay
 * per person and it fans out to all their devices. Needs three Worker secrets: ATLAS_VAPID_PUBLIC_KEY and
 * ATLAS_VAPID_PRIVATE_KEY (scripts/vapid-keys.ts makes a pair) and ATLAS_VAPID_SUBJECT (mailto: or https: contact).
 */
import type { Json } from '@/integrations/supabase/types';
import { grantSha256 } from '../fedizen-rate-limit';
import type { OwnerWriteGuard } from '../owner-write-guard.server';
import { b64u, decryptPush, encryptPush, newKeyPair, unb64u, vapidHeader, verifyVapid } from './webpush';

/** Storage and Fedizen, swappable in tests. */
export const relayDeps = {
  db: async () => (await import('@/integrations/supabase/client.server')).supabaseAdmin,
  send: async (...a: Parameters<typeof import('../fedizen.server').fedizenSend>) => (await import('../fedizen.server')).fedizenSend(...a),
};
const admin = () => relayDeps.db();
const enc = new TextEncoder();

export type PushAlerts = { mention: boolean; status: boolean; reblog: boolean; follow: boolean; follow_request: boolean; favourite: boolean; poll: boolean; update: boolean; quote: boolean };
export type PushPolicy = 'all' | 'followed' | 'follower' | 'none';
export const DEFAULT_ALERTS: PushAlerts = { mention: true, status: false, reblog: true, follow: true, follow_request: true, favourite: true, poll: true, update: false, quote: true };

type Vapid = { pub: Uint8Array; d: Uint8Array; subject: string };
export type VapidProblem = 'missing' | 'bad-subject' | 'bad-public-key' | 'bad-private-key' | 'keys-do-not-match';

/** A secret as pasted: without spaces, quotes or a leading "NAME=", in base64url (standard base64 accepted too). */
function cleanKey(raw: string, name: string): string {
  let v = raw.trim();
  const unquote = (s: string) =>
    s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
      ? s.slice(1, -1).trim() : s;
  // Accept both a copied value and a copied NAME="value" shell assignment,
  // but do not infer keys from PEM/JWK or arbitrary mixed text.
  v = unquote(v);
  if (v.startsWith(`${name}=`)) v = v.slice(name.length + 1).trim();
  v = unquote(v);
  return v.replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The VAPID keys from the Worker secrets, or which part is wrong (never the values). */
export function vapidConfig(): Vapid | { problem: VapidProblem } {
  const rawPub = process.env['ATLAS_VAPID_PUBLIC_KEY'], rawD = process.env['ATLAS_VAPID_PRIVATE_KEY'], subject = process.env['ATLAS_VAPID_SUBJECT']?.trim();
  if (!rawPub || !rawD || !subject) return { problem: 'missing' };
  if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(subject)) return { problem: 'bad-subject' };
  let pub: Uint8Array, d: Uint8Array;
  try { pub = unb64u(cleanKey(rawPub, 'ATLAS_VAPID_PUBLIC_KEY')); } catch { return { problem: 'bad-public-key' }; }
  try { d = unb64u(cleanKey(rawD, 'ATLAS_VAPID_PRIVATE_KEY')); } catch { return { problem: 'bad-private-key' }; }
  if (pub.length !== 65 || pub[0] !== 4) return { problem: 'bad-public-key' };
  // Some generators drop a private scalar's leading zero bytes: put them back.
  if (d.length < 32 && d.length >= 28) d = Uint8Array.from([...new Uint8Array(32 - d.length), ...d]);
  if (d.length !== 32) return { problem: 'bad-private-key' };
  return { pub, d, subject };
}
export function vapid(): Vapid | null {
  const v = vapidConfig();
  return 'problem' in v ? null : v;
}

/** Whether the private key signs what the public key verifies: a pair from two different runs doesn't. */
export async function vapidKeysMatch(v: Vapid): Promise<boolean> {
  try {
    const h = await vapidHeader('https://push.example/x', v.subject, v.d, v.pub);
    return await verifyVapid(h, null, v.pub, 'https://push.example');
  } catch { return false; }
}

/** AES-256-GCM key for sealing relay private keys, derived from the VAPID private key (no further secret needed). */
async function sealKey(v: Vapid): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', v.d as BufferSource, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('atlas-push-relay'), info: enc.encode('relay key seal v1') }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const aad = (userId: string) => enc.encode(`atlas-push-relay|${userId}`);

type RelayRow = { grant_generation: string; grant_sha256: string; user_id: string; relay_id: string; sealed_private: string; iv: string; public_key: string; auth_secret: string; server_key: string | null; alerts: unknown; policy: string };

async function newRelay(userId: string, v: Vapid): Promise<Omit<RelayRow, 'grant_generation' | 'grant_sha256'>> {
  const k = await newKeyPair();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(userId) }, await sealKey(v), k.d as BufferSource));
  return { user_id: userId, relay_id: b64u(crypto.getRandomValues(new Uint8Array(24))), sealed_private: b64u(sealed), iv: b64u(iv), public_key: b64u(k.pub), auth_secret: b64u(crypto.getRandomValues(new Uint8Array(16))), server_key: null, alerts: DEFAULT_ALERTS, policy: 'all' };
}
async function relayPrivate(row: RelayRow, v: Vapid): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(row.iv), additionalData: aad(row.user_id) }, await sealKey(v), unb64u(row.sealed_private)));
}

export type PushProblem = 'not-configured' | 'not-connected' | 'needs-permission' | 'unavailable' | 'bad-subscription';

const PUSH_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(push\.services\.mozilla\.com|fcm\.googleapis\.com|android\.googleapis\.com|web\.push\.apple\.com|notify\.windows\.com|push\.apple\.com)(:443)?\//i;
/** A browser push endpoint from a known push service: Atlas only ever posts to those (no SSRF through a "device"). */
export const pushEndpointAllowed = (u: string) => u.length <= 1024 && PUSH_HOSTS.test(u);

const unavailable = { ok: false, error: 'unavailable' } as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function bounded() { return AbortSignal.timeout(2_500); }
async function currentRelay(row: RelayRow, enrollment?: string): Promise<boolean> {
  try {
    const db = await admin();
    const { data, error } = await db.rpc('atlas_push_current_relay', {
      p_user_id: row.user_id, p_relay_id: row.relay_id,
      p_generation: row.grant_generation, p_hash: row.grant_sha256, ...(enrollment ? { p_enrollment: enrollment } : {}),
    }).abortSignal(bounded());
    return !error && data === true;
  } catch { return false; }
}
function dispatchPermit(row: RelayRow, ownerPermit: OwnerWriteGuard, enrollment?: string): OwnerWriteGuard {
  return async () => {
    try { return (await ownerPermit()) === true && await currentRelay(row, enrollment); }
    catch { return false; }
  };
}
async function finishRelay(row: RelayRow, serverKey: string, alerts: PushAlerts, policy: PushPolicy, device: Json, enrollment: string | null) {
  const db = await admin();
  const { data, error } = await db.rpc('atlas_push_finish', {
    p_user_id: row.user_id, p_generation: row.grant_generation, p_hash: row.grant_sha256,
    p_relay_id: row.relay_id, p_server_key: serverKey, p_alerts: alerts as unknown as Json,
    p_policy: policy, p_device: device, p_enrollment: enrollment,
  }).abortSignal(bounded());
  return !error && data === true;
}

/** Reserve and finish the exact generation transactionally; never upsert a delayed response. */
export async function addDevice(userId: string, token: string, origin: string, device: { endpoint: string; p256dh: string; auth: string },
  choice: { alerts: PushAlerts; policy: PushPolicy } | undefined, ownerPermit: OwnerWriteGuard, generation: string | null | undefined,
): Promise<{ ok: true } | { ok: false; error: PushProblem }> {
  const v = vapid();
  if (!v) return { ok: false, error: 'not-configured' };
  if (!pushEndpointAllowed(device.endpoint)) return { ok: false, error: 'bad-subscription' };
  try {
    if (unb64u(device.p256dh).length !== 65 || unb64u(device.auth).length !== 16) return { ok: false, error: 'bad-subscription' };
    if (!generation || !uuid.test(generation) || !(await ownerPermit())) return unavailable;
    const db = await admin();
    const { data: existing, error: lookupError } = await db.from('atlas_push_devices')
      .select('user_id').eq('endpoint', device.endpoint).maybeSingle();
    if (lookupError) return unavailable;
    if (existing && existing.user_id !== userId) return { ok: false, error: 'bad-subscription' };
    const hash = await grantSha256(token);
    const candidate = await newRelay(userId, v);
    const enrollment = crypto.randomUUID();
    const { data, error } = await db.rpc('atlas_push_reserve', {
      p_user_id: userId, p_generation: generation, p_hash: hash, p_candidate: candidate as unknown as Json,
      p_device: device, p_enrollment: enrollment,
    }).abortSignal(bounded());
    const row = data as unknown as RelayRow | null;
    if (error || !row || row.user_id !== userId || row.grant_generation !== generation || row.grant_sha256 !== hash) return unavailable;
    const mayWrite = dispatchPermit(row, ownerPermit, enrollment);
    const alerts = choice?.alerts ?? { ...DEFAULT_ALERTS, ...((row.alerts as Partial<PushAlerts>) ?? {}) };
    const policy = choice?.policy ?? (row.policy as PushPolicy) ?? 'all';
    if (!(await mayWrite())) return unavailable;
    const r = await relayDeps.send(token, 'POST', '/api/v1/push/subscription', {
      subscription: { endpoint: `${origin}/api/push/relay/${row.relay_id}`, keys: { p256dh: row.public_key, auth: row.auth_secret } },
      data: { alerts, policy },
    }, mayWrite);
    if (!(await mayWrite())) return unavailable;
    if (r.status === 401 || r.status === 403) return { ok: false, error: r.status === 403 ? 'needs-permission' : 'not-connected' };
    if (r.status < 200 || r.status >= 300) return unavailable;
    const serverKey = typeof r.data?.server_key === 'string' ? r.data.server_key : row.server_key;
    if (!serverKey || unb64u(serverKey).length !== 65 || unb64u(serverKey)[0] !== 4) return unavailable;
    return await finishRelay(row, serverKey, alerts, policy, device, enrollment) && await mayWrite() ? { ok: true } : unavailable;
  } catch { return unavailable; }
}

/** Atomic local withdrawal. No unconditional remote DELETE: it could erase a concurrent new subscription. */
export async function removeDevice(userId: string, endpoint: string | null): Promise<{ ok: true } | typeof unavailable> {
  try {
    const db = await admin();
    const { data, error } = await db.rpc('atlas_push_remove', { p_user_id: userId, p_endpoint: endpoint }).abortSignal(bounded());
    return !error && data === true ? { ok: true } : unavailable;
  } catch { return unavailable; }
}

export async function setChoice(userId: string, token: string, alerts: PushAlerts, policy: PushPolicy,
  ownerPermit: OwnerWriteGuard, generation: string | null | undefined,
): Promise<boolean> {
  try {
    if (!generation || !uuid.test(generation) || !(await ownerPermit())) return false;
    const hash = await grantSha256(token);
    const db = await admin();
    const { data, error } = await db.from('atlas_push_relays').select('*').eq('user_id', userId).maybeSingle();
    const row = data as RelayRow | null;
    if (error || !row?.server_key || row.grant_generation !== generation || row.grant_sha256 !== hash) return false;
    const mayWrite = dispatchPermit(row, ownerPermit);
    if (!(await mayWrite())) return false;
    const r = await relayDeps.send(token, 'PUT', '/api/v1/push/subscription', { data: { alerts, policy } }, mayWrite);
    if (r.status < 200 || r.status >= 300 || !(await mayWrite())) return false;
    return await finishRelay(row, row.server_key, alerts, policy, null, null) && await mayWrite();
  } catch { return false; }
}

export async function pushState(userId: string, endpoint: string | null) {
  const db = await admin();
  const [{ data: relay }, { data: dev }] = await Promise.all([
    db.from('atlas_push_relays').select('alerts, policy').eq('user_id', userId).maybeSingle(),
    endpoint ? db.from('atlas_push_devices').select('id').eq('user_id', userId).eq('endpoint', endpoint).eq('ready', true).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  return { thisDevice: !!dev, alerts: { ...DEFAULT_ALERTS, ...((relay?.alerts as Partial<PushAlerts>) ?? {}) }, policy: ((relay?.policy as PushPolicy) ?? 'all') };
}

const KINDS: Record<string, string> = { mention: 'mention', status: 'status', reblog: 'reblog', follow: 'follow', follow_request: 'follow_request', favourite: 'favourite', poll: 'poll', update: 'update', quote: 'quote' };
const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');

/** What Atlas pushes to a browser, from Fedizen's payload: never its access_token, ids, or links. */
export function safeNotice(payload: unknown): { title: string; body: string; kind: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const title = clip(p.title, 120), body = clip(p.body, 240);
  if (!title && !body) return null;
  return { title: title || 'Fedizen', body, kind: KINDS[typeof p.notification_type === 'string' ? p.notification_type : ''] ?? 'other' };
}

/** Push services take at most 4096 bytes of encrypted payload (RFC 8291 adds 86 + padding); keep well under. */
const MESSAGE_MAX_BYTES = 3000;

/**
 * What Atlas sends a browser: a Declarative Web Push message (Push API; Safari on iOS and iPadOS 18.4+, macOS 15.5+),
 * which the browser can show by itself even when the service worker can't run, with the older {title, body, kind}
 * beside it for service workers installed before this format (public/sw.js reads both). `mutable` asks for the
 * service worker's push event anyway, so it can replace the notification (one per kind) and count the icon badge.
 * Tapping it opens Activity in the app.
 */
export function pushMessage(notice: { title: string; body: string; kind: string }, origin: string): Uint8Array {
  // Absolute where the public origin is known (it is whenever Fedizen's VAPID check passed); otherwise the browser
  // resolves the path against the subscription's scope.
  const base = /^https:\/\/[^/]+$/.test(origin) ? origin : '';
  const build = (body: string) => enc.encode(JSON.stringify({
    web_push: 8030,
    mutable: true,
    notification: {
      title: notice.title, body, navigate: `${base}/app?open=activity`, tag: `atlas-${notice.kind}`,
      renotify: notice.kind === 'mention', silent: false, icon: `${base}/icon-192.png`, data: { kind: notice.kind },
    },
    title: notice.title, body, kind: notice.kind,
  }));
  let body = notice.body, out = build(body);
  // The text is sent twice; text in many-byte scripts or emoji can still run long, so the body gives way.
  while (out.length > MESSAGE_MAX_BYTES && body) { body = [...body].slice(0, Math.floor([...body].length * 0.75)).join(''); out = build(body); }
  return out;
}

const RELAY_BODY_MAX = 8192;
const RELAY_BODY_TIMEOUT_MS = 5_000;

/** Bound allocation and time even when Content-Length is absent or false.
 * Cancellation is best effort and never awaited on a hostile stream.
 */
export async function readRelayBody(request: Request, signal: AbortSignal = AbortSignal.any([
  request.signal, AbortSignal.timeout(RELAY_BODY_TIMEOUT_MS),
])): Promise<{ bytes: Uint8Array } | { status: 400 | 408 | 413 }> {
  if (signal.aborted) return { status: 408 };
  const length = request.headers.get('content-length');
  if (length !== null) {
    if (!/^\d+$/.test(length)) return { status: 400 };
    if (Number(length) > RELAY_BODY_MAX) return { status: 413 };
  }
  if (!request.body) return { bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const bytes = new Uint8Array(RELAY_BODY_MAX);
  let used = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) { cancel(); return { status: 408 }; }
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return { status: 408 };
      if (done) return { bytes: bytes.subarray(0, used) };
      if (value.byteLength > RELAY_BODY_MAX - used) { cancel(); return { status: 413 }; }
      bytes.set(value, used);
      used += value.byteLength;
    }
  } catch { return { status: signal.aborted ? 408 : 400 }; }
  finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/**
 * A push from Fedizen to the relay. Answers 201 when handled (even when no device took it), 404 for an unknown relay,
 * 401 when the VAPID signature isn't Fedizen's, 400 for a message that doesn't decrypt.
 */
export async function relay(relayId: string, request: Request): Promise<Response> {
  const v = vapid();
  if (!v || !/^[A-Za-z0-9_-]{22,64}$/.test(relayId)) return new Response(null, { status: 404 });
  if ((request.headers.get('content-encoding') ?? '').toLowerCase() !== 'aes128gcm') return new Response(null, { status: 415 });
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > RELAY_BODY_MAX))
    return new Response(null, { status: /^\d+$/.test(declared) ? 413 : 400 });
  let db: Awaited<ReturnType<typeof admin>>, row: RelayRow | null;
  try {
    db = await admin();
    const { data, error } = await db.from('atlas_push_relays').select('*').eq('relay_id', relayId).abortSignal(bounded()).maybeSingle();
    if (error) return new Response(null, { status: 503 });
    row = data as RelayRow | null;
  } catch { return new Response(null, { status: 503 }); }
  if (!row || !row.grant_generation || !row.grant_sha256) return new Response(null, { status: 404 });
  // Validate the provider signature before consuming any untrusted body.
  try {
    if (!row.server_key || !(await verifyVapid(request.headers.get('authorization'), request.headers.get('crypto-key'), unb64u(row.server_key), new URL(request.url).origin)))
      return new Response(null, { status: 401 });
  } catch { return new Response(null, { status: 401 }); }
  const read = await readRelayBody(request);
  if ('status' in read) return new Response(null, { status: read.status });
  const body = read.bytes;
  let notice: ReturnType<typeof safeNotice>;
  try {
    const plain = await decryptPush(body, await relayPrivate(row, v), unb64u(row.public_key), unb64u(row.auth_secret));
    notice = safeNotice(JSON.parse(new TextDecoder().decode(plain)));
  } catch { return new Response(null, { status: 400 }); }
  if (!notice) return new Response(null, { status: 201 });
  const loadDevices = async () => db.rpc('atlas_push_current_devices', {
    p_user_id: row.user_id, p_relay_id: row.relay_id, p_generation: row.grant_generation, p_hash: row.grant_sha256,
  }).abortSignal(bounded());
  try {
    const snapshot = await loadDevices();
    if (snapshot.error) return new Response(null, { status: 503 });
    const message = pushMessage(notice, new URL(request.url).origin);
    const prepared = await Promise.all((snapshot.data ?? []).map(async d => {
      if (!pushEndpointAllowed(d.endpoint)) return null;
      try {
        return { d, headers: { authorization: await vapidHeader(d.endpoint, v.subject, v.d, v.pub),
          'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400',
          urgency: notice.kind === 'mention' ? 'high' : 'normal' },
          body: await encryptPush(message, unb64u(d.p256dh), unb64u(d.auth)) as BodyInit };
      } catch { return null; }
    }));
    // One bounded final query for the whole fanout, after all async crypto.
    // A retired relay or refreshed/removed device is not eligible.
    const final = await loadDevices();
    if (final.error) return new Response(null, { status: 503 });
    const eligible = new Map((final.data ?? []).map(d => [d.id, d]));
    await Promise.all(prepared.map(async p => {
      if (!p) return;
      const d = p.d, now = eligible.get(d.id);
      if (!now || now.endpoint !== d.endpoint || now.p256dh !== d.p256dh || now.auth !== d.auth || now.enrollment_id !== d.enrollment_id) return;
      try {
        const res = await fetch(d.endpoint, { method: 'POST', redirect: 'manual',
          signal: AbortSignal.timeout(10_000), headers: p.headers, body: p.body });
        // Never erase a refreshed or re-enrolled device because an old request returned Gone.
        if (res.status === 404 || res.status === 410) {
          await db.rpc('atlas_push_remove', { p_user_id: row.user_id, p_endpoint: d.endpoint,
            p_expected_relay: row.relay_id, p_expected_enrollment: d.enrollment_id }).abortSignal(bounded());
        } else if (res.ok) {
          await db.from('atlas_push_devices').update({ last_ok_at: new Date().toISOString() })
            .eq('id', d.id).eq('user_id', row.user_id).eq('relay_id', row.relay_id)
            .eq('enrollment_id', d.enrollment_id).abortSignal(bounded());
        }
      } catch { /* bounded single attempt, no retry of ambiguous network writes */ }
    }));
  } catch { return new Response(null, { status: 503 }); }
  return new Response(null, { status: 201 });
}
