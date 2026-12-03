import { expect, test } from 'bun:test';
import {
  recordStagingBudgetOutcome,
  withStagingBudgetEvidence,
} from '../src/lib/staging-budget-evidence.server';

const staging = { RAILWAY_ENVIRONMENT_NAME: 'staging', ATLAS_STAGING_BUDGET_EVIDENCE: 'on' };
const request = (path = '/feeds', method = 'GET') => new Request(`https://staging.example${path}`, { method });
const ok = async () => new Response('feed', { headers: { 'cache-control': 'private' } });

test('evidence is opt-in, staging-only, and limited to navigation and server functions', async () => {
  for (const [req, env] of [
    [request(), { ...staging, RAILWAY_ENVIRONMENT_NAME: 'production' }],
    [request(), { RAILWAY_ENVIRONMENT_NAME: 'staging' }],
    [request('/api/health'), staging],
    [request('/feeds', 'POST'), staging],
    [request('/_serverFnlookalike'), staging],
  ] as const) {
    const result = await withStagingBudgetEvidence(req, ok, env);
    expect(result.headers.get('x-atlas-staging-process')).toBeNull();
    expect(result.headers.get('x-atlas-staging-budget')).toBeNull();
    expect(result.headers.get('cache-control')).toBe('private');
  }
});

test('concurrent requests have distinct counters but the same process label', async () => {
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const a = withStagingBudgetEvidence(request('/feeds?not-for-evidence=private'), async () => {
    recordStagingBudgetOutcome('rest', 'admitted');
    await blocked;
    recordStagingBudgetOutcome('rest', 'unavailable');
    return new Response('feed', { status: 202, headers: [
      ['set-cookie', 'a=b; HttpOnly'], ['set-cookie', 'c=d; HttpOnly'],
    ] });
  }, staging);
  const b = await withStagingBudgetEvidence(request('/_serverFn/synthetic', 'POST'), async () => {
    recordStagingBudgetOutcome('graphql', 'deferred');
    return ok();
  }, staging);
  resume();
  const first = await a;
  expect(first.headers.get('x-atlas-staging-process')).toMatch(/^[0-9a-f-]{36}$/);
  expect(first.headers.get('x-atlas-staging-process')).toBe(b.headers.get('x-atlas-staging-process')!);
  expect(first.headers.get('x-atlas-staging-budget')).toBe('rest=1/0/1, graphql=0/0/0');
  expect(b.headers.get('x-atlas-staging-budget')).toBe('rest=0/0/0, graphql=0/1/0');
  expect(first.headers.get('cache-control')).toBe('private, no-store');
  expect(first.headers.getSetCookie()).toEqual(['a=b; HttpOnly', 'c=d; HttpOnly']);
  expect(first.status).toBe(202);
  expect(await first.text()).toBe('feed');
});

test('unscoped and failed requests do not carry counts into the next request', async () => {
  recordStagingBudgetOutcome('rest', 'admitted');
  await expect(withStagingBudgetEvidence(request(), async () => {
    recordStagingBudgetOutcome('rest', 'admitted');
    throw new Error('test handler failed');
  }, staging)).rejects.toThrow('test handler failed');
  const result = await withStagingBudgetEvidence(request(), ok, staging);
  expect(result.headers.get('x-atlas-staging-budget')).toBe('rest=0/0/0, graphql=0/0/0');
});
