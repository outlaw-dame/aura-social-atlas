/** One identity for translation dispatch, session-cache lookup and stale
 * completion fencing. Changing owner, source, target, provider or device
 * consent must never reuse an older translation.
 */
import type { CloudEngine } from './prefs';

export function postTranslationCacheKey(
  identity: string,
  target: string,
  source: string | null,
  o: { cloud: CloudEngine; useDevice: boolean; where: string | null; provider: string | null },
): string {
  return JSON.stringify([identity, target, source, o.cloud, o.useDevice, o.where, o.provider]);
}
