import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

type Lane = 'rest' | 'graphql';
type Outcome = 'admitted' | 'deferred' | 'unavailable';
type Counts = Record<Lane, Record<Outcome, number>>;

const scopes = new AsyncLocalStorage<Counts>();
let replicaTag: string | undefined;
const emptyLane = () => ({ admitted: 0, deferred: 0, unavailable: 0 });

/** Only completed, in-request SQL outcomes. Never records an account, URL, or credential. */
export function recordStagingBudgetOutcome(lane: Lane, outcome: Outcome): void {
  const counts = scopes.getStore();
  if (counts) counts[lane][outcome] = Math.min(9999, counts[lane][outcome] + 1);
}

/** Temporary release evidence. Disabled outside explicitly opted-in Railway staging. */
export async function withStagingBudgetEvidence(
  request: Request,
  handle: () => Promise<Response>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Response> {
  if (env.RAILWAY_ENVIRONMENT_NAME !== 'staging' || env.ATLAS_STAGING_BUDGET_EVIDENCE !== 'on') {
    return handle();
  }
  const { pathname } = new URL(request.url);
  if (!((request.method === 'GET' && pathname === '/feeds') ||
      ((request.method === 'POST' || request.method === 'GET') && pathname.startsWith('/_serverFn/')))) {
    return handle();
  }

  const counts: Counts = { rest: emptyLane(), graphql: emptyLane() };
  const response = await scopes.run(counts, handle);
  // Responses must not be stored by the browser, proxy, or CDN as evidence for a later request.
  const instrumented = new Response(response.body, response);
  instrumented.headers.set('cache-control', 'private, no-store');
  // Random boot label, not a Railway identifier, and never included in production.
  instrumented.headers.set('x-atlas-staging-process', replicaTag ??= randomUUID());
  instrumented.headers.set('x-atlas-staging-budget', (['rest', 'graphql'] as const).map(lane => {
    const { admitted, deferred, unavailable } = counts[lane];
    return `${lane}=${admitted}/${deferred}/${unavailable}`;
  }).join(', '));
  return instrumented;
}
