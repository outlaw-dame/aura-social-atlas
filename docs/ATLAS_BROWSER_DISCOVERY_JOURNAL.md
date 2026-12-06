# Browser owner-journal reconciliation (candidate)
This phase consumes the authenticated withdrawal-only endpoint through the existing LiveUpdates owner stream and existing ingestion query. No extra subscription or independent polling service.
- The query must already exist and have an active observer, an idle fetch, and a valid in-memory receipt. At most one request in flight per live consumer, minimum 30 seconds between attempts. Existing 120-second full refresh remains the fallback.
- Validate exact predecessor, returned identity subset, new receipt shape and original expiration; withdraw all unbound index-only entries on a rolling revision change. A reset/malformed/failed response clears the exact optional query. No new content or freshness from journal responses.
- Preserve the ordinary query timestamp. Never overwrite a newer full read, or publish after moderation/disconnect retirement or a changed session. Existing device keyword/semantic screening still runs for every surviving card.
- For an already existing checkpoint only, read its withdrawal generation before the request, then compare-and-swap the strictly subtractive update with its exact hub/offset. Reset/rotated hub withdraws only that exact checkpoint, not a newer tab's state. No checkpoint is created from a receipt alone.
- The general live stream's sessionStorage cursor is unchanged and is not treated as an authenticated discovery checkpoint.
- The receipt remains in memory. No persistent post bodies, moderation decisions or new dependency.
- Remaining: seed checkpoint from a full authorized read only after both device screening passes, exact stream position, pre-read generation and policy/session fence; handle scope renewal and explicit cross-browser/two-replica acceptance. No activation flags/SQL/secrets changed.

Replay batches coalesce all discovery hints to the final valid positive revision; a null expiration takes precedence over every positive hint in the batch. Moderation, resync, off and rotation events suppress positive reconciliation for that batch. This deliberately prefers safe withdrawal/full refresh to guessing at intermediate durable offsets.
