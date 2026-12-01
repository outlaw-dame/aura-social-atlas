import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { _resetKeptConversations, forgetConversation, keepConversation, keptConversation, pinConversation } from '../src/lib/thread-keep.server';
const keep = async (token: string, id: string, v: unknown) => keepConversation(await pinConversation(token), id, v);
import { accountKey, forgetAccountReads, resetRateLimitState, retireAccountGrant } from '../src/lib/fedizen-rate-limit';
import { FedizenInstanceBudget } from '../src/lib/fedizen-instance-budget';

const convo = (text: string) => ({ post: { id: '01P', paragraphs: [text] }, ancestors: [], descendants: [{ id: '01R', paragraphs: ['a reply'] }] });

beforeEach(() => { resetRateLimitState(); _resetKeptConversations(); });

describe('the last conversation each account read whole', () => {
  test('is there for the same account and post, with its age', async () => {
    await keep('token-a', '01P', convo('hello'));
    const k = await keptConversation<ReturnType<typeof convo>>('token-a', '01P');
    expect(k?.value.descendants).toHaveLength(1);
    expect(k!.ageMs).toBeGreaterThanOrEqual(0);
  });

  test('is never another account\'s, nor another post\'s', async () => {
    await keep('token-a', '01P', convo('private to a'));
    expect(await keptConversation('token-b', '01P')).toBeNull();
    expect(await keptConversation('token-a', '01OTHER')).toBeNull();
  });

  test('is not shown once the account changed anything (a block, a like), nor after its grant is retired', async () => {
    await keep('token-a', '01P', convo('before the block'));
    forgetAccountReads(await accountKey('token-a'));
    expect(await keptConversation('token-a', '01P')).toBeNull();
    await keep('token-b', '01P', convo('before the disconnect'));
    retireAccountGrant(await accountKey('token-b'));
    expect(await keptConversation('token-b', '01P')).toBeNull();
  });

  test('is not kept at all when the account wrote something while it was being read or enriched', async () => {
    const pin = await pinConversation('token-a');
    // A block lands between the reads and the keep.
    forgetAccountReads(await accountKey('token-a'));
    expect(keepConversation(pin, '01P', convo('from before the block'))).toBe(false);
    expect(await keptConversation('token-a', '01P')).toBeNull();
  });

  test('is dropped when Fedizen says the post is gone, so a later failure can\'t bring it back', async () => {
    await keep('token-a', '01P', convo('deleted since'));
    await forgetConversation('token-a', '01P');
    expect(await keptConversation('token-a', '01P')).toBeNull();
    const server = (await import('node:fs')).readFileSync('src/lib/fedizen.functions.ts', 'utf8');
    const thread = server.slice(server.indexOf('export const getFedizenThread ='),
      server.indexOf('/** People asking to follow you', server.indexOf('export const getFedizenThread =')));
    // #344: the old 15-minute last-good conversation is retained here only as
    // legacy tested code; no live handler may serve it after a provider fault.
    expect(thread).not.toContain('keptConversation(');
    expect(thread).not.toContain('keepConversation(');
    expect(thread).not.toContain('pinConversation(');
    expect(thread).toContain("if (one?.status === 404) return { ...empty, error: 'not-found' as const };");
  });

  test('is kept 15 minutes, no longer', async () => {
    await keep('token-a', '01P', convo('old'));
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 14 * 60_000;
      expect(await keptConversation('token-a', '01P')).not.toBeNull();
      Date.now = () => realNow() + 16 * 60_000;
      expect(await keptConversation('token-a', '01P')).toBeNull();
    } finally { Date.now = realNow; }
  });
});

describe('room in the minute', () => {
  test('roomIn says when a class could send, without taking anything', () => {
    const b = new FedizenInstanceBudget({ perWindow: 2, windowMs: 60_000, priorityReserve: 0, detailShare: 1, waitMs: { priority: 0, ordinary: 0, detail: 0, background: 0 } });
    const t = 1_000_000;
    expect(b.roomIn('ordinary', t)).toBe(0);
    b.take('ordinary', t); b.take('ordinary', t + 10);
    expect(b.roomIn('ordinary', t + 20)).toBe(59_980);
    expect(b.snapshot(t + 20).inWindow).toBe(2);
    b.noteLimited(5_000, t + 20);
    expect(b.roomIn('priority', t + 20)).toBe(5_000);
  });
});

describe('opening a conversation uses the reader\'s share of the minute', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  test('with ordinary and detail reads spent, opening still reads; checking it for new replies waits its turn', async () => {
    const { fedizenGet } = await import('../src/lib/fedizen.server');
    const { fedizenInstanceBudget, FEDIZEN_INSTANCE_BUDGET } = await import('../src/lib/fedizen-instance-budget');
    let calls = 0;
    globalThis.fetch = mock(async () => { calls++; return new Response(JSON.stringify({ ancestors: [], descendants: [] })); }) as typeof fetch;
    // Spend everything but the reserve (ordinary and detail are full).
    for (let i = 0; i < FEDIZEN_INSTANCE_BUDGET.perWindow - FEDIZEN_INSTANCE_BUDGET.priorityReserve; i++) fedizenInstanceBudget.spend();
    expect((await fedizenGet('token-a', '/api/v1/statuses/01P/context', { foreground: true })).status).toBe(200);
    expect((await fedizenGet('token-a', '/api/v1/statuses/01Q/context')).status).toBe(429);
    expect(calls).toBe(1);
  });
});
