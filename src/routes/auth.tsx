import { useEffect, useRef, useState } from 'react';
import { friendlyBonfireError, isEmbeddedPreview, readOAuthError, standaloneAuthUrl } from '@/lib/bonfire-auth';
import { createFileRoute } from '@tanstack/react-router';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Compass } from 'lucide-react';

export const Route = createFileRoute('/auth')({
  head: () => ({
    meta: [
      { title: 'Sign in · Atlas' },
      { name: 'description', content: 'Sign in to Atlas to follow creators, save stories and use the composer.' },
      { property: 'og:title', content: 'Sign in · Atlas' },
      { property: 'og:description', content: 'Sign in to Atlas to follow creators, save stories and use the composer.' },
      { property: 'og:type', content: 'website' },
      { name: 'twitter:card', content: 'summary' },
    ],
  }),
  component: AuthPage,
});

function AuthPage() {
  const [error, setError] = useState<string | null>(null);
  const [embeddedHref, setEmbeddedHref] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  useEffect(() => {
    const returned = readOAuthError(window.location.href);
    if (returned) {
      setError(friendlyBonfireError(`${returned.code} ${returned.description}`));
      window.history.replaceState(null, '', '/auth');
    }
    if (isEmbeddedPreview()) setEmbeddedHref(standaloneAuthUrl(window.location.origin));
  }, []);

  // Bonfire is the sole public sign-in and account creation authority.
  const bonfireSignIn = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setError(null);
    setBusy(true);
    try {
      const { beginBonfireSignIn } = await import('@/lib/bonfire-signin');
      const failure = await beginBonfireSignIn(
        window.location.origin,
        options => supabase.auth.signInWithOAuth(options),
      );
      if (failure) setError(failure);
    } catch {
      setError('Couldn’t start Bonfire sign-in. Please try again.');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <main className="relative grid min-h-dvh place-items-center bg-background px-4 py-10 text-foreground">
      <div className="w-full max-w-sm rounded-3xl border border-border bg-card p-6 text-card-foreground shadow-lg">
        <div className="flex items-center justify-center gap-2 pb-2">
          <Compass className="size-7 text-accent" strokeWidth={1.5} />
          <span className="font-semibold">Atlas</span>
        </div>
        <div className="space-y-4">
          <h1 className="text-center text-xl font-semibold">Sign in with Bonfire</h1>
          <p className="text-center text-sm text-muted-foreground">Use your Fedizen account. No separate Atlas account is needed.</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {embeddedHref ? (
            <Button asChild className="w-full rounded-full">
              <a href={embeddedHref} target="_blank" rel="noopener noreferrer">Open Atlas in a new tab to sign in</a>
            </Button>
          ) : (
            <Button type="button" className="w-full rounded-full" disabled={busy} onClick={() => void bonfireSignIn()}>
              {busy ? 'Opening Bonfire…' : 'Continue with Bonfire (Fedizen.net)'}
            </Button>
          )}
          <p className="text-center text-xs text-muted-foreground">
            Don’t have a Bonfire account? <a className="underline" href="https://fedizen.net" target="_blank" rel="noopener noreferrer">Visit Fedizen</a>.
          </p>
        </div>
      </div>
    </main>
  );
}
