import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { Languages } from 'lucide-react';
import type { FedizenPost, PostArticle } from '@/lib/fedizen-feed';
import { getInstanceTranslationSupport, getTranslationKeys, translateWithDeepl, translateWithInstance, verifyPublicTranslationPost } from '@/lib/translation.functions';
import type { InstanceTranslationPatch } from '@/lib/translation/instance';
import { postTranslationCacheKey } from '@/lib/translation/cache-key';
import { translationPayloadDigest } from '@/lib/translation/public-proof';
import { browserCode, deeplSource, deeplTarget, languageName, TARGET_LANGUAGES } from '@/lib/translation/languages';
import { targetOf, useTranslationPrefs } from '@/lib/translation/prefs';
import { canLeaveDevice, engines, noEngine, offer, type Engine } from '@/lib/translation/plan';
import { detectionText, previewDetectionText, textsJob, translationJob, type Mode } from '@/lib/translation/segments';
import { canTranslateOnDevice, detectLanguage, onDeviceStatus, translateOnDevice } from '@/lib/translation/on-device';
import { PROVIDERS } from '@/lib/intelligence/providers';
import { useAtlasAuth } from './AuthState';
import { useAiRunner, useIntelligence } from './useIntelligence';
import { mayDispatchTranslation, TranslationQueue, TranslationSessionCache } from '@/lib/translation/work-budget';

/**
 * Translating a post where it's shown (PostContent on desktop, MobilePostContent on the phone): its language (the
 * author's, else detected on this device once the post is on screen), the Translate button, automatic translation as
 * it comes into view, and the translated post shown in place of the original with "Show original" (lib/translation).
 */

type Done = { texts: string[]; mode: Mode; engine: Engine; detected?: string; instancePatch?: InstanceTranslationPatch };
/** Instance translation is explicitly requested per status; never on a preview or automatic feed scan. */
/** Session-only, owner-and-source-scoped. Prevent infinite retention of private posts. */
const made = new TranslationSessionCache<Done>(128, 250_000);
const detected = new TranslationSessionCache<string | null>(160, 100_000);
/** Cloud work is bounded across every card in a thread and preview; devices run one automatic job at a time. */
const cloudQueue = new TranslationQueue(2, 12);
const deviceQueue = new TranslationQueue(1, 12);

export type PostTranslation = {
  /** Put on the post's element: language detection and automatic translation wait until it's on screen. */
  ref: (el: HTMLElement | null) => void;
  /** The post to draw: the translation, or the original. */
  shown: FedizenPost;
  /** The language of what's drawn, for `lang`. */
  shownLang?: string;
  line: TranslationLine | null;
};

export type TranslationLine =
  | { kind: 'offer'; source: string; download: boolean; run: () => void }
  | { kind: 'busy'; source: string }
  | { kind: 'done'; source: string; via: string; original: boolean; toggle: () => void; retranslate: (lang: string) => void }
  | { kind: 'problem'; source: string; message: string; settings: boolean; run: () => void };

const PROBLEM: Record<string, string> = {
  'bad-key': 'The translation key was refused.', quota: 'Your DeepL allowance for this period is used up.', 'rate-limited': 'Too many translations just now. Try again shortly.',
  'too-long': 'This post is too long to translate in one go.', unsupported: 'This language pair can’t be translated.', 'no-key': 'Add a key in Settings → Intelligence to translate with it.',
  'no-ai': 'Turn on Intelligence with a key to translate with it.', 'device-off': 'Translating on this device is off. Turn it on, or choose a service, in Settings → Intelligence.',
  private: 'Followers-only and direct posts stay on your device. This browser has no built-in translator.',
  'audience-unverified': 'Atlas could not verify this post is public. Refresh it and try again; private posts never go to a translation service.',
  'post-changed': 'The post has changed since it was loaded. Refresh it before translating.',
  'post-unavailable': 'Fedizen could not verify this post right now. Try again later.',
  'not-connected': 'Connect your Fedizen account to verify this post before translating.',
  'unsupported-instance': 'Fedizen does not expose a supported translation API yet. Choose DeepL, your AI provider, or on-device translation in Settings.',
  'unsupported-language': 'Your instance cannot translate this language pair or declined the request. Try a different target or service.',
  'no-instance-status': 'This post is not available as a status on your connected instance. Choose on-device translation or another service.',
  'not-public': 'Only public and unlisted posts may be translated by the instance.',
  'not-configured': 'This Atlas server can’t keep keys.', failed: 'The browser couldn’t translate it.', unavailable: 'Translation isn’t available right now.',
};

