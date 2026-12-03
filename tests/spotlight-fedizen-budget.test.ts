import { expect, test } from 'bun:test';
import { fetchFedizenSpotlightWithinBudget } from '../src/lib/spotlight-federated.server';

function harness({ allowed = true, cooling = false, status = 200 } = {}) {
  const events: string[] = [];
  let pending = true;
  const admission = {
    reserve: async () => {
      events.push('reserve');
      return allowed ? {
        commit: () => { events.push('commit'); pending = false; },
        cancel: () => { if (pending) events.push('cancel'); },
      } : null;
    },
    coolingDown: () => cooling,
    noteLimited: async (ms: number) => { events.push('cooldown:' + ms); },
  };
  const fetcher = (async () => {
    events.push('fetch');
    return status === 429
      ? new Response(null, { status, headers: { 'retry-after': '20' } })
      : Response.json(['trend']);
  }) as typeof fetch;
  return { events, run: () => fetchFedizenSpotlightWithinBudget('trends', fetcher, admission) };
}

test('a shared refusal makes no upstream request', async () => {
  const g = harness({ allowed: false });
  expect(await g.run()).toBeNull();
  expect(g.events).toEqual(['reserve']);
});

test('a cooldown observed after admission refunds the provisional local slot', async () => {
  const g = harness({ cooling: true });
  expect(await g.run()).toBeNull();
  expect(g.events).toEqual(['reserve', 'cancel']);
});

test('successful public trends remain visible using one admitted request', async () => {
  const g = harness();
  expect(await g.run()).toEqual(['trend']);
  expect(g.events).toEqual(['reserve', 'commit', 'fetch']);
});

test('upstream 429 shares Retry-After without retrying the trend fetch', async () => {
  const g = harness({ status: 429 });
  expect(await g.run()).toEqual([]);
  expect(g.events).toEqual(['reserve', 'commit', 'fetch', 'cooldown:20000']);
});
