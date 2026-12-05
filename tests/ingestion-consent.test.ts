import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ingestionConsentFor, requestedIngestionScope, ingestionConsentMatches } from '../src/lib/ingestion-consent.server';
import { parseFedizenReadGrant } from '../src/lib/fedizen.server';

const owner='12345678-1234-4234-8234-123456789abc';
const env={ATLAS_INGESTION_CONSENT:'enabled',ATLAS_INGESTION_OWNER_ID:owner,ATLAS_INGESTION_HANDLE:'ingestion@fedizen.net'};
describe('dedicated read-only ingestion consent',()=>{
  test('only explicitly configured owner requests read; ordinary consent unchanged',()=>{
    expect(requestedIngestionScope(ingestionConsentFor(owner,env))).toBe('read');
    expect(requestedIngestionScope(ingestionConsentFor('other',env))).toBe('read write follow');
    expect(requestedIngestionScope(ingestionConsentFor(owner,{}))).toBe('read write follow');
    expect(requestedIngestionScope(ingestionConsentFor(owner,{...env,ATLAS_INGESTION_HANDLE:'ingestion@mastodon.social'}))).toBeNull();
  });
  test('rejects wrong account and any unknown or write-capable provider scope',()=>{
    const consent=ingestionConsentFor(owner,env);
    expect(ingestionConsentMatches(consent,'ingestion','read')).toBe(true);
    expect(ingestionConsentMatches(consent,'someone','read')).toBe(false);
    for(const scope of ['read write','read follow','read write:follows','read unknown','read:statuses',''])
      expect(ingestionConsentMatches(consent,'ingestion',scope)).toBe(false);
    const omitted=parseFedizenReadGrant({access_token:'test'});
    expect(omitted).not.toBeNull();
    expect(ingestionConsentMatches(consent,'ingestion',omitted!.scope)).toBe(false);
  });
  test('callback checks exact designated identity before grant persistence',()=>{
    const src=readFileSync('src/lib/fedizen.server.ts','utf8');
    const finish=src.slice(src.indexOf('export async function finishConnect'),src.indexOf('export async function connectionFor'));
    expect(finish.indexOf('ingestionConsentMatches(ingestionConsentFor(userId')).toBeGreaterThan(finish.indexOf('verifyFedizenReadGrant'));
    expect(finish.indexOf('ingestionConsentMatches(ingestionConsentFor(userId')).toBeLessThan(finish.indexOf('beginConnectionChange(userId'));
    expect(src).toContain("response_type: 'code', scope, state,");
  });
});
