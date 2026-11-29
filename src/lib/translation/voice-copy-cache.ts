/**
 * Reusable, device-local cache for PUBLIC Voices to Know translations.
 *
 * This is not a user profile cache and never contains OAuth credentials or
 * account-specific follows. Identity, links, names and original text are not
 * translated. Entries are bound to exact original content and target locale,
 * capped, versioned and expired so edits/locale switches cannot reuse stale
 * translations (or a reused identifier).
 */
export type VoiceCopyInput = { handle: string; bio: string; topic: string; target: string };
export type VoiceCopyTranslation = { bio: string; topic: string; via: 'device' | 'deepl' | 'ai' | 'mixed'; detected?: string };
type RecordEntry = VoiceCopyTranslation & { handle: string; sourceBio: string; sourceTopic: string; target: string; savedAt: number };
type Cache = { version: 1; entries: RecordEntry[] };
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const KEY = 'atlas-public:voice-copy-translations-v1';
export const VOICE_COPY_CACHE_MS = 14 * 86_400_000;
const MAX_ENTRIES = 70;
const MAX_BYTES = 120_000;
const MAX_FIELD = 1600;

const safeField = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= MAX_FIELD;
const valid = (v: unknown, now: number): v is RecordEntry => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const e = v as Partial<RecordEntry>;
  return typeof e.savedAt === 'number' && Number.isFinite(e.savedAt) &&
    e.savedAt <= now && now - e.savedAt <= VOICE_COPY_CACHE_MS &&
    safeField(e.handle) && typeof e.sourceBio === 'string' && e.sourceBio.length <= MAX_FIELD &&
    safeField(e.sourceTopic) && safeField(e.target) &&
    (e.via === 'deepl' || e.via === 'device' || e.via === 'ai' || e.via === 'mixed') &&
    typeof e.bio === 'string' && e.bio.length <= MAX_FIELD &&
    (e.sourceBio === '' || e.bio.length > 0) && safeField(e.topic);
};
const store = (storage?: Store): Store | null => {
  if (storage) return storage;
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
};

function entries(storage: Store, now: number): RecordEntry[] {
  try {
    const raw = storage.getItem(KEY);
    if (!raw || raw.length > MAX_BYTES + 5000) return [];
    const cache = JSON.parse(raw) as Partial<Cache>;
    if (cache.version !== 1 || !Array.isArray(cache.entries)) return [];
    return cache.entries.slice(0, MAX_ENTRIES).filter(e => valid(e, now));
  } catch { return []; }
}
const matches = (a: RecordEntry, b: VoiceCopyInput) =>
  a.handle.toLowerCase() === b.handle.toLowerCase() &&
  a.sourceBio === b.bio && a.sourceTopic === b.topic && a.target === b.target;

/** An exact input/content/locale match, not just the public handle. */
export function getVoiceCopy(input: VoiceCopyInput, storage?: Store, now = Date.now()): VoiceCopyTranslation | null {
  const s = store(storage);
  if (!s) return null;
  const entry = entries(s, now).find(e => matches(e, input));
  return entry ? { bio: entry.bio, topic: entry.topic, via: entry.via,
    ...(entry.detected ? { detected: entry.detected } : {}) } : null;
}

/** Returns false on storage denial/size cap; never blocks the caller. */
export function putVoiceCopy(input: VoiceCopyInput, translation: VoiceCopyTranslation, storage?: Store, now = Date.now()): boolean {
  const s = store(storage);
  if (!s || (input.bio === '' ? translation.bio !== '' : !safeField(translation.bio)) ||
    !safeField(translation.topic) ||
    !safeField(input.handle) || !safeField(input.topic) ||
    typeof input.bio !== 'string' || input.bio.length > MAX_FIELD ||
    !safeField(input.target) || !['deepl', 'device', 'ai', 'mixed'].includes(translation.via)) return false;
  const entry: RecordEntry = { handle: input.handle, sourceBio: input.bio, sourceTopic: input.topic,
    target: input.target, ...translation, savedAt: now };
  const previous = entries(s, now).filter(e => !matches(e, input));
  // Most recent first, evict old entries and stop before the byte budget.
  const next: RecordEntry[] = [entry];
  for (const item of previous) {
    if (next.length >= MAX_ENTRIES) break;
    const attempt = JSON.stringify({ version: 1, entries: [...next, item] });
    if (attempt.length > MAX_BYTES) break;
    next.push(item);
  }
  const data = JSON.stringify({ version: 1, entries: next });
  if (data.length > MAX_BYTES) return false;
  try { s.setItem(KEY, data); return true; } catch { return false; }
}

/** Server or AI output can be arbitrary; only bounded plain React text is shown. */
export function acceptVoiceCopy(texts: unknown, expected: number): string[] | null {
  if (!Array.isArray(texts) || texts.length !== expected) return null;
  const list = texts.map(x => typeof x === 'string' ? x.trim() : null);
  return list.every(safeField) ? list as string[] : null;
}


/**
 * Never ask a translator to rewrite links, hashtags, emoji shortcodes or
 * mentions in a creator bio. A missing/mutated placeholder fails that field
 * closed: the original is kept rather than showing a corrupted handle.
 */
const KEEP = /(https?:\/\/[^\s<>"]+|(?<![\w@])@[A-Za-z0-9_][A-Za-z0-9_.-]*(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?|(?<![\w&#])#[\p{L}\p{N}_]+|:[A-Za-z0-9_]{2,}:)/gu;
export function protectVoiceTokens(source: string): { prepared: string; restore: (out: string) => string | null } {
  const tokens: string[] = [];
  const prepared = source.replace(KEEP, match => {
    const i = tokens.push(match) - 1;
    return `__ATLASVOICE_${i}__`;
  });
  return {
    prepared,
    restore: out => {
      if (typeof out !== 'string' || out.length > 1800) return null;
      let text = out;
      for (let i = 0; i < tokens.length; i++) {
        const marker = `__ATLASVOICE_${i}__`;
        if (text.split(marker).length !== 2) return null;
        text = text.replace(marker, tokens[i]!);
      }
      return text.trim() || null;
    },
  };
}


/** Prevent a queued operation from using a prior account, locale, consent
 * choice or provider. Rechecked before *each* outbound request and before
 * mutating the visible card; a request already dispatched cannot be unsent. */
export function mayContinueVoiceTranslation(
  started: { key: string; scope: string },
  current: { key: string; scope: string; enabled: boolean },
  mounted: boolean,
): boolean {
  return mounted && current.enabled && started.key === current.key && started.scope === current.scope;
}
