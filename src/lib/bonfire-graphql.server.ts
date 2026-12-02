import { FEDIZEN_USER_AGENT, transportDetail } from './fedizen-http';
import { accountKey, accountGrantEpoch, forgetAccountReads, isCurrentGrantEpoch, isUsableAccountGrant, noteRateLimited, waitLeft } from './fedizen-rate-limit';
import { fedizenGraphqlBudget } from './fedizen-instance-budget';
import { reserveFedizenBudget, spendFedizenBudget, noteSharedFedizenRateLimited } from './fedizen-shared-budget.server';
/**
 * Server-only Bonfire GraphQL transport.
 *
 * Fixed origin; never accepts user-supplied URLs. Query retries are bounded and
 * apply only to transient transport/HTTP failures. Mutations are NEVER
 * automatically retried: a timed-out write may already have committed.
 *
 * This transport does not establish that a GraphQL field exists on Fedizen.
 * Operation documents and response validators must be bound to a versioned
 * deployed schema before promoting a client feature.
 */
const ENDPOINT = 'https://fedizen.net/api/graphql';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
/** Uploads: Bonfire stores and resizes the image before it answers. */
const UPLOAD_TIMEOUT_MS = 45_000;
// 429 isn't retried here: Fedizen asked Atlas to wait (fedizen-rate-limit.ts), and asking again only extends it.
const RETRY_STATUSES = new Set([502, 503, 504]);

export type BonfireGraphQLErrorKind =
  | 'http' | 'graphql' | 'invalid-response' | 'too-large'
  | 'network' | 'cancelled';

export class BonfireGraphQLError extends Error {
  constructor(
    public readonly kind: BonfireGraphQLErrorKind,
    public readonly status?: number,
    /** For a network failure, what the runtime said (transportDetail): nothing from the request itself. */
    public readonly detail?: string,
  ) {
    super(`Bonfire GraphQL ${kind}`);
    this.name = 'BonfireGraphQLError';
  }
}

type Operation = 'query' | 'mutation';

export type BonfireGraphQLRequest<T> = {
  /** Static operation document owned by the Atlas server, not user input. */
  document: string;
  operation: Operation;
  variables?: Record<string, unknown>;
  /** Server-side delegated OAuth access token, never sent to the browser. */
  accessToken?: string;
  validate: (data: unknown) => T;
  signal?: AbortSignal;
  /** Test seam; production callers should use global fetch. */
  fetchImpl?: typeof fetch;
  /** Test seam for deterministic retry assertions. */
  waitImpl?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** Server-only captured canonical owner-grant check for mutations.
   * Invoked after GraphQL budget admission, immediately before outbound
   * fetch; never client input, never a grant inferred from a bearer alone.
   * SQL denial means zero mutation egress, with no automatic retry.
   */
  authorizeMutation?: () => Promise<boolean>;
  /**
   * Files for an `Upload` argument (mutations only), sent as Absinthe.Plug takes them: a multipart form with `query`,
   * `variables` (JSON) and one part per file, where the variable's value is that part's name.
   */
  files?: Record<string, { blob: Blob; name: string }>;
  /**
   * For a query asking for several things by alias (bonfire-status-batch.server.ts): Bonfire answers a thing the
   * reader may not see, or that is gone, with `null` at its alias and a `not_found` error naming it. With this set,
   * such an answer is accepted (those aliases stay null) when every error is exactly that; any other error still
   * fails the whole request. Never for a page, where a missing part must not look like a complete one.
   */
  tolerateNotFound?: boolean;
};

/** Every error is Bonfire's "not found" for one top-level alias: `{ code: 'not_found', path: ['s3'] }`. */
function onlyNotFound(errors: unknown): boolean {
  return Array.isArray(errors) && errors.length > 0 && errors.length <= 64 && errors.every(e =>
    !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'not_found' &&
    Array.isArray((e as { path?: unknown }).path) && (e as { path: unknown[] }).path.length === 1 &&
    typeof (e as { path: unknown[] }).path[0] === 'string');
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new BonfireGraphQLError('cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new BonfireGraphQLError('cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
    // Close the registration race if signal aborted between the initial
    // check and attaching the listener.
    if (signal?.aborted) onAbort();
  });
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_RESPONSE_BYTES) {
    // A declared oversize response must be cancelled too, not just responses
    // that cross the limit while streaming.
    await response.body?.cancel().catch(() => {});
    throw new BonfireGraphQLError('too-large');
  }
  if (!response.body) throw new BonfireGraphQLError('invalid-response');
  const reader = response.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new BonfireGraphQLError('too-large');
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof BonfireGraphQLError) throw error;
    // A streaming failure can carry raw upstream text; normalize it before
    // crossing the service boundary.
    throw new BonfireGraphQLError('network');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new BonfireGraphQLError('invalid-response');
  }
}

