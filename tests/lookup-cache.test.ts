import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { _flushLookups, _resetLookups, _setLookupDb, readLookups, writeLookup } from '../src/lib/lookup-cache.server';

type Row = { kind: string; key: string; value: unknown; expires_at: string };
let rows: Row[] = [];
let fail: { code: string } | null = null;
let slow = 0;
let reads=0,aborted=0,writes=0,concurrentWrites=0,maxWrites=0;
let holdWrite:Promise<void>|null=null;
const fakeDb = {
  from: () => {
    const q: { kind?: string; keys?: string[]; after?: string } = {};
    const chain = {
      select: () => chain,
      eq: (_c: string, v: string) => { q.kind = v; return chain; },
      in: (_c: string, v: string[]) => { q.keys = v; return chain; },
      gt: (_c:string,v:string)=>({abortSignal:async(signal:AbortSignal)=>{
        reads++;
        if(slow)await new Promise<void>(resolve=>{
          const timer=setTimeout(resolve,slow);
          signal.addEventListener('abort',()=>{aborted++;clearTimeout(timer);resolve();},{once:true});
        });
        if(signal.aborted)return {data:null,error:{code:'aborted'}};
        if(fail)return {data:null,error:fail};
        return {data:rows.filter(r=>r.kind===q.kind&&q.keys!.includes(r.key)&&r.expires_at>v),error:null};
      }}),
      upsert: (rs:Row[])=>({abortSignal:async()=>{
        writes++;concurrentWrites++;maxWrites=Math.max(maxWrites,concurrentWrites);
        try{if(holdWrite)await holdWrite;if(fail)return {error:fail};for(const r of rs){rows=rows.filter(x=>!(x.kind===r.kind&&x.key===r.key));rows.push(r);}return {error:null};}
        finally{concurrentWrites--;}
      }}),
      delete:()=>({lt:()=>({abortSignal:async()=>({error:null})})}),
    };
    return chain;
  },
};

beforeEach(() => { rows = []; fail = null; slow = 0;reads=aborted=writes=concurrentWrites=maxWrites=0;holdWrite=null; _resetLookups(); _setLookupDb(async () => fakeDb); });

describe('public lookups kept in Supabase across sleeps', () => {
  test('written in a batch and read back until they expire', async () => {
    writeLookup('avatar', 'https://a.example/users/x', { url: 'https://a.example/x.png' }, 60_000);
    writeLookup('avatar', 'https://a.example/users/x', { url: 'https://a.example/y.png' }, 60_000);
    await _flushLookups();
    expect(rows).toHaveLength(1);
    const got = await readLookups<{ url: string }>('avatar', ['https://a.example/users/x', 'https://b.example/u']);
    expect(got.get('https://a.example/users/x')).toEqual({ url: 'https://a.example/y.png' });
    expect(got.has('https://b.example/u')).toBe(false);
    expect((await readLookups('avatar', ['https://a.example/users/x'], Date.now() + 120_000)).size).toBe(0);
    expect((await readLookups('authors', ['https://a.example/users/x'])).size).toBe(0);
  });

  test('a slow database costs a page at most 400 ms, and a missing table turns it off quietly', async () => {
    slow = 2000;
    const t0 = Date.now();
    expect((await readLookups('avatar', ['k'])).size).toBe(0);
    expect(Date.now() - t0).toBeLessThan(700);
    slow = 0; fail = { code: '42P01' };
    expect((await readLookups('avatar', ['k'])).size).toBe(0);
    fail = null;
    writeLookup('avatar', 'k', { url: null }, 60_000);
    await _flushLookups();
    expect(rows).toHaveLength(0); // off for a while after the table was missing
  });

  test('oversized values and keys are not kept', async () => {
    writeLookup('authors', 'x'.repeat(3000), { a: 1 }, 60_000);
    writeLookup('authors', 'u', { big: 'y'.repeat(70_000) }, 60_000);
    await _flushLookups();
    expect(rows).toHaveLength(0);
  });

  test('avatars, article credits and Voices read it before the network and write what they find', () => {
    const enrich = readFileSync('src/lib/feed-enrich.server.ts', 'utf8');
    expect(enrich).toMatch(/readLookups<\{ url: string \| null \}>\('avatar', todo\)/);
    expect(enrich).toMatch(/writeLookup\('avatar', a, \{ url \}/);
    const authors = readFileSync('src/lib/article-author.server.ts', 'utf8');
    expect(authors).toMatch(/readLookups<\{ authors\?: FediAuthor\[\]; media\?: FoundMedia \}>\('authors', missing\)/);
    expect(authors).toMatch(/writeLookup\('authors', url,/);
    expect(readFileSync('src/lib/voices.server.ts', 'utf8')).toMatch(/writeLookup\('voices', 'all-v3'/);
    expect(readFileSync('src/lib/voices.functions.ts', 'utf8')).toMatch(/writeLookup\('voice-avatars', 'all'/);
    const sql = readFileSync('supabase/migrations/20261125000000_lookup_cache.sql', 'utf8');
    expect(sql).toMatch(/enable row level security/);
    expect(sql).toMatch(/revoke all on public\.atlas_lookup_cache from anon, authenticated/);
  });
});

test('slow optional cache reads are aborted and concurrency is capped',async()=>{
 slow=2000;
 const all=await Promise.all(Array.from({length:12},(_,i)=>readLookups('avatar',['key'+i])));
 expect(all.every(m=>m.size===0)).toBe(true);expect(reads).toBe(4);expect(aborted).toBe(4);
 slow=0;await readLookups('avatar',['healthy']);expect(reads).toBe(5);
});
test('local writes serialize and coalesce duplicate keys without stale overwrite',async()=>{
 let release!:()=>void;holdWrite=new Promise<void>(resolve=>{release=resolve;});
 writeLookup('avatar','same',{v:1},60_000);const first=_flushLookups();
 await Promise.resolve();await Promise.resolve();
 const value={v:2};writeLookup('avatar','same',value,60_000);value.v=99;
 for(let i=0;i<800;i++)writeLookup('avatar','same',{v:3},60_000);
 const overlapping=_flushLookups();expect(writes).toBe(1);release();await Promise.all([first,overlapping]);holdWrite=null;
 await _flushLookups();expect(maxWrites).toBe(1);expect(writes).toBe(2);expect(rows).toHaveLength(1);expect(rows[0]?.value).toEqual({v:3});
});
