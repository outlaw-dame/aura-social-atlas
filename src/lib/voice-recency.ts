/**
 * PUBLIC activity is an eligibility gate, not an engagement score.
 * Recomputed against the viewer's current clock; a cached timestamp does
 * not entitle an account to remain recommended on future days.
 */
import type { Voice } from './voices';

export const VOICE_ACTIVE_DAYS = 45;
export const VOICE_WINDOW_MS = VOICE_ACTIVE_DAYS * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export function isRecentVoiceActivity(date: unknown, now = Date.now()): date is string {
  if (typeof date !== 'string' || date.length > 48 ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(date)) return false;
  const at = Date.parse(date);
  return Number.isFinite(at) && at >= now - VOICE_WINDOW_MS && at <= now + MAX_FUTURE_SKEW_MS;
}

/** Identity is optional: a verified public timestamp alone is not actor proof. */
export type VoiceActivityEvidence = { date: string; actorId: string | null };
export type VoiceActivityDates = Record<string, string | null>;

/** Project dates from the same evidence response; never infer identity from a directory URL. */
export function voiceDatesFromEvidence(evidence: Record<string, VoiceActivityEvidence | null>): VoiceActivityDates {
  return Object.fromEntries(Object.entries(evidence).map(([handle, value]) => [handle, value?.date ?? null]));
}

/** Only server-verified public post dates may pass this filter. */
export function recentlyActiveVoices(voices: readonly Voice[], dates: VoiceActivityDates, now = Date.now()): Voice[] {
  return voices.filter(voice => isRecentVoiceActivity(dates[voice.handle.replace(/^@/, '').toLowerCase()], now));
}

/**
 * Balanced scan order keeps niche creator categories from being starved by
 * popular accounts. Only verified active accounts later reach the UI.
 */
export function spreadVoiceCategories(voices: readonly Voice[]): Voice[] {
  const cats = ['popular', 'writer', 'podcast', 'video'] as const;
  const groups = cats.map(kind => voices.filter(v => (v.category ?? 'writer') === kind));
  const sorted: Voice[] = [];
  for (let i = 0; groups.some(g => i < g.length); i++) {
    for (const group of groups) if (group[i]) sorted.push(group[i]!);
  }
  return sorted;
}
