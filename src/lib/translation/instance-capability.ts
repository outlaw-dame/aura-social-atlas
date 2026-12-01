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