/**
 * Translating together: inside a scope, asking to translate one post (a tap on Translate) translates every other post
 * in it that's in a language the reader doesn't read, as each comes on screen — a whole conversation, or a reply and
 * the post it answers. Through the cloud service too, since the reader asked; a language download still needs its
 * own tap. Nested scopes share the outermost one, so a card inside a conversation joins the conversation's.
 */
type Scope = { all: boolean; askAll: () => void };
const ScopeContext = createContext<Scope | null>(null);
export function TranslationScope({ children }: { children: ReactNode }) {
  const outer = useContext(ScopeContext);
  const [all, setAll] = useState(false);
  const value = useMemo<Scope>(() => ({ all, askAll: () => setAll(true) }), [all]);
  if (outer) return <>{children}</>;
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

/** Something to translate: a post, or a link preview. `like` stands in for its post in the plan (audience, words). */
type Translatable = { id: string; version?: string; language?: string | null; detectText: string; like: FedizenPost; verifyStatusId?: string; job: (mode: Mode) => { texts: string[] } };

function useTranslatable(item: Translatable) {
  const prefs = useTranslationPrefs();
  const scope = useContext(ScopeContext);
  const { user } = useAtlasAuth();
  const runner = useAiRunner();
  const ai = useIntelligence().data;
  const keysFn = useServerFn(getTranslationKeys), deeplFn = useServerFn(translateWithDeepl), verifyFn = useServerFn(verifyPublicTranslationPost), instanceFn = useServerFn(translateWithInstance), instanceSupportFn = useServerFn(getInstanceTranslationSupport);
  const keys = useQuery({ queryKey: ['translation-keys', user?.id], queryFn: () => keysFn(), enabled: !!user && prefs.enabled && prefs.cloud === 'deepl', staleTime: 5 * 60_000 });
  // One shared React Query key for the entire owner, not one Fedizen request
  // per card. The server reports exactly whether its API is advertised; an
  // explicit disabled flag must block dispatch, including a saved preference.
  const instance = useQuery({
    queryKey: ['instance-translation-support', user?.id],
    queryFn: () => instanceSupportFn(),
    enabled: !!user && prefs.enabled && prefs.cloud === 'instance',
    staleTime: 10 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const instanceDisabled = prefs.cloud === 'instance' && instance.data?.status === 'disabled';
  const cloudReady = prefs.cloud === 'instance' ? !!user && !instanceDisabled : prefs.cloud === 'deepl' ? !!keys.data?.deepl : prefs.cloud === 'ai' ? runner.ready : false;
  const via = (e: Engine) => (e === 'device' ? 'on this device' : e === 'instance' ? 'through Fedizen' : e === 'deepl' ? 'with DeepL' : `with ${ai?.active ? PROVIDERS[ai.active.provider].product : 'your AI provider'}`);
  const { id, like } = item;
  // Include viewer, audience and original words: a private reply cannot be
  // reused by another signed-in account or after an edit missing editedAt.
  const identity = JSON.stringify([user?.id ?? null, id, item.version ?? null, item.detectText, like.visibility ?? null]);

  const [visible, setVisible] = useState(false);
  const observer = useRef<IntersectionObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    if (!el || typeof IntersectionObserver === 'undefined') { if (el) setVisible(true); return; }
    observer.current = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setVisible(true); observer.current?.disconnect(); } }, { rootMargin: '200px 0px' });
    observer.current.observe(el);
  }, []);

  // Its language: as its author set it, else detected here once it's on screen.
  const [found, setFound] = useState<string | null | undefined>(() => item.language ?? detected.get(identity));
  useEffect(() => { setFound(item.language ?? detected.get(identity)); }, [identity, item.language]);
  useEffect(() => {
    if (item.language) { setFound(item.language); return; }
    if (!prefs.enabled || !visible || detected.has(identity)) { if (detected.has(identity)) setFound(detected.get(identity)); return; }
    let live = true;
    void detectLanguage(item.detectText).then(l => { if (live) { detected.set(identity, l); setFound(l); } }).catch(() => { if (live) setFound(null); });
    return () => { live = false; };
  }, [identity, item.language, item.detectText, visible, prefs.enabled]);

  const target = targetOf(prefs);
  const [source, setSource] = useState<string | null>(null);
  const lang = source ?? found ?? null;
  const offered = offer(like, lang, prefs);
  // A cached DeepL/AI translation is not silently reused after choosing the
  // connected instance or changing consent. Maintain exact owner/source scoping.
  const keyFor = useCallback((from: string | null) => postTranslationCacheKey(identity, target, from, {
    cloud: prefs.cloud, useDevice: prefs.useDevice, where: runner.where,
    provider: ai?.active?.provider ?? null,
  }), [identity, target, prefs.cloud, prefs.useDevice, runner.where, ai?.active?.provider]);
  const cacheKey = keyFor(lang);
  // A translation belongs to one version, one target and one source: when any changes (an edit arrives, the target is
  // changed), it's no longer shown, and an answer still on its way for the old one is ignored.
  const [made1, setDone] = useState<(Done & { key: string }) | null>(null);
  // Turning translation off shows everything as written again, even what's already translated.
  const candidate = made1?.key === cacheKey ? made1 : made.get(cacheKey) ?? null;
  const done = !prefs.enabled || (instanceDisabled && candidate?.engine === 'instance')
    ? null : candidate;
  const latest = useRef(cacheKey);
  latest.current = cacheKey;
  const [original, setOriginal] = useState(false);
  /** `waiting`: automatic translation needs a language download, which only a tap may start. */
  const [state, setState] = useState<{ busy?: boolean; problem?: string; download?: boolean; waiting?: 'auto' | 'asked' }>({});
  // A manual source-language correction changes cacheKey before the queued
  // translation resolves; retain its busy state. Changes to owner, provider,
  // content or consent are separately reset through authorization below.
  useEffect(() => { setState(x => (x.busy ? x : {})); setOriginal(false); }, [cacheKey]);
  // Every dispatch must retain the same owner, provider, consent and target.
  // A stale completion must never launch a fallback request or paint a card.
  const authorization = JSON.stringify([identity, target, prefs.enabled, prefs.autoCloud,
    prefs.useDevice, prefs.cloud, cloudReady, runner.where, ai?.active?.provider, ai?.active?.model]);
  const currentAuth = useRef(authorization);
  const currentAutoPermission = useRef(prefs.auto);
  useLayoutEffect(() => {
    currentAuth.current = authorization;
    return () => { if (currentAuth.current === authorization) currentAuth.current = ''; };
  }, [authorization]);
  useLayoutEffect(() => {
    currentAutoPermission.current = prefs.auto;
  }, [prefs.auto]);
  // Only queued *automatic* work is cancelled when automatic translation
  // is disabled. Explicitly requested whole-thread or manual translations
  // retain their own authorization, as the reader asked for those.
  const pendingAutomatic = useRef(false);
  useEffect(() => {
    if (!prefs.auto && pendingAutomatic.current) {
      pendingAutomatic.current = false;
      setState({});
    }
  }, [prefs.auto]);
  useEffect(() => { setState({}); }, [authorization]);
  const device = canTranslateOnDevice();

  // A pair whose language pack isn't on this device yet: the button says the tap will download it.
  useEffect(() => {
    if (!offered || !device || !lang || !prefs.useDevice) return;
    let live = true;
    void onDeviceStatus(browserCode(lang), browserCode(target)).then(s => { if (live) setState(x => ({ ...x, download: s === 'downloadable' || s === 'downloading' })); });
    return () => { live = false; };
  }, [offered, device, lang, target, prefs.useDevice]);

  /** `manual`: a tap (a download may start). `asked`: the reader asked for this scope. */
  const run = useCallback(async (manual: boolean, from = lang, asked = false) => {
    if (!from || !prefs.enabled) return;
    const key = keyFor(from);
    // A manual correction selects a new language before React commits the
    // controlled <select>; fence older requests immediately.
    if (manual && from !== lang) latest.current = key;
    const autoJob = !manual && !asked;
    const permitted = () => mayDispatchTranslation(
      prefs.enabled && currentAuth.current === authorization && latest.current === key,
      currentAutoPermission.current, !autoJob,
    );
    if (autoJob) pendingAutomatic.current = true;
    else pendingAutomatic.current = false;
    if (!permitted()) return;
    const cached = made.get(key);
    if (cached && !(instanceDisabled && cached.engine === 'instance')) {
      setDone({ ...cached, key }); setOriginal(false); setState({}); return;
    }
    let verifiedAudience = like;
    // Only a manual tap may resolve missing public-audience metadata. A
    // public URL, a group's GraphQL card or an authenticated read alone is
    // not proof that it is safe to send these words to a cloud provider.
    if (manual && !canLeaveDevice(like) && like.visibility === undefined &&
        !device && prefs.cloud !== 'none' && prefs.cloud !== 'instance' && cloudReady && item.verifyStatusId && user) {
      setState({ busy: true });
      let status: 'verified' | 'changed' | 'not-public' | 'unverified' | 'unavailable' | 'not-connected' = 'unavailable';
      try {
        const digest = await translationPayloadDigest(item.job('html').texts);
        if (!digest) status = 'changed';
        else status = (await verifyFn({ data: {
          expectedAtlasUserId: user.id, statusId: item.verifyStatusId, digest,
        } })).status;
      } catch { /* No provider response, token or post body is logged. */ }
      if (!permitted()) return;
      if (status !== 'verified') {
        setState({ problem: status === 'changed' ? 'post-changed'
          : status === 'not-public' ? 'private'
          : status === 'unverified' ? 'audience-unverified'
          : status === 'not-connected' ? 'not-connected' : 'post-unavailable' });
        return;
      }
      // Valid for this exact manual payload only; never persist an inferred
      // visibility flag on a Feed card or another owner's post.
      verifiedAudience = { ...like, visibility: 'public' };
    }
    const list = engines(verifiedAudience, prefs, { manual: manual || asked, device, cloudReady,
      instanceStatus: !!item.verifyStatusId && manual && !instanceDisabled });
    if (!list.length) {
      if (manual) setState({ problem: instanceDisabled ? 'unsupported-instance'
        : noEngine(like, prefs, { device, cloudReady, instanceStatus: !!item.verifyStatusId }) });
      return;
    }
    setState({ busy: true });
    let last = 'unavailable';
    for (const e of list) {
      if (!permitted()) return;
      const mode: Mode = e === 'device' ? 'plain' : 'html';
      const job = item.job(mode);
      // A maliciously huge ActivityPub post must not create unbounded
      // provider requests or exhaust a browser's translation memory.
      if (job.texts.length > 64 || job.texts.reduce((n, t) => n + t.length, 0) > 20_000) {
        last = 'too-long';
        break;
      }
      let result: { texts: string[]; detected?: string } | { patch: InstanceTranslationPatch; detected?: string; provider?: string } | { error: string };
      try {
        if (e === 'device') {
          const go = () => translateOnDevice(job.texts, browserCode(from), browserCode(target));
          // A device language-pack download needs the originating tap; only
          // non-manual on-device translations can wait in the bounded queue.
          result = (manual ? await go() : await deviceQueue.enqueue(go, permitted)) ?? { error: 'unavailable' };
        } else if (e === 'instance') {
          if (!user || !item.verifyStatusId) return;
          // Send a digest and the instance-local status id, NEVER untrusted
          // HTML, a remote domain or the viewer's OAuth token.
          const digest = await translationPayloadDigest(job.texts);
          if (!digest) { result = { error: 'too-long' }; }
          else result = (await cloudQueue.enqueue(() => instanceFn({ data: {
            expectedAtlasUserId: user.id, statusId: item.verifyStatusId!, digest,
            target: browserCode(target),
          } }), permitted)) ?? { error: 'unavailable' };
        } else if (e === 'deepl') {
          if (!user) return;
          result = (await cloudQueue.enqueue(() => deeplFn({ data: {
            expectedAtlasUserId: user.id, texts: job.texts, target: deeplTarget(target),
            ...(source || item.language ? { source: deeplSource(from) } : {}),
          } }), permitted)) ?? { error: 'unavailable' };
        } else {
          result = (await cloudQueue.enqueue(() => runner.translate({
            texts: job.texts, target, ...(source || item.language ? { source: from } : {}),
          }, permitted), permitted)) ?? { error: 'unavailable' };
        }
      } catch { result = { error: 'unavailable' }; }
      // Provider fallback would be a NEW dispatch. Revalidate consent,
      // owner, locale and source before touching the UI or trying it.
      if (!permitted()) return;
      if ('patch' in result) {
        const translation: Done = { texts: [], mode: 'html', engine: 'instance',
          instancePatch: result.patch, ...(result.detected ? { detected: result.detected } : {}) };
        made.set(key, translation);
        if (!permitted()) return;
        pendingAutomatic.current = false;
        setDone({ ...translation, key }); setOriginal(false); setState({});
        return;
      }
      if ('texts' in result) {
        if (result.texts.length !== job.texts.length ||
            result.texts.some(text => typeof text !== 'string' || text.length > 20_000)) {
          last = 'failed';
          continue;
        }
        const translation: Done = { texts: result.texts, mode, engine: e,
          ...(result.detected ? { detected: result.detected } : {}) };
        made.set(key, translation);
        if (!permitted()) return;
        pendingAutomatic.current = false;
        setDone({ ...translation, key });
        setOriginal(false);
        setState({});
        return;
      }
      last = result.error;
      // No automatic language-pack download without a gesture.
      if (result.error === 'needs-download' && !manual && !asked) {
        if (permitted()) setState({ download: true, waiting: 'auto' });
        return;
      }
    }
    if (!permitted()) return;
    if (last === 'needs-download' && !manual) { pendingAutomatic.current = false; setState({ download: true, waiting: 'asked' }); return; }
    pendingAutomatic.current = false;
    setState({ problem: last });
  }, [lang, like, item, prefs, device, cloudReady, instanceDisabled, id, identity, target, keyFor, source, deeplFn, verifyFn, instanceFn, user, runner, authorization]);

  // Automatically once it's on screen: when the reader turned that on, or asked for the whole scope.
  const askedAll = !!scope?.all;
  useEffect(() => {
    if (!(prefs.auto || askedAll) || !offered || !visible || done || state.busy || state.problem) return;
    // Waiting for a download: automatic translation stops there; a scope request tries once more (the service may
    // translate it now), then waits for a tap too.
    if (state.waiting === 'asked' || (state.waiting === 'auto' && !askedAll)) return;
    void run(false, lang, askedAll);
  }, [prefs.auto, askedAll, offered, visible, done, state.busy, state.problem, state.waiting, run, lang]);

  const tap = (from = lang) => { scope?.askAll(); void run(true, from); };
  const sourceName = lang ? languageName(done?.detected && !source && !item.language ? done.detected : lang) : '';
  let line: TranslationLine | null = null;
  if (done) line = { kind: 'done', source: sourceName, via: via(done.engine), original, toggle: () => setOriginal(o => !o), retranslate: l => { setSource(l); tap(l); } };
  else if (!offered) line = null;
  else if (state.busy) line = { kind: 'busy', source: sourceName };
  else if (state.problem) line = { kind: 'problem', source: sourceName, message: state.problem === 'setup' ? 'This browser can’t translate on the device. Choose a translation service in Settings → Intelligence.' : PROBLEM[state.problem] ?? PROBLEM.unavailable, settings: ['setup', 'no-key', 'no-ai', 'device-off', 'unsupported-instance', 'no-instance-status', 'not-connected'].includes(state.problem), run: () => tap() };
  else line = { kind: 'offer', source: sourceName, download: !!state.download && prefs.useDevice && device, run: () => tap() };

  return { ref, done: done && !original ? done : null, target, line };
}

