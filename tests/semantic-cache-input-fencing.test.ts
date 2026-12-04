import { describe, expect, test } from 'bun:test';
import { vectorForText, type IndexedPost } from '../src/lib/semantic/index-store';
import { FilterEngine } from '../src/lib/filter-engine';
import { postText, type ContentFilter, type FilterablePost } from '../src/lib/content-filter';

const rule: ContentFilter = { id: 'rule', text: 'danger', kind: 'word', action: 'hide', semantic: true, expansions: [], places: ['public'], expiresAt: null, exceptFollowing: false };
const post: FilterablePost = { id: 'post', paragraphs: ['An ordinary public story'], visibility: 'public' };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('local semantic evidence', () => {
  test('same id after an edit cannot reuse the old embedding', () => {
    const entry: IndexedPost<FilterablePost> = { key: 'key', uid: 'owner', model: 'model', id: post.id, at: 1, vec: new Float32Array([1, 0]), post };
    expect(vectorForText(entry, postText(post))).toBe(entry.vec);
    expect(vectorForText(entry, postText({ ...post, paragraphs: ['A changed story'] }))).toBeUndefined();
    expect(vectorForText({ ...entry, vec: new Float32Array([NaN]) }, postText(post))).toBeUndefined();
  });
  test('a pending semantic check is not submitted twice', async () => {
    const engine = new FilterEngine();
    let calls = 0;
    let started!: () => void;
    const start = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    engine.configure({ filters: [rule], ai: false, deep: false, similar: async () => {
      calls++; started(); await hold; return [{ n: 0, matches: [] }];
    } });
    engine.request(post, 'public');
    await start;
    for (let n = 0; n < 10; n++) engine.request(post, 'public');
    release();
    await delay(300);
    expect(calls).toBe(1);
    expect(engine.discoveryState(post)).toBe('clear');
  });
  test('an incomplete judge response never becomes an empty successful verdict', async () => {
    const engine = new FilterEngine();
    let started!: () => void;
    const start = new Promise<void>(resolve => { started = resolve; });
    engine.configure({ filters: [rule], ai: true, deep: true, judge: async () => { started(); return []; } });
    engine.request(post, 'public');
    await start; await delay(0);
    expect(engine.discoveryState(post)).toBe('unavailable');
  });
});
