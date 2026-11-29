import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import type { Voice } from '@/lib/voices';
import { getTranslationKeys, translateWithDeepl } from '@/lib/translation.functions';
import { browserCode, browserLanguages, deeplSource, deeplTarget, languageName, sameLanguage, targetLocaleOf } from '@/lib/translation/languages';
import { targetOf, useTranslationPrefs } from '@/lib/translation/prefs';
import { canTranslateOnDevice, detectLanguage, onDeviceStatus, translateOnDevice } from '@/lib/translation/on-device';
import { acceptVoiceCopy, getVoiceCopy, mayContinueVoiceTranslation, protectVoiceTokens, putVoiceCopy, type VoiceCopyTranslation } from '@/lib/translation/voice-copy-cache';
import { linkifyHashtags } from '@/lib/hashtags';
import { NetworkBadge } from '@/lib/networks';
import { compactCount } from '@/lib/voices-format';
import { useAtlasAuth } from './AuthState';
import { useAiRunner } from './useIntelligence';

type Engine = VoiceCopyTranslation['via'];
type Result = { texts: string[]; via: Engine } | null;
export type VoiceTranslationService = {
  enabled: boolean;
  auto: boolean;
  hasEngine: boolean;
  /** Non-secret, per-account generation/consent/locale fence. */
  scope: string;
  target: string;
  translate: (texts: string[], source: string | undefined, manual: boolean, permitted: () => boolean) => Promise<Result>;
};

/** Every translation preference is already shared with posts in Settings → Intelligence.
 * navigator.languages reflects browser/device preference, and the browser fires
 * languagechange after it changes. An explicit app target takes precedence. */
export function useVoiceTranslationService(): VoiceTranslationService {
  const prefs = useTranslationPrefs();
  const [browsers, setBrowsers] = useState<string[]>(['en']);
  useEffect(() => {
    // Keep original BCP 47 tags; normalizing them here discards en-GB
    // and pt-PT before the regional provider and cache key can use them.
    const refresh = () => setBrowsers([...(navigator.languages?.length ? navigator.languages : [navigator.language])]);
    refresh();
    window.addEventListener('languagechange', refresh);
    return () => window.removeEventListener('languagechange', refresh);
  }, []);
  const target = targetLocaleOf(targetOf(prefs, browserLanguages(browsers)), browsers);
  const { user } = useAtlasAuth();
  const ai = useAiRunner();
  const deeplFn = useServerFn(translateWithDeepl);
  const keysFn = useServerFn(getTranslationKeys);
  const keys = useQuery({
    queryKey: ['translation-keys', user?.id],
    queryFn: () => keysFn(),
    enabled: !!user && prefs.enabled && prefs.cloud === 'deepl',
    staleTime: 5 * 60_000,
  });
  const device = prefs.useDevice && canTranslateOnDevice();
  const cloud = !!user && ((prefs.cloud === 'deepl' && !!keys.data?.deepl) ||
    (prefs.cloud === 'ai' && ai.ready));
  // New provider, permissions, account or locale invalidates pending work.
  const scope = JSON.stringify([user?.id ?? null, target, prefs.enabled, prefs.auto,
    prefs.autoCloud, prefs.cloud, prefs.useDevice, device, cloud]);
  const translate = useCallback(async (texts: string[], source: string | undefined, manual: boolean, permitted: () => boolean): Promise<Result> => {
    if (!permitted() || !prefs.enabled || !texts.length || texts.length > 6 || texts.some(t => !t || t.length > 1800)) return null;
    if (device && source) {
      const from = browserCode(source), to = browserCode(target);
      if (!sameLanguage(from, to)) {
        const ready = manual || await onDeviceStatus(from, to) === 'available';
        if (!permitted()) return null;
        if (ready) {
          const result = await translateOnDevice(texts, from, to).catch(() => ({ error: 'failed' as const }));
          if ('texts' in result) {
            const valid = acceptVoiceCopy(result.texts, texts.length);
            if (valid) return { texts: valid, via: 'device' };
          }
        }
      }
    }
    // Public descriptions leave the device only when the person explicitly
    // chose that provider, and enabled cloud auto-translation (or tapped).
    if (!permitted() || !cloud || !user || (!manual && !prefs.autoCloud)) return null;
    if (prefs.cloud === 'deepl') {
      const response = await deeplFn({ data: {
        expectedAtlasUserId: user.id, texts,
        target: deeplTarget(target, target),
        ...(source ? { source: deeplSource(source) } : {}),
      } }).catch(() => ({ error: 'unavailable' as const }));
      if ('texts' in response) {
        const valid = acceptVoiceCopy(response.texts, texts.length);
        if (valid) return { texts: valid, via: 'deepl' };
      }
    } else if (prefs.cloud === 'ai') {
      const response = await ai.translate({ texts, target, ...(source ? { source } : {}) }, permitted).catch(() => ({ error: 'unavailable' as const }));
      if ('texts' in response) {
        const valid = acceptVoiceCopy(response.texts, texts.length);
        if (valid) return { texts: valid, via: 'ai' };
      }
    }
    return null;
  }, [prefs.enabled, prefs.autoCloud, prefs.cloud, device, cloud, target, user, deeplFn, ai]);
  return useMemo(() => ({
    enabled: prefs.enabled, auto: prefs.enabled && prefs.auto && (device || (cloud && prefs.autoCloud)),
    hasEngine: prefs.enabled && (device || cloud), scope, target, translate,
  }), [prefs.enabled, prefs.auto, prefs.autoCloud, device, cloud, scope, target, translate]);
}

