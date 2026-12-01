/** Provider-advertised translation availability for a connected instance.
 * No remote author hostname, user-supplied flag or translation text is trusted.
 *
 * Only a literal boolean value can establish capability. Missing/malformed
 * metadata is unknown, not "enabled" and not proof the REST endpoint exists.
 * Keep this pure, shared by settings discovery and the POST authorization
 * boundary so UI and server cannot disagree.
 */
export type InstanceTranslationCapability = 'available' | 'disabled' | 'unknown';

export function instanceTranslationCapability(value: unknown): InstanceTranslationCapability {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown';
  const config = (value as { configuration?: unknown }).configuration;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 'unknown';
  const translation = (config as { translation?: unknown }).translation;
  if (!translation || typeof translation !== 'object' || Array.isArray(translation)) return 'unknown';
  const enabled = (translation as { enabled?: unknown }).enabled;
  return enabled === true ? 'available' : enabled === false ? 'disabled' : 'unknown';
}

/** Strict and testable admission at the *authenticated server* boundary.
 * A missing metadata endpoint (404) can coexist with a working Mastodon
 * translate route, but redirects, malformed statuses and transient outages
 * never authorize additional outbound requests.
 *
 * "allow" is *only* permission to attempt the normal per-status visibility,
 * source-digest and revision checks, NOT proof that the API exists.
 */
export type InstanceTranslationAdmission =
  | 'allow' | 'not-connected' | 'rate-limited' | 'unavailable' | 'unsupported-instance';

export function instanceTranslationAdmission(reply: { status: number; data: unknown[] }): InstanceTranslationAdmission {
  if (reply.status === 401 || reply.status === 403) return 'not-connected';
  if (reply.status === 429) return 'rate-limited';
  if (reply.status === 200) {
    return instanceTranslationCapability(reply.data[0]) === 'disabled'
      ? 'unsupported-instance' : 'allow';
  }
  // Unsupported discovery alone does not mean status translation is absent.
  if (reply.status === 404) return 'allow';
  return 'unavailable';
}
