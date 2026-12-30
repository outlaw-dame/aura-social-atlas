import { createFileRoute, notFound } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useEffect, useRef, useState } from 'react';
import { useAtlasAuth } from '@/components/social/AuthState';
import { semanticSessionMarker } from '@/lib/semantic/session-fence';
import { Button } from '@/components/ui/button';
import { recoverSigninCheck, finishSigninCheck, getSigninCheckEnabled, startSigninCheck } from '@/lib/fedizen-signin-check.functions';
import type { SigninCheckAnswers } from '@/lib/fedizen-signin-check.server';

const TITLE = 'Single-step sign-in check (staging) — Atlas';

export const Route = createFileRoute('/fedizen-sign-in-check')({
  head: () => ({ meta: [{ title: TITLE }, { name: 'description', content: 'Staging-only check for signing in to Atlas with one Fedizen consent.' }, { name: 'robots', content: 'noindex, nofollow' }] }),
  loader: async () => { if (!(await getSigninCheckEnabled())) throw notFound(); },
  component: SigninCheckPage,
});

/** The plan's questions, in its order, with how each answer reads. */
const ROWS: { label: string; read: (a: SigninCheckAnswers) => [string, boolean | null] }[] = [
  { label: 'Fedizen accepted identity and API scopes in one request', read: a => [a.tokenEndpoint === 'ok' ? 'yes' : a.tokenEndpoint, a.tokenEndpoint === 'ok'] },
  { label: 'One reply carried an access token and an ID token', read: a => [`access ${a.accessToken ? 'yes' : 'no'} · ID ${a.idToken ? 'yes' : 'no'}`, a.accessToken && a.idToken] },
  { label: 'ID token signature, issuer, audience, nonce and expiry', read: a => [a.idTokenCheck, a.idTokenCheck === 'valid'] },
  { label: 'Scopes granted (openid, profile, email, read, write, follow)', read: a => [a.scopeGranted, a.scopeGranted === 'all' ? true : a.scopeGranted === 'partial' ? false : null] },
  { label: 'Access token type is Bearer', read: a => [a.bearerToken ? 'yes' : 'no', a.bearerToken] },
  { label: 'ID token subject matches the current Bonfire sign-in', read: a => [a.matchesSignedInSubject === null ? 'not checked' : a.matchesSignedInSubject ? 'yes' : 'no', a.matchesSignedInSubject] },
  { label: 'UserInfo subject matches the ID token subject', read: a => [a.userInfoSubjectMatches === null ? 'not checked' : a.userInfoSubjectMatches ? 'yes' : 'no', a.userInfoSubjectMatches] },
  { label: 'The access token works on the Mastodon API (verify_credentials)', read: a => [a.restVerifyCredentials ? 'yes' : 'no', a.restVerifyCredentials] },
  { label: 'The access token reads Home (timelines/home)', read: a => [a.restHome ? 'yes' : 'no', a.restHome] },
  { label: 'The access token works on GraphQL (me)', read: a => [a.graphqlMe ? 'yes' : 'no', a.graphqlMe] },
  { label: 'ID token username = the API account', read: a => [a.sameAccountByUsername === null ? 'not checked' : a.sameAccountByUsername ? 'yes' : 'no', a.sameAccountByUsername] },
  { label: 'ID token subject = REST account ID', read: a => [a.subMatchesRestAccountId === null ? 'not checked' : a.subMatchesRestAccountId ? 'yes' : 'no', a.subMatchesRestAccountId] },
  { label: 'ID token subject = GraphQL account ID', read: a => [a.subMatchesGraphqlAccountId === null ? 'not checked' : a.subMatchesGraphqlAccountId ? 'yes' : 'no', a.subMatchesGraphqlAccountId] },
  { label: 'REST and GraphQL account IDs are equal', read: a => [a.restAndGraphqlSameId === null ? 'not checked' : a.restAndGraphqlSameId ? 'yes' : 'no', a.restAndGraphqlSameId] },
  { label: 'Same account as your current Fedizen connection', read: a => [a.matchesConnectedAccount === null ? 'no connection' : a.matchesConnectedAccount ? 'yes' : 'no', a.matchesConnectedAccount] },
  { label: 'Email in the ID token (verified)', read: a => [`${a.emailInIdToken ? 'yes' : 'no'}${a.emailVerified === null ? '' : a.emailVerified ? ' · verified' : ' · not verified'}`, a.emailInIdToken] },
  { label: 'Refresh token issued', read: a => [a.refreshToken ? 'yes' : 'no', a.refreshToken] },
  { label: 'Refresh token cleanup', read: a => [a.refreshCleanup, null] },
  { label: 'Access token cleanup', read: a => [a.accessCleanup, null] },
  { label: 'All token revocation requests accepted', read: a => [a.revoked ? 'yes' : 'no', a.revoked] },
];

const START_ERROR: Record<string, string> = {
  disabled: 'This check is switched off on this server.',
  origin: 'This address can’t run the check.',
  registration: 'Fedizen didn’t register Atlas’s check client (neither /api/v1/apps nor /openid/register).',
  storage: 'Atlas couldn’t save the check’s sign-in state.',
  identity: 'Sign in using the disposable Bonfire account before running this check.',
};
const FINISH_ERROR: Record<string, string> = {
  disabled: 'This check is switched off on this server.',
  expired: 'This check expired or was already used. Start again.',
  client: 'Atlas couldn’t finish the check.',
  identity: 'The Bonfire sign-in identity could not be verified. Start again.',
};

