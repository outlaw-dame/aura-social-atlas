// Session state for Atlas accounts. One subscription, shared through context.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { clearKeptFeeds } from '@/lib/kept-feeds';
import { clearHomeCache } from '@/lib/home-timeline';
import { clearDeviceFeedCache, readDeviceCacheFence } from '@/lib/device-feed-cache';
import { broadcastDeviceCacheClear, subscribeDeviceCacheClears } from '@/lib/device-cache-signals';
import { supabase } from '@/integrations/supabase/client';
import { readOAuthError } from '@/lib/bonfire-auth';
import { observeSession } from '@/lib/auth-session';
import type { Session, User } from '@supabase/supabase-js';

export type AtlasProfile = {
  display_name: string | null;
  avatar_key: string | null;
  bio: string | null;
  featured_hashtags: string[];
  created_at: string;
};

type AuthState = {
  session: Session | null;
  user: User | null;
  profile: AtlasProfile | null;
  loading: boolean;
  signOut: () => Promise<void>;
  updateProfile: (patch: Partial<Pick<AtlasProfile, 'display_name' | 'avatar_key' | 'bio' | 'featured_hashtags'>>) => Promise<void>;
};

const AuthContext = createContext<AuthState | null>(null);

/**
 * Everything cached for an account that signed out (or was switched away from): every query whose key carries its
 * id — Home, notifications, messages, saved posts, circles, filters, AI settings, compose limits and the rest — is
 * cancelled and dropped, so nothing private stays in memory for whoever uses the device next.
 */
function forgetAccount(queryClient: ReturnType<typeof useQueryClient>, userId: string) {
  const mine = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey.includes(userId) };
  void queryClient.cancelQueries(mine).then(() => queryClient.removeQueries(mine));
}

export function AtlasAuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const previousUser = useRef<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profileRecord, setProfileRecord] = useState<{ userId: string; profile: AtlasProfile } | null>(null);
  const profile = profileRecord?.userId === session?.user.id ? profileRecord?.profile ?? null : null;
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // A failed OAuth round trip returns to the app origin with error params; show it on /auth.
    if (window.location.pathname !== '/auth' && readOAuthError(window.location.href)) {
      window.location.replace(`/auth${window.location.search}${window.location.hash}`);
      return;
    }
    return observeSession<Session>(
      notify => {
        const { data: sub } = supabase.auth.onAuthStateChange((_event, nextSession) => notify(nextSession));
        return () => sub.subscription.unsubscribe();
      },
      async () => {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        return data.session;
      },
      setSession,
      () => setLoading(false),
    );
  }, []);

  const userId = session?.user?.id;
  const currentUserId = useRef<string | null>(null);
  currentUserId.current = userId ?? null;

  // Check a durable fence when a suspended tab resumes. Browser processes
  // can miss BroadcastChannel and storage events during prolonged suspension.
  // The check is local IndexedDB, not a new Fedizen REST request.
  useEffect(() => {
    let checking = false;
    const inspect = async () => {
      if (document.hidden || checking) return;
      const uid = currentUserId.current;
      if (!uid) return;
      const baseline = queryClient.getQueryData<number | null>(['atlas-device-fence', uid]);
      if (typeof baseline !== 'number') return;
      checking = true;
      const current = await readDeviceCacheFence(uid);
      checking = false;
      if (currentUserId.current !== uid || current === baseline) return;
      // A different tab cleared the account, or disk has become unavailable.
      // In both cases discard previously authorized UI and demand fresh reads.
      clearHomeCache(uid); clearKeptFeeds(uid);
      void clearDeviceFeedCache(uid);
      forgetAccount(queryClient, uid);
    };
    const visible = () => { if (!document.hidden) void inspect(); };
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [queryClient]);

  // A second tab can sign out or replace the Fedizen grant without this tab
  // receiving a React auth event immediately. Invalidate synchronously in
  // memory and durably on disk; never share posts or credentials over the bus.
  useEffect(() => subscribeDeviceCacheClears(uid => {
    clearHomeCache(uid); clearKeptFeeds(uid);
    void clearDeviceFeedCache(uid);
    forgetAccount(queryClient, uid);
  }), [queryClient]);

  useEffect(() => {
    const priorId = previousUser.current;
    previousUser.current = userId ?? null;
    if (priorId && priorId !== userId) {
      // Home kept on this device for the prior account goes too (signing out, or switching account).
      clearHomeCache(priorId); clearKeptFeeds(priorId); void clearDeviceFeedCache(priorId);
      forgetAccount(queryClient, priorId);
      broadcastDeviceCacheClear(priorId);
    }
  }, [userId, queryClient]);

  useEffect(() => {
    let cancelled = false;
    if (!userId) {
      setProfileRecord(null);
      return;
    }
    supabase
      .from('profiles')
      .select('display_name, avatar_key, bio, featured_hashtags, created_at')
      .eq('id', userId)
      .maybeSingle()
      .then(({ data }) => {
        if (!cancelled) setProfileRecord(data ? { userId, profile: data as AtlasProfile } : null);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const signOut = async () => {
    if (session?.user.id) {
      clearHomeCache(session.user.id); clearKeptFeeds(session.user.id); forgetAccount(queryClient, session.user.id);
      // Complete account-scoped disk purge before auth state redirects or this page unloads.
      // The cache implementation tolerates unavailable/blocked IndexedDB.
      await clearDeviceFeedCache(session.user.id);
      broadcastDeviceCacheClear(session.user.id);
      // The semantic index holds posts this account was shown: it goes with the account (the downloaded model stays).
      const uid = session.user.id;
      void import('@/lib/semantic/index-store').then(m => m.clearIndex(uid)).catch(() => {});
    }
    await supabase.auth.signOut();
    setSession(null);
    setProfileRecord(null);
  };

  const updateProfile: AuthState['updateProfile'] = async (patch) => {
    if (!userId) return;
    const { data, error } = await supabase
      .from('profiles')
      .update(patch)
      .eq('id', userId)
      .select('display_name, avatar_key, bio, featured_hashtags, created_at')
      .single();
    if (error) throw error;
    setProfileRecord({ userId, profile: data as AtlasProfile });
  };

  return (
    <AuthContext.Provider value={{ session, user: session?.user ?? null, profile, loading, signOut, updateProfile }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAtlasAuth() {
  const state = useContext(AuthContext);
  if (!state) throw new Error('AtlasAuthProvider is required');
  return state;
}
