/** Exact article identity only. A link preview, boost or reply mentioning the
 * article must never become the mutation target. The provider's current
 * authenticated status supplies the actionable ID and audience.
 */
import { isPublicHttpsUrl } from './article-author';
export function matchesArticleActionTarget(value: unknown, expected: string): boolean {
  if (!isPublicHttpsUrl(expected) || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (typeof s.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(s.id) ||
      s.visibility !== 'public' || s.reblog || s.quote || !s.account) return false;
  return [s.uri, s.url].some(u => typeof u === 'string' && isPublicHttpsUrl(u) && u === expected);
}