export function usePostTranslation(post: FedizenPost): PostTranslation {
  const item = useMemo<Translatable>(() => ({
    id: post.statusId ?? post.id,
    ...(post.statusId || post.statusRef ? { verifyStatusId: post.statusId ?? post.statusRef } : {}),
    version: JSON.stringify([post.editedAt, post.cw, post.longform?.title, post.longform?.lede,
      post.alt, post.pollState?.options, post.rich]), language: post.language, detectText: detectionText(post), like: post,
    job: mode => translationJob(post, mode),
  }), [post]);
  const t = useTranslatable(item);
  const shown = useMemo(() => {
    if (!t.done) return post;
    if (t.done.engine === 'instance' && t.done.instancePatch) {
      // A plain instance translation has no rich field. Do not retain the
      // original language's formatting tree, which otherwise overrides the
      // new translated paragraphs when a server serializer omits undefined.
      const { rich: _originalRich, ...base } = post;
      return { ...base, ...t.done.instancePatch };
    }
    try { return translationJob(post, t.done.mode).build(t.done.texts); } catch { return post; }
  }, [t.done, post]);
  return { ref: t.ref, shown, shownLang: t.done ? t.target : post.language, line: t.line };
}

/**
 * A link preview's title and summary, translated on their own: a page is often in another language than the post
 * that shares it (an English post linking a German article). Its language is detected on this device; it goes to the
 * translation service only when the post sharing it could (its audience), else it stays on this device.
 */
