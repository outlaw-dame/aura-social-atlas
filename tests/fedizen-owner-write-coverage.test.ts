import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';

const api=readFileSync('src/lib/fedizen.functions.ts','utf8');
const relay=readFileSync('src/lib/fedibuzz-follows.server.ts','utf8');
const owner=readFileSync('src/lib/owner-write-guard.server.ts','utf8');

function route(name:string){
  const start=api.indexOf('export const '+name+' =');
  if(start<0)throw Error('Missing write route '+name);
  const end=api.indexOf('\n  });',start);
  if(end<0)throw Error('Missing terminator '+name);
  return api.slice(start,end);
}

describe('P0 owner-grant write-path drift protection',()=>{
  test('all existing personal REST mutation calls use the captured owner dispatcher, never a raw bearer',()=>{
    expect(api).not.toContain('fedizenSend(c.token,');
    expect((api.match(/c\.send\(/g)??[]).length).toBeGreaterThanOrEqual(18);
    const start=api.indexOf('async function connection(userId: string, write = false)');
    const end=api.indexOf('/** Your Fedizen bookmarks',start);
    const fn=api.slice(start,end);
    expect(fn).toContain('beginOwnerReadBatch(userId, t)');
    expect(fn).toContain('ownerWriteGuard(batch)');
    expect(fn).toContain('fedizenSend(t.access_token, method, path, body, mayWrite)');
    expect(fn).toContain('ownerWriteGuard(batch)');
    expect(fn).toContain('(await mayWrite()) ? r : denyWrite()');
    expect(fn).not.toContain('setTimeout(');
    expect(fn).not.toContain('retryFedizenSend(');
  });

  test('both Bonfire GraphQL createPost paths fence before send and withhold revoked responses',()=>{
    for(const name of ['createPostOnFedizen','createCirclePostOnFedizen']){
      const s=route(name);
      const mutation=s.indexOf("operation: 'mutation'");
      expect(mutation).toBeGreaterThan(0);
      expect(s).toContain('authorizeMutation: c.mayWrite');
      expect(s.lastIndexOf('c.mayWrite()')).toBeGreaterThan(mutation);
      // GraphQL itself checks the original callback at post-budget dispatch.
      // The handler also postflights it; only the circle workflow has extra SQL guards.
      expect((s.match(/c\.mayWrite\(\)/g)??[]).length).toBeGreaterThanOrEqual(1);
      expect(s).not.toContain('retryBonfireMutation(');
    }
    const circle=route('createCirclePostOnFedizen');
    // Three handler guards surround the create/grants sequence. The fourth
    // canonical check is inside GraphQL's authorizeMutation transport callback.
    expect((circle.match(/c\\.mayWrite\\(\\)/g)??[]).length).toBeGreaterThanOrEqual(3);
    expect(circle.lastIndexOf('c.mayWrite()')).toBeGreaterThan(circle.indexOf('const grants ='));
    expect(circle.indexOf('if (!(await c.mayWrite()))',circle.indexOf('const grants ='))).toBeGreaterThan(-1);
    expect(circle).toContain('authorizeMutation: c.mayWrite');
  });

  test('GraphQL circle edits and both media uploads guard before side effects and after results',()=>{
    for(const name of ['saveFedizenCircle','uploadFedizenMedia','attachGifOnFedizen']){
      const s=route(name);
      const boundary=s.indexOf(name==='saveFedizenCircle'?'saveCircle(c.token':'fedizenUpload(c.token');
      expect(boundary).toBeGreaterThan(0);
      expect(s.indexOf('c.mayWrite()')).toBeLessThan(boundary);
      expect(s.lastIndexOf('c.mayWrite()')).toBeGreaterThan(boundary);
    }
  });

  test('tag follow and relays recheck the captured grant before EVERY chained mutation',()=>{
    const tags=route('setTagFollow');
    expect(tags).toContain('await tagRelayFollow(context.userId, c.token, data.tag, data.on, c.mayWrite)');
    expect(tags).toContain('await c.send(');
    const sync=route('syncTagRelays');
    expect(sync).toContain('beginOwnerReadBatch(context.userId, t)');
    expect(sync).toContain('ownerWriteGuard(batch)');
    expect(sync).toContain('f.followRelay(t.access_token, relay, true, mayWrite)');
    expect(sync).toContain('f.followSpellings(context.userId, t.access_token, name, mayWrite)');
    expect(sync).toContain('if (!(await mayWrite()))');
    expect(api).toContain('f.unfollowSpellings(userId, token, tag, followed, mayWrite)');
    expect(relay).toContain('followRelay(token: string, relay: TagRelay, on: boolean, mayWrite: OwnerWriteGuard)');
    expect(relay).toContain('followSpellings(userId: string, token: string, tag: string, mayWrite: OwnerWriteGuard)');
    expect(relay).toContain('followRelay(token, relay, true, mayWrite)');
    expect(relay).toContain('followRelay(token, relay, false, mayWrite)');
    expect(relay).toContain('undefined, mayWrite).catch(() => null)');
    expect(relay).toContain('if (!(await mayWrite())) return');
  });

  test('profile Follow and Unfollow use the same last-mile grant guard after account lookup and rate admission',()=>{
    const profile=readFileSync('src/lib/fedi-profile.functions.ts','utf8');
    const start=profile.indexOf('export const setFediFollow =');
    const end=profile.indexOf('\n  });',start);
    const code=profile.slice(start,end);
    expect(code).toContain('beginOwnerReadBatch(context.userId, t)');
    expect(code).toContain('() => authority.mayWrite()');
    expect(code.match(/authority.mayWrite\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(code).not.toContain('retryFedizenSend(');
  });

  test('no positive grant cache, process-wide writer token state, unbounded retries or SQL per content item',()=>{
    expect(owner).toContain('batch.mayWrite()');
    expect(owner).toContain('return false');
    expect(owner).not.toContain('Map<');
    expect(owner).not.toContain('access_token');
    expect(owner).not.toContain('setTimeout');
    expect(owner).not.toContain('retryFedizenSend(');
  });
});
