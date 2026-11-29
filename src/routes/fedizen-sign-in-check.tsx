import { createFileRoute, notFound } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useEffect, useRef, useState } from 'react';
import { useAtlasAuth } from '@/components/social/AuthState';
import { Button } from '@/components/ui/button';
import { finishSigninCheck, getSigninCheckEnabled, startSigninCheck } from '@/lib/fedizen-signin-check.functions';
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
  { label: 'Scopes granted (openid, read, write, follow)', read: a => [a.scopeGranted, a.scopeGranted === 'all' ? true : a.scopeGranted === 'partial' ? false : null] },
  { label: 'The access token works on the Mastodon API (verify_credentials)', read: a => [a.restVerifyCredentials ? 'yes' : 'no', a.restVerifyCredentials] },
  { label: 'The access token reads Home (timelines/home)', read: a => [a.restHome ? 'yes' : 'no', a.restHome] },
  { label: 'The access token works on GraphQL (me)', read: a => [a.graphqlMe ? 'yes' : 'no', a.graphqlMe] },
  { label: 'ID token username = the API account', read: a => [a.sameAccountByUsername === null ? 'not checked' : a.sameAccountByUsername ? 'yes' : 'no', a.sameAccountByUsername] },
  { label: 'ID token subject = the account id', read: a => [a.subIsAccountId === null ? 'not checked' : a.subIsAccountId ? 'yes' : 'no', a.subIsAccountId] },
  { label: 'Same account as your current Fedizen connection', read: a => [a.matchesConnectedAccount === null ? 'no connection' : a.matchesConnectedAccount ? 'yes' : 'no', a.matchesConnectedAccount] },
  { label: 'Email in the ID token (verified)', read: a => [`${a.emailInIdToken ? 'yes' : 'no'}${a.emailVerified === null ? '' : a.emailVerified ? ' · verified' : ' · not verified'}`, a.emailInIdToken] },
  { label: 'Refresh token issued', read: a => [a.refreshToken ? 'yes' : 'no', a.refreshToken] },
  { label: 'Check grant revoked afterwards', read: a => [a.revoked ? 'yes' : 'no', a.revoked] },
  { label: 'Atlas can mint a session on the server', read: a => [a.sessionMinted === null ? 'not checked' : a.sessionMinted ? 'yes' : 'no', a.sessionMinted] },
];

const START_ERROR: Record<string, string> = {
  disabled: 'This check is switched off on this server.',
  origin: 'This address can’t run the check.',
  registration: 'Fedizen didn’t register Atlas’s check client (neither /api/v1/apps nor /openid/register).',
  storage: 'Atlas couldn’t save the check’s sign-in state.',
};
const FINISH_ERROR: Record<string, string> = {
  disabled: 'This check is switched off on this server.',
  expired: 'This check expired or was already used. Start again.',
  client: 'Atlas couldn’t finish the check.',
};

function SigninCheckPage() {
  const { user, loading } = useAtlasAuth();
  const start = useServerFn(startSigninCheck);
  const finish = useServerFn(finishSigninCheck);
  const ran = useRef(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [answers, setAnswers] = useState<SigninCheckAnswers | null>(null);

  useEffect(() => {
    if (loading || ran.current || !user) return;
    const p = new URLSearchParams(window.location.search);
    const code = p.get('code'), state = p.get('state'), err = p.get('error');
    if (!code && !err) return;
    ran.current = true;
    window.history.replaceState(null, '', '/fedizen-sign-in-check');
    // Fedizen's own error words (e.g. invalid_scope) are what the check is for; they carry no secrets.
    if (err) { setNote(`Fedizen answered: ${err.slice(0, 60)}${p.get('error_description') ? ` (${p.get('error_description')!.slice(0, 160)})` : ''}`); return; }
    setBusy(true);
    finish({ data: { code: code!, state: state ?? '', expectedAtlasUserId: user.id } })
      .then(r => (r.ok ? setAnswers(r.answers) : setNote(FINISH_ERROR[r.error] ?? FINISH_ERROR.client)))
      .catch(() => setNote(FINISH_ERROR.client))
      .finally(() => setBusy(false));
  }, [loading, user, finish]);

  const begin = async () => {
    if (!user) return;
    setBusy(true); setNote(null);
    try {
      const r = await start({ data: { origin: window.location.origin, expectedAtlasUserId: user.id } });
      if ('error' in r) { setNote(START_ERROR[r.error] ?? START_ERROR.storage); setBusy(false); } else window.location.assign(r.url);
    } catch { setNote(START_ERROR.storage); setBusy(false); }
  };

  return (
    <main className="mx-auto max-w-2xl p-6 text-foreground">
      <h1 className="font-serif text-3xl">Single-step sign-in check</h1>
      <p className="mt-2 text-sm text-muted-foreground">Staging only. Asks Fedizen once for both who you are and API access, answers yes or no, then revokes that grant. Nothing it receives is kept or shown.</p>
      {!loading && !user && <p className="mt-6 text-sm">Sign in to Atlas first.</p>}
      {user && <Button className="mt-6" disabled={busy} onClick={begin}>{busy ? 'Working…' : answers ? 'Run again' : 'Start the check'}</Button>}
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
      {answers && <p className="mt-4 text-xs text-muted-foreground">Run it a second time to see whether Fedizen remembers your consent (no consent screen the second time).</p>}
    </main>
  );
}