export function usePreviewTranslation(article: PostArticle | undefined, owner?: FedizenPost): { ref: (el: HTMLElement | null) => void; shown: PostArticle | undefined; line: TranslationLine | null; lang?: string } {
  const strings = useMemo(() => [article?.title ?? '', article?.description ?? ''], [article?.title, article?.description]);
  const item = useMemo<Translatable>(() => ({
    // Its words are part of its identity: a refreshed card, or another post's card for the same address, is detected
    // and translated again rather than shown with an older translation.
    id: `preview:${article?.url ?? ''}\u0000${article?.title ?? ''}\u0000${article?.description ?? ''}`, detectText: previewDetectionText(article?.title, article?.description),
    // Stands in for the preview in the plan: its words, and the audience of the post that shares it.
    like: { id: `preview:${article?.url ?? ''}`, author: '', handle: '', url: article?.url ?? '', paragraphs: strings.filter(Boolean), visibility: owner?.visibility } as FedizenPost,
    job: mode => textsJob(strings, mode),
  }), [article?.url, article?.title, article?.description, strings, owner?.visibility]);
  const t = useTranslatable(item);
  const shown = useMemo(() => {
    if (!article || !t.done || t.done.engine === 'instance') return article;
    try { const [title, description] = textsJob(strings, t.done.mode).build(t.done.texts); return { ...article, ...(article.title ? { title } : {}), ...(article.description ? { description } : {}) }; } catch { return article; }
  }, [article, t.done, strings]);
  return { ref: t.ref, shown, line: article?.title ? t.line : null, lang: t.done ? t.target : undefined };
}

