/**
 * submissions-index.mjs — compare-and-swap updates for JSON index blobs.
 *
 * The submissions store keeps every deal id in one `index` array blob.
 * Historically each writer did get -> mutate its snapshot -> setJSON, so two
 * writers racing (e.g. an email import adding ids while a cleanup pruned
 * expired ones) silently overwrote each other: whichever setJSON landed last
 * won and the other writer's change was lost.
 *
 * updateIndex() fixes that with the conditional writes @netlify/blobs v10
 * supports (the site pins ^10.7.13): read the value together with its etag
 * (getWithMetadata, strong consistency), apply the caller's transform to that
 * LATEST value, then write with onlyIfMatch: etag (or onlyIfNew: true when
 * the key does not exist yet). If a concurrent writer landed first, the
 * conditional write reports { modified: false } and writes nothing; we
 * re-read the winner's value, re-apply the transform to it, and retry.
 *
 * Transform contract — this is what makes retries safe:
 *   transform(latestArray) -> newArray
 * must be a pure function of the latest array that expresses this writer's
 * DELTA, not an absolute snapshot computed earlier:
 *   - add writers union their ids into latest (dedupe, own ordering),
 *   - remove writers subtract their ids from latest,
 *   - rebuild writers prune only the ids they actually evaluated and keep
 *     ids that appeared concurrently (they never evaluated them),
 *   - clear-all writers are SNAPSHOT-SCOPED (Round 6): they subtract only
 *     the ids/entries present in the snapshot they read (and whose records
 *     they deleted). Ids added concurrently were never in the snapshot, so
 *     they survive in the index and their records are never orphaned.
 *     Returning [] unconditionally is forbidden: it erases concurrent adds.
 *
 * NO NON-ATOMIC FALLBACK (Round 6): if conditional writes are unavailable
 * (no getWithMetadata, an existing key without an etag, or a set() that
 * returns void / ignores the condition — legacy library behaviour), this
 * helper throws ConditionalWriteUnavailableError instead of writing
 * blindly. Production pins @netlify/blobs ^10.7.13, which supports
 * conditional writes, so this path should never trigger there; in a
 * test/preview environment without conditional support the update fails
 * loudly and the index is left untouched, rather than risking a lost
 * update. The one exception is a transform that is already satisfied by
 * the latest value: that needs no write at all and returns safely.
 * Callers must surface the error (500 / job retry), never catch it and
 * fall back to a blind setJSON.
 *
 * Read errors are NOT swallowed: treating a failed read as "empty index"
 * and writing that back is exactly the data-loss mode this helper exists to
 * prevent. (A genuinely missing key reads as null and is handled via
 * onlyIfNew.) Callers that previously caught get() errors and continued with
 * [] will now surface the error instead of truncating the index.
 */

const DEFAULT_ATTEMPTS = 10;