type Field = 'bio' | 'topic';
type Group = { source?: string; fields: Field[]; texts: string[] };
/** A bio might be Japanese while Atlas's topic label is English. Never ask a
 * single source-language translation request to treat them as identical. */
export function voiceCopyGroups(voice: Pick<Voice, 'bio' | 'topic'>, target: string, bioSource: string | null): Group[] {
  const groups: Group[] = [];
  const add = (field: Field, source: string | undefined, text: string) => {
    const group = groups.find(g => g.source === source);
    if (group) { group.fields.push(field); group.texts.push(text); }
    else groups.push({ source, fields: [field], texts: [text] });
  };
  if (voice.bio.trim() && (!bioSource || !sameLanguage(bioSource, target))) add('bio', bioSource || undefined, voice.bio);
  // Topic names in Atlas's curated catalog are written in English. When a
  // user's preferred target is English, they need no translation at all.
  if (voice.topic.trim() && !sameLanguage('en', target)) add('topic', 'en', voice.topic);
  return groups;
}

let active = 0;
const waiting: (() => void)[] = [];
/** Avoid a burst of paid translations when six cards rotate together. */
async function limited<T>(work: () => Promise<T>, alive: () => boolean): Promise<T | null> {
  if (active >= 2) {
    if (waiting.length >= 12) return null;
    await new Promise<void>(resolve => waiting.push(resolve));
  }
  if (!alive()) { waiting.shift()?.(); return null; }
  active++;
  try { return await work(); }
  finally { active--; waiting.shift()?.(); }
}

