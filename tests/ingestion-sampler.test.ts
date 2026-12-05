import { describe, expect, test } from 'bun:test';
import { ingestionConfig, ingestionGrantAllowed, sampleIngestionPages, IngestionSampler } from '../src/lib/ingestion-sampler.server';

const env = {
  ATLAS_INGESTION_SAMPLE: 'verified',
  ATLAS_INGESTION_CONSENT: 'enabled',
  ATLAS_INGESTION_OWNER_ID: '12345678-1234-4234-8234-123456789abc',
  ATLAS_INGESTION_HANDLE: 'ingestion@fedizen.net',
  ATLAS_INGESTION_RELAY_ACTORS: 'https://relay.fedi.buzz/tag/technology,https://relay.fedi.buzz/instance/mastodon.social',
};
const at = '2026-12-04T00:00:00Z';
describe('bounded ingestion sampler', () => {
  test('requires explicit exact config and dedicated read-only grant', () => {
    const config = ingestionConfig(env)!;
    expect(config.subscriptions.size).toBe(2);
    expect(ingestionGrantAllowed(config,{account_handle:'ingestion',scope:'read'})).toBe(true);
    for (const scope of ['read write follow','read write:follows','read:statuses','',undefined])
      expect(ingestionGrantAllowed(config,{account_handle:'ingestion',scope})).toBe(false);
    expect(ingestionGrantAllowed(config,{account_handle:'someone',scope:'read'})).toBe(false);
    for (const input of ['https://other.org/tag/technology','https://relay.fedi.buzz/tag/Tech','https://relay.fedi.buzz/instance/foo..bar','https://relay.fedi.buzz/tag/technology?x=1','https://relay.fedi.buzz/language/en'])
      expect(ingestionConfig({...env,ATLAS_INGESTION_RELAY_ACTORS:input})).toBeNull();
    expect(ingestionConfig({...env,ATLAS_INGESTION_SAMPLE:undefined})).toBeNull();
  });
  test('two fixed routes maximum and incomplete coverage surfaced', async () => {
    const calls: string[] = [];
    const result = await sampleIngestionPages(async path => {
      calls.push(path); return {status:200,data:[],next:'opaque-id'};
    },new Set(),at);
    expect(calls).toEqual(['/api/v1/timelines/home?limit=20','/api/v1/timelines/home?limit=20&max_id=opaque-id']);
    expect(result).toEqual({state:'ready',candidates:[],limited:true});
  });
  test('does not dispatch injected cursors or publish partial failed batches', async () => {
    let calls=0;
    const invalid = await sampleIngestionPages(async () => {
      calls++; return {status:200,data:[],next:'https://evil.org/path'};
    },new Set(),at);
    expect(calls).toBe(1);
    expect(invalid).toEqual({state:'ready',candidates:[],limited:true});
    calls=0;
    expect(await sampleIngestionPages(async () => ++calls===1 ? {status:200,data:[],next:'ok'} : {status:429,data:[]},new Set(),at)).toEqual({state:'unavailable'});
    expect(calls).toBe(2);
  });
  test('coalesces overlapping runs and backs off failures', async () => {
    let now=0, calls=0;
    const sampler = new IngestionSampler(async () => { calls++; return {state:'unavailable'}; }, () => now);
    await Promise.all([sampler.run(),sampler.run()]);
    expect(calls).toBe(1);
    now=60_000; expect(await sampler.run()).toEqual({state:'deferred'});
    now=120_000; await sampler.run(); expect(calls).toBe(2);
    now=300_000; expect(await sampler.run()).toEqual({state:'deferred'});
    now=360_000; await sampler.run(); expect(calls).toBe(3);
  });
});