export async function requestBonfireGraphQL<T>(request: BonfireGraphQLRequest<T>): Promise<T> {
  const {
    document, operation, variables, accessToken, validate, signal,
    fetchImpl = fetch, waitImpl = wait, files, tolerateNotFound, authorizeMutation,
  } = request;
  if (!document.trim() || (operation !== 'query' && operation !== 'mutation') ||
    (authorizeMutation && operation !== 'mutation')) {
    throw new BonfireGraphQLError('invalid-response');
  }
  const fileParts = files ? Object.entries(files) : [];
  if (fileParts.length && (operation !== 'mutation' || fileParts.some(([name]) => !/^[a-z][a-z0-9_]{0,31}$/.test(name) || name === 'query' || name === 'variables'))) {
    throw new BonfireGraphQLError('invalid-response');
  }
  // Signed-out reads share one allowance; each account has its own (fedizen-rate-limit.ts).
  const readScope = operation === 'query' && accessToken
    ? (await import('./owner-read-dispatch.server')).currentOwnerReadDispatch()
    : undefined;
  const account = accessToken ? await accountKey(accessToken) : 'signed-out';
  if (readScope && (readScope.account !== account || !readScope.active()))
    throw new BonfireGraphQLError('http', 401);
  if (accessToken && !isUsableAccountGrant(account)) throw new BonfireGraphQLError('http', 401);
  // A new OAuth consent might reissue the *same* bearer: the hash can be
  // usable again, but a query/mutation from its prior generation may not
  // dispatch a retry or publish an old owner's response.
  const grantEpoch = accessToken ? accountGrantEpoch(account) : null;
  const grantCurrent = () => !accessToken ||
    (isUsableAccountGrant(account) && grantEpoch !== null && isCurrentGrantEpoch(account, grantEpoch));
  if (waitLeft(account) > 0) throw new BonfireGraphQLError('http', 429);
  // A write may change what this account read before (its own posts, likes and profile).
  if (operation === 'mutation') forgetAccountReads(account);
  const maxAttempts = operation === 'query' ? 3 : 1;
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) throw new BonfireGraphQLError('cancelled');
      // Another concurrent REST/GraphQL request can establish Retry-After
      // while this safe query is backing off. Never dispatch its next attempt
      // into a known rate limit; mutations remain single-attempt.
      if (!grantCurrent()) throw new BonfireGraphQLError('http', 401);
      if (waitLeft(account) > 0) throw new BonfireGraphQLError('http', 429);
      // Fedizen's GraphQL has its own 60 requests a minute for all of Atlas (fedizen-instance-budget.ts): a query
      // with no room left is refused here; in shared mode, even a mutation is
      // denied before dispatch if Atlas's collectively shared provider minute is exhausted.
      if (operation === 'mutation') {
        if (!(await spendFedizenBudget('graphql', fedizenGraphqlBudget))) throw new BonfireGraphQLError('http', 429);
      }
      else {
        const room = await reserveFedizenBudget('graphql', 'ordinary', fedizenGraphqlBudget);
        if (!room) throw new BonfireGraphQLError('http', 429);
        // The wait for room can outlast a disconnect, a new consent, a cancellation or a 429 someone else met:
        // then nothing is sent, and the place in the minute is given back, since no request used it.
        // Revalidate on EVERY query attempt, after admission and any backoff.
        // A revoked private grant returns its unused local reservation.
        if (readScope && !(await readScope.mayDispatch())) {
          room.cancel();
          throw new BonfireGraphQLError('http', 401);
        }
        const stop = signal?.aborted ? new BonfireGraphQLError('cancelled')
          : !grantCurrent() || (readScope && !readScope.active()) ? new BonfireGraphQLError('http', 401)
          : waitLeft(account) > 0 || fedizenGraphqlBudget.isCoolingDown() ? new BonfireGraphQLError('http', 429)
          : null;
        if (stop) { room.cancel(); throw stop; }
        room.commit();
      }
      // Budget admission and 429 waits are not an authorization lease. The
      // provider mutation may be non-idempotent, so check this exact owner
      // and consent generation once more AT dispatch and never retry it.
      if (operation === 'mutation' && authorizeMutation) {
        let permitted = false;
        try { permitted = (await authorizeMutation()) === true; } catch { /* deny */ }
        if (!permitted) throw new BonfireGraphQLError('http', 401);
      }
      // Consent SQL may have awaited while another Fedizen route established
      // Retry-After, or the local token was retired. No new mutation starts
      // under either condition, even with an already-spent local budget slot.
      if (!grantCurrent()) throw new BonfireGraphQLError('http', 401);
      if (waitLeft(account) > 0 || fedizenGraphqlBudget.isCoolingDown())
        throw new BonfireGraphQLError('http', 429);
      if (signal?.aborted) throw new BonfireGraphQLError('cancelled');
      const pause = () => waitImpl(Math.random() * Math.min(1000, 200 * 2 ** attempt), signal);
      let response: Response;
      try {
        const headers: Record<string, string> = {
          accept: 'application/json',
          'user-agent': FEDIZEN_USER_AGENT,
        };
        let body: BodyInit;
        if (fileParts.length) {
          // The runtime sets the multipart content type and boundary.
          const form = new FormData();
          form.set('query', document);
          form.set('variables', JSON.stringify(variables ?? {}));
          for (const [name, file] of fileParts) form.set(name, file.blob, file.name);
          body = form;
        } else {
          headers['content-type'] = 'application/json';
          body = JSON.stringify({ query: document, ...(variables ? { variables } : {}) });
        }
        if (accessToken) headers.authorization = `Bearer ${accessToken}`;
        response = await fetchImpl(ENDPOINT, {
          method: 'POST',
          headers,
          body,
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(fileParts.length ? UPLOAD_TIMEOUT_MS : TIMEOUT_MS)])
            : AbortSignal.timeout(fileParts.length ? UPLOAD_TIMEOUT_MS : TIMEOUT_MS),
          redirect: 'manual',
          cache: 'no-store',
        });
      } catch (e) {
        if (signal?.aborted) throw new BonfireGraphQLError('cancelled');
        if (attempt === maxAttempts - 1) throw new BonfireGraphQLError('network', undefined, transportDetail(e));
        await pause();
        continue;
      }

      if (!response.ok) {
        if (response.status === 429) {
          await response.body?.cancel().catch(() => {});
          const ms = noteRateLimited(account, response.headers.get('retry-after'));
          await noteSharedFedizenRateLimited('graphql', ms, fedizenGraphqlBudget);
          console.warn('Fedizen rate limited', { route: 'graphql', operation, waitSeconds: Math.round(ms / 1000) });
          throw new BonfireGraphQLError('http', 429);
        }
        if (RETRY_STATUSES.has(response.status) && attempt < maxAttempts - 1) {
          await response.body?.cancel().catch(() => {});
          await pause();
          continue;
        }
        await response.body?.cancel().catch(() => {});
        throw new BonfireGraphQLError('http', response.status);
      }

      let envelope: unknown;
      try {
        envelope = await readBoundedJson(response);
      } catch (error) {
        if (signal?.aborted) throw new BonfireGraphQLError('cancelled');
        // Safe query only: a failed stream after HTTP 200 is a transient read
        // failure. Never replay a mutation whose result may already be committed.
        if (error instanceof BonfireGraphQLError &&
          error.kind === 'network' && attempt < maxAttempts - 1) {
          await pause();
          continue;
        }
        throw error;
      }
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        throw new BonfireGraphQLError('invalid-response');
      }
      const obj = envelope as Record<string, unknown>;
      if (obj.errors !== undefined && obj.errors !== null && !(tolerateNotFound && operation === 'query' && onlyNotFound(obj.errors))) {
        // Never log GraphQL errors, which can contain private data.
        // Partial data is not safe to present as a complete page.
        throw new BonfireGraphQLError('graphql');
      }
      if (!Object.hasOwn(obj, 'data')) {
        throw new BonfireGraphQLError('invalid-response');
      }
      try {
        const result = validate(obj.data);
        // An old grant can be retired while a query's response streams in.
        // Never hand that owner-bound payload to its awaiting caller.
        if (!grantCurrent() || (readScope && !readScope.active())) throw new BonfireGraphQLError('http', 401);
        return result;
      } catch (e) {
        if (e instanceof BonfireGraphQLError && e.kind === 'http') throw e;
        throw new BonfireGraphQLError('invalid-response');
      }
    }
    throw new BonfireGraphQLError('network');
  } finally {
    // A mutation may have committed even when its response was lost or
    // unreadable. Invalidate AGAIN after the result/uncertainty is known so
    // any REST GET begun during the write cannot leave old owner state cached.
    // Never replay writes; read retries remain query-only.
    if (operation === 'mutation') forgetAccountReads(account);
  }
}
