import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {setSemanticSessionOwner,semanticSessionEpoch,semanticSessionCurrent} from '../src/lib/semantic/session-fence';
describe('semantic session fence',()=>{
  test('session change and same-owner reentry permanently retire old work',()=>{
    setSemanticSessionOwner('a');
    const first=semanticSessionEpoch('a')!;
    expect(semanticSessionCurrent('a',first)).toBe(true);
    setSemanticSessionOwner('a');
    expect(semanticSessionCurrent('a',first)).toBe(true);
    setSemanticSessionOwner('b');
    expect(semanticSessionCurrent('a',first)).toBe(false);
    expect(semanticSessionEpoch('a')).toBeNull();
    setSemanticSessionOwner(null);setSemanticSessionOwner('a');
    expect(semanticSessionCurrent('a',first)).toBe(false);
    expect(semanticSessionEpoch('a')).not.toBe(first);
    setSemanticSessionOwner(null);
  });
  test('delayed index jobs recheck before inference and inside actual write transaction',()=>{
    const source=readFileSync('src/components/social/useSemanticIndex.tsx','utf8');
    expect(source).toContain('queue.clear();current={uid,epoch,model:s.model,engine:s.engine,s}');
    expect(source).toContain('const have=await store.vectorsForText(uid,model,texts)');
    expect(source).toContain('if(!scopeCurrent(scope))continue;');
    expect(source).toContain('()=>scopeCurrent(scope)');
    const store=readFileSync('src/lib/semantic/index-store.ts','utf8');
    const write=store.slice(store.indexOf('export async function addToIndex'),store.indexOf('export async function searchIndex'));
    expect(write.indexOf('if(!isCurrent())return;')).toBeLessThan(write.indexOf('items.forEach'));
    const auth=readFileSync('src/components/social/AuthState.tsx','utf8');
    expect(auth).toContain('next => { setSemanticSessionOwner(next?.user.id ?? null); setSession(next); }');
    expect(auth).toContain('setSemanticSessionOwner(null);');
  });
});