/** Languages to choose from when the detected one is wrong. */
export const SOURCE_CHOICES = [...TARGET_LANGUAGES];

/** The line under a post: Translate, or "Translated from Japanese · on this device · Show original". */
export function TranslationLineView({ line, onSettings, className }: { line: TranslationLine | null; onSettings: () => void; className?: string }) {
  if (!line) return null;
  const cls = ['atlas-tr', className].filter(Boolean).join(' ');
  if (line.kind === 'offer') return <div className={cls}>
    <button type="button" className="atlas-tr-btn" onClick={line.run}><Languages aria-hidden="true" />Translate from {line.source}</button>
    {line.download && <span className="atlas-tr-note">Downloads {line.source} to this device once</span>}
  </div>;
  if (line.kind === 'busy') return <div className={cls} aria-live="polite"><span className="atlas-tr-note"><Languages aria-hidden="true" />Translating from {line.source}…</span></div>;
  if (line.kind === 'problem') return <div className={cls} role="status">
    <span className="atlas-tr-note">{line.message}</span>
    {line.settings ? <button type="button" className="atlas-tr-link" onClick={onSettings}>Settings</button> : <button type="button" className="atlas-tr-link" onClick={line.run}>Try again</button>}
  </div>;
  return <div className={cls}>
    <span className="atlas-tr-note"><Languages aria-hidden="true" />{line.original ? <>Written in </> : <>Translated from </>}
      <label className="atlas-tr-source"><span className="sr-only">Language it’s written in</span>
        <select value="" onChange={e => { if (e.target.value) line.retranslate(e.target.value); }} aria-label={`Translated from ${line.source}. Choose another language if that’s wrong`}>
          <option value="">{line.source}</option>
          {SOURCE_CHOICES.map(l => <option key={l} value={l}>{languageName(l)}</option>)}
        </select>
      </label>
      {!line.original && <> · {line.via}</>}
    </span>
    <button type="button" className="atlas-tr-link" onClick={line.toggle}>{line.original ? 'Show translation' : 'Show original'}</button>
  </div>;
}
