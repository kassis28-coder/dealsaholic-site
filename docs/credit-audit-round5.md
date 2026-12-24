# Email intake credit audit — round 5 (2026-12-24)

Scope: Gmail/Apps Script intake worker (`docs/email-intake-worker.gs`) and the
Netlify email-import endpoints it calls. Estimates from code inspection on the
isolated repair branch; nothing here was measured against production, and no
production access, deploy, data, or credentials were used.

## Request count per email

Let `N` = extracted products in one email and `B = ceil(N / 50)` = server
batches of 50. The background function self-continues, so one email costs
`B` background invocations in total (the worker's initial post plus `B - 1`
server-side continuations).

| Products (N) | Batches (B) | Before: B + 3 | After: B + 2 |
| ---: | ---: | ---: | ---: |
| 10 | 1 | 4 | 3 |
| 50 | 1 | 4 | 3 |
| 100 | 2 | 5 | 4 |
| 500 | 10 | 13 | 12 |

- Before: initial status check + intake post + `B` background invocations +
  final status check = `B + 3`.
- After: a brand-new job skips the initial status check (persisted phase
  `new -> intake-stored -> started`), so intake + `B` background invocations
  + final status = `B + 2`. One request saved per email, at every size.
- The base formula assumes the job is terminal at the first due poll. Extra
  status polls happen only when a poll is due (see below) and are bounded;
  they are not part of the happy path.
- Unchanged zero-request paths: gate off, empty queue, duplicate-only email,
  and non-deal email all make zero Netlify requests. A full queue (40) now
  also skips Gmail discovery entirely, and discovery page size is limited to
  the free queue slots.

## Stuck-job polling

| | Before | After |
| --- | --- | --- |
| Requests while a job is stuck | 2/hour (status + background re-post), unbounded | 0 before `nextPollAt`; 1 status request when due; background re-post only for unknown/retrying/stale receipts |
| Fresh running/queued receipt | re-posted background every run | status only, never re-posted |
| Termination | none — a stuck job blocked the FIFO queue indefinitely | bounded start/poll/error/confirm attempts + deadline with backoff, then Review + unread + recorded + queue unblocked |

Polling is driven by one deduped one-off continuation trigger (delay clamped
to 1–60 minutes, exponential backoff 5 → 30 minutes for polls) instead of
waiting for the hourly trigger, and it is never created while the feature
gate is off. Checkpoint progress resets the no-progress counters and extends
the deadline (to an absolute cap), so a progressing large email is not
mistaken for a stuck one.

## Blob operations (server side, approximate)

Approximate blob operations per email:

```
1 + 13B + 4 + L + 2N
```

where `L` is the submissions-index length. The `L` term dominates as the
catalog grows: the dedupe scan reads on the order of the whole index for
every job, so per-email cost grows with total catalog size, not just with
email size. The `2N` term is per-product work; `13B` is per-batch
job/receipt/index churn.

## Credit rates and what the savings are worth

Rates used for this audit:

- Compute: 10 credits / GB-hour
- Requests: 2 credits / 10,000 requests
- Bandwidth: 20 credits / GB

```
credits ≈ 10 × (GB-hours) + 2 × (requests / 10,000) + 20 × (GB bandwidth)
```

- Request savings are small in credit terms: skipping the initial status
  check saves 1 request per email, i.e. 2 credits per 10,000 emails. The
  real value is latency and fewer chances to re-post or double-process.
- The unbounded stuck-job loop was the dangerous term: 2 requests/hour
  forever per stuck email, plus the compute/bandwidth of each background
  re-post, plus a permanently blocked queue. It is now bounded to a handful
  of due polls before the job is parked in Review.
- Compute and bandwidth dominate the remaining cost, which is why the
  server-side waste list below matters more than request count.

## Server-side waste list (not fixed in this round; server files are out of scope)

1. **Dedupe scan: `L` reads per job.** Loading existing dedupe keys walks the
   submissions index, so every email pays O(catalog) blob reads.
2. **Job + receipt rewrites per batch.** The durable job and its receipt are
   rewritten every batch (`13B` term), including large embedded state.
3. **Index re-read/merge is cumulative per batch.** Merging saved IDs
   re-reads and rewrites the whole index each batch, so index traffic grows
   with both `B` and `L`.
4. **`saveDraft` get + set per product** (`2N` term), even for products that
   turn out to be duplicates or blocked.
5. **Sequential Amazon fetch** per product instead of bounded parallelism —
   wall-clock (and therefore GB-hours) scales linearly with `N`.
6. **Indefinite job/receipt retention.** Completed job and receipt blobs are
   never expired, so storage grows without bound.
7. **Status/intake import the large parser module.** The tiny status and
   intake endpoints import from the big submit module, paying its cold-start
   and memory footprint on every poll/intake.
8. **HTML + text payload duplication.** The complete email is sent and stored
   as both HTML and plain text, roughly doubling intake bandwidth and blob
   size versus sending one representation.

## Gmail-side notes

- Apps Script triggers/quotas are separate from Netlify credits; the single
  deduped continuation replaces hourly-only polling without stacking
  triggers, and cleans itself up when the queue is idle or the gate is off.
- Token preflight: with known Netlify work pending, a missing/short
  `EMAIL_IMPORT_TOKEN` pauses before any Gmail discovery scan or Netlify
  request; mail stays unread and queued work is preserved.
- Property state is size-capped (reviewed IDs trimmed by serialized size,
  queue subjects trimmed) to stay under Apps Script property limits.