const recoveryMessage: Record<string, string> = {
  missing: 'Fedizen returned 404 for the token list. Support is unconfirmed.',
  denied: 'Fedizen denied token listing with this connection.',
  unavailable: 'Unable to verify the connection or read the token list.',
  connection: 'This check requires the original Bonfire connection.',
  ambiguous: 'The grant does not match the incident uniquely. Nothing changed.',
  incomplete: 'The list is incomplete. Nothing changed.',
  unsupported: 'Fedizen returned an unfamiliar token list. Nothing changed.',
  absent: 'No active access token for the diagnostic client was listed.',
  removed: 'Fedizen accepted invalidation and the access token disappeared from the list.',
  uncertain: 'Cleanup is unconfirmed. Inspect again before taking further action.',
};

function SigninCheckPage() {
  const { user, session, loading } = useAtlasAuth();
  const marker = user && session ? semanticSessionMarker(user.id, session.access_token) : null;
  const recover = useServerFn(recoverSigninCheck);
  const [inspection, setInspection] = useState<{ marker: string; owner: string; message: string; proof?: string } | null>(null);
  const current = inspection && marker === inspection.marker && user?.id === inspection.owner ? inspection : null;
  const start = useServerFn(startSigninCheck);
  const finish = useServerFn(finishSigninCheck);
  const ran = useRef(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [result, setResult] = useState<{ owner: string; marker: string; answers: SigninCheckAnswers } | null>(null);
  const answers = result && result.owner === user?.id && result.marker === marker ? result.answers : null;

  useEffect(() => {
    if (loading || ran.current || !user || !marker) return;
    const p = new URLSearchParams(window.location.search);
    const code = p.get('code'), state = p.get('state'), err = p.get('error');
    if (!code && !err) return;
    ran.current = true;
    window.history.replaceState(null, '', '/fedizen-sign-in-check');
    // Only allowlisted OAuth error codes are shown; never echo a provider's arbitrary description.
    if (err) { setNote(['access_denied', 'invalid_scope', 'invalid_request', 'unauthorized_client', 'unsupported_response_type', 'server_error', 'temporarily_unavailable'].includes(err) ? `Fedizen answered: ${err}` : 'Fedizen refused the check.'); return; }
    setBusy(true);
    finish({ data: { code: code!, state: state ?? '', expectedAtlasUserId: user.id } })
      .then(r => (r.ok ? setResult({ owner: user.id, marker, answers: r.answers }) : setNote(FINISH_ERROR[r.error] ?? FINISH_ERROR.client)))
      .catch(() => setNote(FINISH_ERROR.client))
      .finally(() => setBusy(false));
  }, [loading, user, marker, finish]);

  const inspect = async (proof?: string) => {
    if (!user || !marker || busy) return;
    setBusy(true); setInspection(null);
    const scope = { marker, owner: user.id };
    try {
      const r = await recover({ data: { expectedAtlasUserId: user.id, proof } });
      setInspection(typeof r === 'string'
        ? { ...scope, message: recoveryMessage[r] ?? recoveryMessage.unavailable }
        : { ...scope, proof: r.proof, message: 'One active access token matches the December 30 repeat check. Only this temporary token can be invalidated.' });
    } catch { setInspection({ ...scope, message: recoveryMessage.uncertain }); }
    finally { setBusy(false); }
  };

  const begin = async () => {
    if (!user || !marker) return;
    setBusy(true); setNote(null); setResult(null);
    try {
      const r = await start({ data: { origin: window.location.origin, expectedAtlasUserId: user.id } });
      if ('error' in r) { setNote(START_ERROR[r.error] ?? START_ERROR.storage); setBusy(false); } else window.location.assign(r.url);
    } catch { setNote(START_ERROR.storage); setBusy(false); }
  };

  return (
    <main className="mx-auto max-w-2xl p-6 text-foreground">
      <h1 className="font-serif text-3xl">Single-step sign-in check</h1>
      <p className="mt-2 text-sm text-muted-foreground">Staging only. Use a disposable Bonfire test account. This checks one consent for identity and API access, compares the provider subject with your current Bonfire sign-in, then attempts to revoke the temporary grant. No token or personal information is kept or shown.</p>
      {!loading && !user && <p className="mt-6 text-sm">Sign in to Atlas first.</p>}
      {user && marker && <section className="my-6 space-y-3 rounded-lg border p-4">
        <h2 className="font-medium">December 30 temporary grant</h2>
        <p className="text-sm">Inspect the existing connection without starting another consent. The list covers active access tokens only. Refresh token status remains unknown.</p>
        <Button variant="outline" disabled={busy} onClick={() => void inspect()}>Inspect temporary grant</Button>
        {current && <p role="status" className="text-sm">{current.message}</p>}
        {current?.proof && <Button disabled={busy} onClick={() => void inspect(current.proof)}>Invalidate temporary access token</Button>}
      </section>}
      {user && <Button className="mt-6" disabled={busy || answers?.revoked === false} onClick={begin}>{busy ? 'Working…' : answers ? 'Run again' : 'Start the check'}</Button>}
      {note && <p role="alert" className="mt-4 text-sm">{note}</p>}
      {answers && (
        <table className="mt-6 w-full text-sm">
          <tbody>
            {ROWS.map(row => { const [text, good] = row.read(answers); return (
              <tr key={row.label} className="border-b border-border">
                <td className="py-2 pr-4">{row.label}</td>
                <td className={`py-2 text-right font-medium ${good === true ? 'text-green-600 dark:text-green-400' : good === false ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>{text}</td>
              </tr>
            ); })}
          </tbody>
        </table>
      )}
      {answers && (answers.revoked
        ? <p className="mt-4 text-xs text-muted-foreground">You can now test repeat consent. This check does not test refresh rotation.</p>
        : <p role="alert" className="mt-4 text-sm">Stop testing. Cleanup is unconfirmed. Do not start another consent until the temporary grant is reviewed.</p>)}
    </main>
  );
}
