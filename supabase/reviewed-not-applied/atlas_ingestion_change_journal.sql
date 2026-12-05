-- Candidate only. Requires v2 snapshot and committed revision RPC.
-- This journals the rolling candidate snapshot, not every canonical index
-- membership or remote edit/delete. Removed means absent from this pool.
BEGIN;
CREATE TABLE public.atlas_ingestion_change_journal (
  config text NOT NULL CHECK(config ~ '^[a-f0-9]{64}$'),
  revision text NOT NULL CHECK(revision ~ '^[a-f0-9]{64}$'),
  previous_revision text CHECK(previous_revision ~ '^[a-f0-9]{64}$'),
  committed_at timestamptz NOT NULL,
  changes jsonb NOT NULL CHECK(jsonb_typeof(changes)='object' AND octet_length(changes::text)<=40000),
  PRIMARY KEY(config,revision)
);
CREATE INDEX atlas_ingestion_change_recent ON public.atlas_ingestion_change_journal(config,committed_at DESC,revision);
CREATE INDEX atlas_ingestion_change_successor ON public.atlas_ingestion_change_journal(config,previous_revision);
ALTER TABLE public.atlas_ingestion_change_journal ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.atlas_ingestion_change_journal FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,DELETE ON public.atlas_ingestion_change_journal TO service_role;

CREATE FUNCTION public.atlas_ingestion_record_change()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  prior text; rev text; cfg text; delta jsonb;
  old_rows jsonb; stamp timestamptz:=clock_timestamp();
BEGIN
  IF NEW.kind<>'ingestion' OR NEW.key<>'fedizen:v2' THEN RETURN NEW; END IF;
  -- A claim or failed sample must not become a committed discovery event.
  IF OLD.value->>'lease' IS NULL OR NEW.value->>'lease' IS NOT NULL OR
     jsonb_typeof(NEW.value->'candidates') IS DISTINCT FROM 'array' OR
     NEW.value->>'snapshot_until' IS NULL OR
     (NEW.value->>'snapshot_until')::timestamptz<=stamp OR
     NEW.value->>'snapshot_until' IS NOT DISTINCT FROM OLD.value->>'snapshot_until' THEN RETURN NEW; END IF;
  cfg:=NEW.value->>'config';
  rev:=encode(sha256(convert_to(cfg||':'||(NEW.value->>'snapshot_until'),'UTF8')),'hex');
  IF OLD.value->>'config'=cfg AND OLD.value->>'snapshot_until' IS NOT NULL AND
     (OLD.value->>'snapshot_until')::timestamptz>stamp AND
     jsonb_typeof(OLD.value->'candidates')='array' THEN
    prior:=encode(sha256(convert_to(cfg||':'||(OLD.value->>'snapshot_until'),'UTF8')),'hex');
    -- If the journal was installed after the previous snapshot, force reset.
    IF NOT EXISTS(SELECT 1 FROM public.atlas_ingestion_change_journal WHERE config=cfg AND revision=prior) THEN prior:=NULL; END IF;
  END IF;
  old_rows:=CASE WHEN prior IS NULL THEN '[]'::jsonb ELSE OLD.value->'candidates' END;
  -- Hash canonical URIs; no URLs, text, account handles or per-user data
  -- enter this journal. Observation time alone does not make a content edit.
  WITH old_items AS (
    SELECT v->>'objectId' AS id,v-'observedAt' AS identity FROM jsonb_array_elements(old_rows) a(v)
  ), new_items AS (
    SELECT v->>'objectId' AS id,v-'observedAt' AS identity FROM jsonb_array_elements(NEW.value->'candidates') a(v)
  ), diff AS (
    SELECT encode(sha256(convert_to(coalesce(n.id,o.id),'UTF8')),'hex') AS k,
      CASE WHEN n.id IS NULL THEN 'remove' WHEN o.id IS NULL THEN 'add' ELSE 'change' END AS op
    FROM old_items o FULL JOIN new_items n USING(id) WHERE o.identity IS DISTINCT FROM n.identity
  )
  SELECT jsonb_build_object('add',coalesce(jsonb_agg(k ORDER BY k) FILTER(WHERE op='add'),'[]'::jsonb),
    'change',coalesce(jsonb_agg(k ORDER BY k) FILTER(WHERE op='change'),'[]'::jsonb),
    'remove',coalesce(jsonb_agg(k ORDER BY k) FILTER(WHERE op='remove'),'[]'::jsonb)) INTO delta FROM diff;
  INSERT INTO public.atlas_ingestion_change_journal(config,revision,previous_revision,committed_at,changes)
    VALUES(cfg,rev,prior,stamp,delta);
  DELETE FROM public.atlas_ingestion_change_journal WHERE config<>cfg OR committed_at<=stamp-interval '1 hour';
  DELETE FROM public.atlas_ingestion_change_journal j USING
    (SELECT revision FROM public.atlas_ingestion_change_journal WHERE config=cfg ORDER BY committed_at DESC,revision DESC OFFSET 32) excess
    WHERE j.config=cfg AND j.revision=excess.revision;
  RETURN NEW;
END;
$$;
CREATE TRIGGER atlas_ingestion_record_change
AFTER UPDATE OF value ON public.atlas_lookup_cache
FOR EACH ROW WHEN(NEW.kind='ingestion' AND NEW.key='fedizen:v2')
EXECUTE FUNCTION public.atlas_ingestion_record_change();

-- Read one exact successor. A missing predecessor/chain, expired snapshot
-- or explicit reset requires a full current snapshot reconciliation.
CREATE FUNCTION public.atlas_ingestion_change_after(p_config text,p_after text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE current_rev text; next_row public.atlas_ingestion_change_journal%ROWTYPE;
BEGIN
  IF p_config IS NULL OR p_config !~ '^[a-f0-9]{64}$' OR
    (p_after IS NOT NULL AND p_after !~ '^[a-f0-9]{64}$') THEN RETURN NULL; END IF;
  current_rev:=public.atlas_ingestion_revision(p_config);
  IF current_rev IS NULL THEN RETURN NULL; END IF;
  IF p_after=current_rev THEN RETURN jsonb_build_object('state','current','revision',current_rev); END IF;
  IF p_after IS NULL OR NOT EXISTS(SELECT 1 FROM public.atlas_ingestion_change_journal WHERE config=p_config AND revision=p_after AND committed_at>statement_timestamp()-interval '1 hour')
    THEN RETURN jsonb_build_object('state','reset','revision',current_rev); END IF;
  SELECT * INTO next_row FROM public.atlas_ingestion_change_journal
    WHERE config=p_config AND previous_revision=p_after AND committed_at>statement_timestamp()-interval '1 hour' ORDER BY committed_at,revision LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('state','reset','revision',current_rev); END IF;
  RETURN jsonb_build_object('state','delta','previous',p_after,'revision',next_row.revision,'changes',next_row.changes);
END;
$$;
REVOKE ALL ON FUNCTION public.atlas_ingestion_record_change(),public.atlas_ingestion_change_after(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.atlas_ingestion_record_change(),public.atlas_ingestion_change_after(text,text) TO service_role;
COMMIT;
