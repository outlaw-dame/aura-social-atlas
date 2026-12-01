import { afterEach, describe, expect, test } from 'bun:test';
import {
  _resetLiveOwnerGrantSignalForTests, dispatchRemoteGrantRetirement,
  ensureLiveOwnerGrantSignal, liveOwnerSignalState,
  onRemoteGrantRetirement, ownerSignalDeps, parseRemoteGrantRetirement,
} from '../src/lib/live-owner-grant-signal.server';
import { closeLiveUpstreamsForGeneration, liveDeps, openUpstream } from '../src/lib/live.server';
import {
  _resetHubs, closeHubForGeneration, hubDeps, hubFor, touchHub,
} from '../src/lib/live-hub.server';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333';
const NEW = '44444444-4444-4444-8444-444444444444';
const BG = '55555555-5555-4555-8555-555555555555';
const replaced = (old=OLD, id=A) => ({
  event: 'retire', payload: { owner_id: id, previous_generation: old },
});
const deleted = (old=OLD, id=A) => ({
  event: 'retire', payload: { owner_id: id, previous_generation: old },
});
const originals = {
  enabled: ownerSignalDeps.enabled,
  client: ownerSignalDeps.client,
  joinDeadlineMs: ownerSignalDeps.joinDeadlineMs,
  server: liveDeps.server,
  stream: hubDeps.stream,
  open: hubDeps.open,
};
const originalWitnessFlag = process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
const originalSignalFlag = process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL'];

afterEach(() => {
  _resetHubs();
  _resetLiveOwnerGrantSignalForTests();
  ownerSignalDeps.enabled = originals.enabled;
  ownerSignalDeps.client = originals.client;
  ownerSignalDeps.joinDeadlineMs = originals.joinDeadlineMs;
  liveDeps.server = originals.server;
  hubDeps.stream = originals.stream;
  hubDeps.open = originals.open;
  if (originalWitnessFlag === undefined) delete process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
  else process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'] = originalWitnessFlag;
  if (originalSignalFlag === undefined) delete process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL'];
  else process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL'] = originalSignalFlag;
});
const tick = () => new Promise(r => setTimeout(r, 5));

