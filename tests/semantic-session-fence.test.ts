import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {setSemanticSessionOwner,semanticSessionEpoch,semanticSessionCurrent,semanticSessionMarker,semanticJournalSessionEpoch} from '../src/lib/semantic/session-fence';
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
  test('same owner token refresh preserves epoch; new session or unknown marker retires old work',()=>{
    const uid='00000000-0000-4000-8000-000000000001',id='00000000-0000-4000-8000-000000000002',other='00000000-0000-4000-8000-000000000003';
    const token=(session_id:string,exp:number)=>'header.'+Buffer.from(JSON.stringify({sub:uid,session_id,exp})).toString('base64url')+'.sig';
    expect(semanticSessionMarker(uid,token(id,1))).toBe(id);
    expect(semanticSessionMarker('other',token(id,1))).toBeNull();
    expect(semanticSessionMarker(uid,'bad')).toBeNull();
    setSemanticSessionOwner(uid,semanticSessionMarker(uid,token(id,1)));const first=semanticJournalSessionEpoch(uid)!;
    setSemanticSessionOwner(uid,semanticSessionMarker(uid,token(id,2)));expect(semanticJournalSessionEpoch(uid)).toBe(first);
    setSemanticSessionOwner(uid,semanticSessionMarker(uid,token(other,2)));expect(semanticSessionCurrent(uid,first)).toBe(false);
    setSemanticSessionOwner(uid,null);expect(semanticJournalSessionEpoch(uid)).toBeNull();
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
    expect(auth).toContain('setSemanticSessionOwner(uid,next&&uid?semanticSessionMarker(uid,next.access_token):undefined)');
    expect(auth).toContain('retireDiscoveryJournal(queryClient,uid)');
    expect(auth).toContain('setSemanticSessionOwner(null);');
  });
});