export function VoiceCopy({ voice, service, phone = false }: {
  voice: Voice; service: VoiceTranslationService; phone?: boolean;
}) {
  const input = useMemo(() => ({
    handle: voice.handle, bio: voice.bio, topic: voice.topic, target: service.target,
  }), [voice.handle, voice.bio, voice.topic, service.target]);
  const key = JSON.stringify(input);
  const currentRequest = useRef({ key, service });
  // Layout commit updates this before queued promise continuations can run
  // against newly committed account or consent settings.
  useLayoutEffect(() => { currentRequest.current = { key, service }; }, [key, service]);
  const [visible, setVisible] = useState(false);
  const observer = useRef<IntersectionObserver | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!el) { setVisible(false); return; }
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    observer.current = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { setVisible(true); observer.current?.disconnect(); }
    }, { rootMargin: '150px 0px' });
    observer.current.observe(el);
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [found, setFound] = useState<{ key: string; source: string | null } | null>(null);
  const source = found?.key === key ? found.source : undefined;
  useEffect(() => {
    if (!visible || !service.enabled) return;
    if (!voice.bio.trim()) { setFound({ key, source: null }); return; }
    let keep = true;
    void detectLanguage(voice.bio).then(result => {
      if (keep) setFound({ key, source: result });
    }).catch(() => { if (keep) setFound({ key, source: null }); });
    return () => { keep = false; };
  }, [key, visible, voice.bio, service.enabled]);

  const [saved, setSaved] = useState<{ key: string; translation: VoiceCopyTranslation } | null>(null);
  const translation = saved?.key === key && service.enabled ? saved.translation : null;
  const [original, setOriginal] = useState(false);
  const [status, setStatus] = useState<{ key: string; scope: string; busy: boolean; failed?: boolean } | null>(null);
  const attempted = useRef<string | null>(null);
  const attemptKey = JSON.stringify([key, service.scope]);
  // Consent/provider changes invalidate the previous operation's spinner, even
  // when the creator copy and target locale have not changed.
  useEffect(() => { setStatus(null); }, [service.scope]);
  useEffect(() => {
    const cached = service.enabled ? getVoiceCopy(input) : null;
    setSaved(cached ? { key, translation: cached } : null);
    setOriginal(false);
    setStatus(null);
  }, [key, service.enabled]);

  const run = useCallback(async (manual: boolean) => {
    const started = { key, scope: service.scope };
    const allowed = () => mayContinueVoiceTranslation(started, {
      key: currentRequest.current.key,
      scope: currentRequest.current.service.scope,
      enabled: currentRequest.current.service.enabled,
    }, alive.current);
    if (!allowed() || source === undefined || !service.hasEngine) return;
    const groups = voiceCopyGroups(input, service.target, source);
    if (!groups.length) return;
    setStatus({ key, scope: service.scope, busy: true });
    const answer: VoiceCopyTranslation = { bio: input.bio, topic: input.topic, via: 'device' };
    let fromEngine: Engine | null = null;
    const result = await limited(async () => {
      for (const group of groups) {
        // Every group can be a separate, paid cloud call; a setting change
        // while the previous group was in flight must prevent the next one.
        if (!allowed()) return null;
        const protectedFields = group.texts.map(protectVoiceTokens);
        const response = await currentRequest.current.service.translate(
          protectedFields.map(x => x.prepared), group.source, manual, allowed,
        );
        if (!allowed() || !response) return null;
        const restored = response.texts.map((s, i) => protectedFields[i]!.restore(s));
        if (restored.some(s => !s)) return null;
        group.fields.forEach((field, i) => { answer[field] = restored[i]!; });
        fromEngine = fromEngine && fromEngine !== response.via ? 'mixed' : response.via;
      }
      return { ...answer, via: fromEngine ?? 'device' };
    }, allowed);
    // A slow response for an old locale/owner must not replace a newer card's
    // translation or busy indicator. Only committed, current data is shown.
    if (!allowed()) return;
    if (result) {
      putVoiceCopy(input, result);
      setSaved({ key, translation: result });
      setOriginal(false);
      setStatus(null);
    } else setStatus({ key, scope: service.scope, busy: false, failed: manual });
  }, [key, input, source, service]);

  useEffect(() => {
    if (!visible || source === undefined || !service.auto || !service.hasEngine ||
      translation || attempted.current === attemptKey ||
      (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    attempted.current = attemptKey;
    void run(false);
  }, [attemptKey, visible, source, service.auto, service.hasEngine, translation, run]);

  const translated = !!translation && !original;
  const topic = translated ? translation.topic : voice.topic;
  const bio = translated ? translation.bio : voice.bio;
  const needs = source !== undefined && voiceCopyGroups(input, service.target, source).length > 0;
  const busy = status?.key === key && status.scope === service.scope && status.busy;
  const failed = status?.key === key && status.scope === service.scope && status.failed;
  const control = (action: () => void) => (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault(); e.stopPropagation(); action();
  };
  return <div ref={ref} className={phone ? undefined : 'min-w-0'}>
    <span className={phone ? 'atlas-voice-meta' : 'mt-1 flex items-center gap-1 text-[10px] text-muted-foreground'}>
      <NetworkBadge network={voice.network} /> · {compactCount(voice.followers) ? `${compactCount(voice.followers)} followers · ` : ''}<span lang={translated ? service.target : undefined}>{topic}</span>
    </span>
    {bio && (phone
      ? <span className="atlas-voice-bio" lang={translated ? service.target : undefined}>{bio}</span>
      : <p className="mt-2 text-xs leading-relaxed text-muted-foreground" lang={translated ? service.target : undefined}>{linkifyHashtags(bio)}</p>)}
    {translation && service.enabled
      ? <button type="button" className="mt-1 block text-[10px] text-muted-foreground underline" onClick={control(() => setOriginal(v => !v))}>
        {original ? 'Show translation' : `Translated into ${languageName(service.target)} · Show original`}
      </button>
      : busy ? <span role="status" className="mt-1 block text-[10px] text-muted-foreground">Translating…</span>
        : needs && service.enabled && !service.hasEngine
          ? <span className="mt-1 block text-[10px] text-muted-foreground">Translation needs a service in Settings → Intelligence.</span>
          : needs && service.enabled && service.hasEngine
            ? <button type="button" className="mt-1 block text-[10px] text-muted-foreground underline" onClick={control(() => { attempted.current = attemptKey; void run(true); })}>
              {failed ? 'Retry translation' : 'Translate'}
            </button>
            : null}
  </div>;
}
