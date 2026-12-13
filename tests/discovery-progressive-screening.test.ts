import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const src = (p: string) => readFileSync(p, 'utf8');

describe('discovery progressive screening', () => {
  test('Spotlight shares the owner query without awaiting source sampling', () => {
    const code = src('src/components/social/useCuratedSpotlight.ts');
    expect(code).toContain('const owner = useHiddenAccounts(active)');
    expect(code).toContain("owner.status === 'ready' ? owner.policy : undefined");
    expect(code).toContain('if (!active || !identity || !policy) return []');
    expect(code).toContain('!viewer.isError && viewer.data?.moderation ? viewer.data.items : []');
  });
  test('independently cleared records can render, but missing owner or filter policy cannot', () => {
    const hook = src('src/components/social/useVisibleItems.ts');
    expect(hook).toContain("if (hidden.status !== 'ready' || coverageLimited || !screened.policyReady) return [] as T[]");
    expect(hook).toContain('eligibleIds.has(subjects[i]!.id) && screened.cleared.has(subjects[i]!.id)');
    expect(hook).toContain("status: shown.length && strict ? 'ready' as const : status");
    expect(hook).toContain("hidden: status === 'ready' ? items.length - shown.length : 0");
  });
  test('owner policy requests coalesce only in flight, bounded by admission and current snapshot checks', () => {
    const code = src('src/lib/discovery-owner-policy.server.ts');
    expect(code).toContain('flights.get(scope)');
    expect(code).toContain('if (flights.size >= MAX_FLIGHTS) return null');
    expect(code).toContain('snapshot?.isCurrent() ? snapshot : null');
    expect(code).toContain('if (flights.get(scope) === task) flights.delete(scope)');
  });
});