describe('server-only canonical connection-change notifications', () => {
  test('strict parser ignores unauthenticated, oversized-looking and secret-bearing shapes', () => {
    expect(parseRemoteGrantRetirement(replaced())).toEqual({ownerId:A,previousGeneration:OLD});
    expect(parseRemoteGrantRetirement(deleted())).toEqual({ownerId:A,previousGeneration:OLD});
    for (const bad of [
      undefined, null, [], {}, {eventType:'DELETE',old:{owner_id:A,consent_generation:OLD}},
      {event:'INSERT',payload:{owner_id:A,previous_generation:OLD}},
      {event:'retire',payload:{owner_id:'not-uuid',previous_generation:OLD}},
      {event:'retire',payload:{owner_id:A,previous_generation:'old-token'}},
      {event:'retire',payload:{owner_id:A}},
      {event:'retire',payload:{owner_id:'00000000-0000-0000-0000-000000000000',previous_generation:OLD}},
      {event:'other',payload:{owner_id:A,previous_generation:OLD}},
    ]) expect(parseRemoteGrantRetirement(bad)).toBeNull();
  });

  test('one optional subscriber per replica, never per tab, and only on explicit opt-in', async () => {
    let starts = 0, joins = 0, changes: ((p:unknown)=>void) | undefined;
    let status: ((v:string)=>void) | undefined;
    let removals = 0;
    const channel = {
      on(type: string, opts: {event: string}, fn:(payload:unknown)=>void) {
        expect(type).toBe('broadcast');
        expect(opts.event).toBe('retire');
        changes=fn; return this;
      },
      subscribe(cb:(v:string)=>void) { joins++; status=cb; cb('SUBSCRIBED'); return this; },
    };
    ownerSignalDeps.client = async () => {
      starts++;
      return { channel: () => channel, removeChannel: async () => { removals++; } } as never;
    };
    ownerSignalDeps.enabled = () => false;
    for(let i=0;i<50;i++) ensureLiveOwnerGrantSignal();
    await tick();
    expect(starts).toBe(0);
    ownerSignalDeps.enabled = () => true;
    const observed: string[] = [];
    const off = onRemoteGrantRetirement(e => observed.push(e.ownerId));
    try {
      for(let i=0;i<100;i++) ensureLiveOwnerGrantSignal();
      await tick();
      expect(starts).toBe(1);
      expect(joins).toBe(1);
      changes?.(deleted());
      expect(observed).toEqual([A]);
      status?.('CHANNEL_ERROR'); // best effort channel, canonical SQL remains authoritative
      await tick();
      expect(removals).toBe(1);
    } finally { off(); }
  });

  test('a silent private Realtime JOIN cannot hold a worker forever', async () => {
    ownerSignalDeps.enabled = () => true;
    ownerSignalDeps.joinDeadlineMs = 10;
    let joined = 0, removed = 0;
    let oldStatus: ((s: string) => void) | undefined;
    let oldEvents: ((x: unknown) => void) | undefined;
    ownerSignalDeps.client = async () => ({
      channel: () => ({
        on(_type: string, _opts: unknown, cb: (x: unknown) => void) {
          oldEvents = cb; return this;
        },
        subscribe(cb: (s: string) => void) {
          oldStatus = cb; joined++; return this;
        },
      }),
      removeChannel: async () => { removed++; },
    }) as never;
    const observed: string[] = [];
    const stop = onRemoteGrantRetirement(event => observed.push(event.ownerId));
    try {
      for (let i = 0; i < 80; i++) ensureLiveOwnerGrantSignal();
      const until = Date.now() + 1000;
      while (liveOwnerSignalState().phase !== 'retrying' && Date.now() < until)
        await new Promise(resolve => setTimeout(resolve, 5));
      expect(joined).toBe(1);
      expect(removed).toBe(1);
      expect(liveOwnerSignalState().phase).toBe('retrying');
      oldStatus?.('SUBSCRIBED'); // old channel ack AFTER its deadline
      oldEvents?.(deleted()); // old channel frame must not affect owners
      expect(liveOwnerSignalState().phase).toBe('retrying');
      expect(observed).toEqual([]);
    } finally { stop(); }
  });

  test('a late Supabase client promise cannot create an obsolete channel', async () => {
    ownerSignalDeps.enabled = () => true;
    ownerSignalDeps.joinDeadlineMs = 10;
    let resolve!: (client: unknown) => void;
    let created = 0;
    ownerSignalDeps.client = () => new Promise(r => { resolve = r; }) as never;
    ensureLiveOwnerGrantSignal();
    const until = Date.now() + 1000;
    while (liveOwnerSignalState().phase !== 'retrying' && Date.now() < until)
      await new Promise(r => setTimeout(r, 5));
    expect(liveOwnerSignalState().phase).toBe('retrying');
    resolve({ channel: () => { created++; throw Error('must not join'); } });
    await new Promise(r => setTimeout(r, 5));
    expect(created).toBe(0);
  });

  test('a confirmed join clears the deadline, and a late reset cannot resurrect it', async () => {
    ownerSignalDeps.enabled = () => true;
    ownerSignalDeps.joinDeadlineMs = 10;
    let removed = 0, created = 0, resolveRemoval!: () => void;
    let subscribe!: (s: string) => void;
    const channel = {
      on() { return this; },
      subscribe(cb: (s: string) => void) { subscribe = cb; cb('SUBSCRIBED'); return this; },
    };
    ownerSignalDeps.client = async () => ({
      channel: () => { created++; return channel; },
      removeChannel: () => { removed++; return new Promise<void>(r => { resolveRemoval = r; }); },
    }) as never;
    ensureLiveOwnerGrantSignal();
    await new Promise(r => setTimeout(r, 30));
    expect(liveOwnerSignalState().phase).toBe('subscribed');
    expect(liveOwnerSignalState().retryAttempts).toBe(0);
    expect(removed).toBe(0);
    subscribe('CHANNEL_ERROR');
    expect(removed).toBe(0); // cleanup starts on next microtask
    await new Promise(r => setTimeout(r, 5));
    expect(removed).toBe(1);
    expect(liveOwnerSignalState().phase).toBe('closing');
    for (let i = 0; i < 80; i++) ensureLiveOwnerGrantSignal();
    expect(created).toBe(1); // still removing; never overlap SDK channels
    _resetLiveOwnerGrantSignalForTests();
    resolveRemoval();
    await new Promise(r => setTimeout(r, 5));
    expect(liveOwnerSignalState().phase).toBe('idle'); // no stale retry
  });

  test('SDK removal errors release the cleanup lock and schedule a single backoff', async () => {
    ownerSignalDeps.enabled = () => true;
    ownerSignalDeps.joinDeadlineMs = 10;
    let removeCalls = 0;
    ownerSignalDeps.client = async () => ({
      channel: () => ({
        on() { return this; },
        subscribe(cb: (status: string) => void) {
          cb('TIMED_OUT');
          return this;
        },
      }),
      removeChannel: async () => { removeCalls++; throw Error('Realtime SDK closed'); },
    }) as never;
    ensureLiveOwnerGrantSignal();
    const until = Date.now() + 1000;
    while (liveOwnerSignalState().phase !== 'retrying' && Date.now() < until)
      await new Promise(r => setTimeout(r, 5));
    expect(removeCalls).toBe(1);
    expect(liveOwnerSignalState().phase).toBe('retrying');
    expect(liveOwnerSignalState().retryAttempts).toBe(1);
  });

  test('a broken observer cannot prevent other owners from receiving retirements', () => {
    const called: string[] = [];
    const bad=onRemoteGrantRetirement(() => { throw Error('do not expose payload'); });
    const good=onRemoteGrantRetirement(e => called.push(e.ownerId));
    const old=console.warn;
    let warnings=0;
    console.warn=()=>{warnings++;};
    try {
      expect(dispatchRemoteGrantRetirement(deleted())).toBe(true);
      expect(dispatchRemoteGrantRetirement({event:'different',payload:{owner_id:A}})).toBe(false);
      expect(called).toEqual([A]);
      expect(warnings).toBe(1);
    } finally { bad();good();console.warn=old; }
  });

  test('remote old-generation event stops A hub, but never B or newly reconsented A', async () => {
    process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS']='verified';
    process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL']='off';
    hubDeps.stream=(() => ({create:async()=>undefined,append:async()=>undefined,close:async()=>({})})) as never;
    hubDeps.open=(() => () => {}) as never;
    const authority=(generation:string)=>({generation,fingerprint:'0'.repeat(64),mayPublish:async()=>true});
    const oldA=hubFor({base:'http://streams.test/v1/stream',token:'private'},A,authority(OLD));
    const other=hubFor({base:'http://streams.test/v1/stream',token:'private'},B,authority(BG));
    expect(touchHub(A,oldA.id,authority(OLD))).toBe(true);
    expect(dispatchRemoteGrantRetirement(deleted())).toBe(true);
    expect(closeHubForGeneration(A,OLD)).toBe(false);
    expect(touchHub(A,oldA.id,authority(OLD))).toBe(false);
    expect(touchHub(B,other.id,authority(BG))).toBe(true);
    const renewed=hubFor({base:'http://streams.test/v1/stream',token:'private'},A,authority(NEW));
    dispatchRemoteGrantRetirement(replaced());
    expect(touchHub(A,renewed.id,authority(NEW))).toBe(true);
    expect(touchHub(B,other.id,authority(BG))).toBe(true);
  });

  test('remote old-generation event cancels only the matching in-flight direct upstream', async () => {
    liveDeps.server=async()=>new Promise(()=>undefined) as never; // capture active sockets, no provider I/O
    const auth=(generation:string)=>({generation,fingerprint:'0'.repeat(64),mayPublish:async()=>true});
    let endedOld=0, endedNew=0, endedB=0;
    const stopOld=openUpstream(A,()=>undefined,()=>endedOld++,auth(OLD));
    const stopNew=openUpstream(A,()=>undefined,()=>endedNew++,auth(NEW));
    const stopB=openUpstream(B,()=>undefined,()=>endedB++,auth(BG));
    try {
      dispatchRemoteGrantRetirement(replaced());
      expect(endedOld).toBe(1);
      expect(endedNew).toBe(0);
      expect(endedB).toBe(0);
      expect(closeLiveUpstreamsForGeneration(A,OLD)).toBe(0);
    } finally {stopOld();stopNew();stopB();}
  });

  test('subscription cannot start without BOTH independent rollout gates', async () => {
    let attempts=0;
    ownerSignalDeps.client=async()=>{attempts++;throw Error('unexpected subscriber');};
    // Use the real feature-flag policy, not a fake enabled seam.
    ownerSignalDeps.enabled=originals.enabled;
    delete process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS'];
    process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL']='enabled';
    ensureLiveOwnerGrantSignal();
    await tick();
    expect(attempts).toBe(0);
    process.env['ATLAS_FEDIZEN_DURABLE_GRANT_WITNESS']='verified';
    delete process.env['ATLAS_FEDIZEN_LIVE_REVOCATION_SIGNAL'];
    ensureLiveOwnerGrantSignal();
    await tick();
    expect(attempts).toBe(0);
  });
});