export class ConditionalWriteUnavailableError extends Error {
  constructor(key, detail) {
    super(`Conditional write unavailable for "${key}": ${detail}. ` +
      `Refusing to overwrite the index non-atomically; no blind write was made by this helper.`);
    this.name = "ConditionalWriteUnavailableError";
    this.key = key;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function cloneJson(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

/**
 * Read a JSON value plus the metadata needed for a CAS write.
 * Returns { exists, value, etag } — etag is null when the store cannot
 * provide one (plain get fallback), exists is false for a missing key.
 */
async function readJsonWithEtag(store, key) {
  if (typeof store.getWithMetadata === "function") {
    const result = await store.getWithMetadata(key, {
      type: "json",
      consistency: "strong",
    });
    if (!result) return { exists: false, value: null, etag: null, conditional: true };
    const value =
      typeof result.data === "string" ? JSON.parse(result.data) : result.data;
    return { exists: true, value: value ?? null, etag: result.etag || null, conditional: true };
  }
  const value = await store.get(key, { type: "json", consistency: "strong" });
  if (value === null || value === undefined) {
    return { exists: false, value: null, etag: null, conditional: false };
  }
  return { exists: true, value, etag: null, conditional: false };
}

async function writeJson(store, key, value, condition) {
  if (typeof store.set === "function") {
    return store.set(key, JSON.stringify(value), condition || undefined);
  }
  return store.setJSON(key, value, condition || undefined);
}

/**
 * CAS-update a JSON blob: transform(latestValue) -> nextValue.
 * `normalize` maps a stored value (or null for a missing key) to the shape
 * the transform expects; updateIndex uses it to guarantee an array.
 * Resolves to the final stored value; throws after `attempts` lost races.
 */
export async function updateJson(store, key, transform, options = {}) {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const normalize = options.normalize || ((value) => value);
  const wait = options.sleep || sleep;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const { exists, value, etag, conditional } = await readJsonWithEtag(store, key);
    const latest = normalize(exists ? value : null);
    const next = await transform(cloneJson(latest));

    // Transform already satisfied by the latest value (e.g. removing an id
    // that a concurrent writer already removed, or re-adding our own ids
    // after a lost race): nothing to write, safe even without conditions.
    if (jsonEqual(next, latest)) return latest;

    // Round 6: never write without a server-side condition. An existing
    // key needs its etag; a missing key needs a store that proved it can
    // report metadata (onlyIfNew on a legacy store would be ignored).
    if (!conditional) {
      throw new ConditionalWriteUnavailableError(key,
        "store has no getWithMetadata/etag support (pre-v10 @netlify/blobs or mock)");
    }
    if (exists && !etag) {
      throw new ConditionalWriteUnavailableError(key,
        "existing value was read without an etag, so onlyIfMatch cannot be applied");
    }
    const condition = !exists ? { onlyIfNew: true } : { onlyIfMatch: etag };

    const result = await writeJson(store, key, next, condition);

    if (result && result.modified === true) return next;
    if (result && result.modified === false) {
      // Lost the race: a concurrent writer's value is stored. Loop to
      // re-read it and re-apply our delta on top of theirs.
    } else {
      // set() returned void / no modified flag: the condition was ignored
      // (legacy library). That write was NOT atomic. Do not retry, do not
      // verify-and-rewrite (that was the removed fallback): report the
      // error so the caller surfaces it instead of compounding the race.
      throw new ConditionalWriteUnavailableError(key,
        "set() did not report { modified }, so the conditional write was not honoured");
    }

    if (attempt + 1 < attempts) {
      await wait(Math.min(25 * (attempt + 1), 200) + Math.random() * 25);
    }
  }

  throw new Error(
    `Could not update "${key}" after ${attempts} attempts (concurrent writers kept winning the race)`,
  );
}

/**
 * CAS-update an index array blob (default key "index" in the submissions
 * store). transform(latestArray) must return the new array; see the module
 * header for the delta contract. Resolves to the final stored array.
 */
export async function updateIndex(store, transform, options = {}) {
  const { key = "index", attempts, sleep: wait } = options;
  return updateJson(store, key, async (latest) => {
    const next = await transform(latest);
    if (!Array.isArray(next)) {
      throw new Error(`updateIndex transform for "${key}" must return an array`);
    }
    return next;
  }, {
    attempts,
    sleep: wait,
    normalize: (value) => (Array.isArray(value) ? value : []),
  });
}

/**
 * Snapshot-scoped clear (Round 6): subtract exactly the entries that were
 * in `snapshot` from `latest`, one occurrence each. Entries added
 * concurrently (not in the snapshot, or extra occurrences of a snapshot
 * entry) are preserved, so a clear-all can never erase a concurrent add
 * from the index and orphan its record. `identity` maps an entry to a
 * comparable string (default: the entry itself for id arrays, JSON for
 * queue-entry objects).
 */
export function subtractSnapshot(latest, snapshot, identity) {
  const keyOf = identity || ((entry) =>
    typeof entry === "string" ? entry : JSON.stringify(entry));
  const remaining = new Map();
  for (const entry of snapshot || []) {
    const k = keyOf(entry);
    remaining.set(k, (remaining.get(k) || 0) + 1);
  }
  return (latest || []).filter((entry) => {
    const k = keyOf(entry);
    const count = remaining.get(k) || 0;
    if (count > 0) { remaining.set(k, count - 1); return false; }
    return true;
  });
}

/**
 * Clear an index array snapshot-scoped: read the current snapshot, let the
 * caller delete exactly those records (onSnapshot), then CAS-subtract only
 * the snapshot entries from the latest index. Concurrent additions survive.
 * Resolves to { snapshot, final }.
 */
export async function clearIndexSnapshot(store, options = {}) {
  const { key = "index", onSnapshot, identity, attempts, sleep: wait } = options;
  const raw = await store.get(key, { type: "json", consistency: "strong" });
  const snapshot = Array.isArray(raw) ? raw : [];
  if (onSnapshot) await onSnapshot(snapshot);
  const final = await updateIndex(
    store,
    (latest) => subtractSnapshot(latest, snapshot, identity),
    { key, attempts, sleep: wait },
  );
  return { snapshot, final };
}
