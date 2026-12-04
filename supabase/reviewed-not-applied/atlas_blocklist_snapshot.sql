-- Reviewed candidate, not in executable migrations. Apply only after
-- disposable PostgreSQL acceptance, backup verification and rollout review.
-- A content revision (not a monotonic event counter): identical sets have
-- identical revisions. This is a single MVCC statement, not a write lease.
BEGIN;
CREATE FUNCTION public.atlas_blocklist_snapshot(p_user_id uuid, p_known_revision text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = ''
AS $atlas$
  WITH bounded AS MATERIALIZED (
    SELECT domain
    FROM public.atlas_blocked_servers
    WHERE user_id = p_user_id
    -- The primary key (user_id, domain) can satisfy this bounded scan.
    ORDER BY domain
    LIMIT 10001
  ), summary AS (
    SELECT count(*) AS n,
      coalesce(jsonb_agg(domain ORDER BY domain COLLATE "C"), '[]'::jsonb) AS domains
    FROM bounded
  ), revision AS (
    SELECT n, domains,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        'atlas-blocklist-v1:' || p_user_id::text || ':' || domains::text, 'UTF8'
      )), 'hex') AS rev
    FROM summary
  )
  SELECT CASE
    WHEN p_user_id IS NULL OR n > 10000 THEN NULL
    WHEN rev = p_known_revision THEN
      pg_catalog.jsonb_build_object('revision', rev, 'unchanged', true)
    ELSE
      pg_catalog.jsonb_build_object('revision', rev, 'unchanged', false, 'domains', domains)
  END FROM revision;
$atlas$;
REVOKE ALL ON FUNCTION public.atlas_blocklist_snapshot(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_blocklist_snapshot(uuid,text) TO service_role;
-- Explicit table privileges for the service role; no browser access.
GRANT SELECT ON public.atlas_blocked_servers TO service_role;
COMMIT;
