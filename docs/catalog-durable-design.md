# Optional shared catalog cache (disabled)

The default-off backend adapter is selected only by REELBOT_DURABLE_CATALOG_CACHE=1 and uses the existing server-only Supabase URL/service-role credential. No additional secret or runtime dependency is needed. scripts/sql/reelbot-catalog-durable.sql does not install a scheduler; run its owner-only cleanup function every five minutes via an explicitly approved scheduler. Database get/put remain inert unless cleanup ran in the last 12 minutes. No migration or production activation is implied. Do not put any caller data in this store.
The app reads only exact public catalog keys before the existing limiter
and never emits new TMDB/provider calls to fill it; only successful ordinary
route traffic can populate display records. Full movie detail falls back to
the stored public facts only if origin work is refused or temporarily fails.
It carries no offers, review text, recommendation fields or generated analysis.
Person and slim movie metadata use the shared record directly. No interactive,
history, auth, or recommendation endpoint uses this adapter.

## Adapter contract and deployment gate

- get(key,{signal}) returns the exact record or null; it must abort transport
  when signalled. The application never awaits longer than 75ms, skips new
  work when its pool is saturated, collapses equal reads, and bounds its
  miss/pending maps. Successful exact non-offer hits warm a 30-second local memo, bounded by the original expiry, with no grace or alias seeding. Prolonged outages fall through to existing limiting.
  The default process caps are 4 read / 2 write starts per second, plus 48
  read / 12 write starts per process-hour. Only 12 of the 48 reads may be used by unproven routes; the remainder is reserved for already trusted internal exact-route proofs (not request headers). At 24 KiB per payload and a
  constant single instance, theoretical 31-day successful-read payload
  egress is 48 x 744 x 24 KiB = 837 MiB; write payload ingress is up to
  209.25 MiB plus request/response overhead. A cache miss returns little,
  but still counts; requests, bandwidth from other product usage, and
  provider accounting need separate headroom. Deploys/restarts reset these
  in-process quotas, and multiple instances multiply them. A fixed window
  allows both adjacent window allotments at a boundary; this is not a
  provider-level hard quota or a promise about the final bill. Leave disabled
  until live headroom is confirmed; do not stage bulk backfills.
  Use only one backend-only existing service identity; browser roles must
  not have access. Log only aggregate outcomes without keys or identifiers.
- putIfNewer(key,row,{signal}) performs a conditional, atomic write. Never
  retain an older same-key row over a newer timestamp; a 404 wins a tie and
  replaces an older positive at the same exact key only; a guessed 404 cannot take a slot. Enforce absolute server-side expiry and a
  hard size/count cap independently of the middleware. A convenient design
  on existing Supabase is 768 hash slots with a 24 KiB payload ceiling
  (~18 MiB of row payload before overhead); check slot **and full key** on
  lookup; a hash collision may evict, never serve another identity. Count
  index, TOAST and churn overhead separately. Do not expose a table/view to
  anon or authenticated; require explicit service_role grants only, RLS
  with zero user policies and no broad schema privilege changes.
- A positive record lasts at most six hours. An authoritative tombstone has
  at most five minutes. An expired row is never served. A production adapter
  must also include a bounded physical expiry purge on a verified schedule.
  Existing production pg_cron is not enabled; do not assume read-time pruning
  will delete expired rows in an idle app. Verify storage overhead, operational
  charges, grants/access, and the purge before activation. No schema is
  applied or provisioned by this candidate.
- Keep fallbacks and authoritative misses distinct. Revalidate canonical
  actor slugs and movie year/edition; do not use yearless aliases as durable
  proof. A cold never-confirmed film/person still obeys the same limits.
- Test new processes against the same adapter, provider outage, retention and
  tombstones, different editions, no-provider-offer fallback and database
  overload. Explicitly test an expired or colliding row. Roll back by removing
  injection; purge separately under the approved retention plan.
