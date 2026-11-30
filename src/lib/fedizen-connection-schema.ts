/**
 * PostgREST may return PGRST204 for a column missing from its cached
 * representation; PostgreSQL itself returns 42703. Only the two optional
 * Atlas connection fields may trigger a staging compatibility retry.
 * Unknown schema failures must never silently discard consent metadata.
 */
export function missingOptionalFedizenConnectionColumn(error: {
  code?: string; message?: string; details?: string | null; hint?: string | null;
} | null | undefined): boolean {
  if (!error || (error.code !== '42703' && error.code !== 'PGRST204')) return false;
  const description = [error.message, error.details, error.hint]
    .filter((v): v is string => typeof v === 'string').join(' ');
  // Restrict fallback to missing-column failures, not arbitrary SQL errors
  // that happen to mention an optional column name.
  const named = /(?:\bclient_id\b|\bcache_generation\b)/i.test(description);
  const missing = /(?:does not exist|not found|could not find|unknown column|schema cache)/i.test(description);
  return named && missing;
}

/** Only a specifically missing legacy OAuth scopes field may select the
 * pre-migration registration shape. Other schema or permissions errors fail. */
export function missingOptionalOauthScopesColumn(error: {
  code?: string; message?: string; details?: string | null; hint?: string | null;
} | null | undefined): boolean {
  if (!error || (error.code !== '42703' && error.code !== 'PGRST204')) return false;
  const detail = [error.message, error.details, error.hint]
    .filter((v): v is string => typeof v === 'string').join(' ');
  return /\bscopes\b/i.test(detail) &&
    /(?:does not exist|not found|could not find|unknown column|schema cache)/i.test(detail);
}
