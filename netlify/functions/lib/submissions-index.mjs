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
 *   - clear-all writers return [] — an intentional clear still wins over a
 *     concurrent add, but only after winning the CAS on a fresh etag, so the
 *     clear is a deliberate last write rather than a stale-snapshot accident.
 * Applying the transform twice to its own output should be a no-op
 * (idempotent-ish); the no-conditional fallback below relies on that.
 *
 * Fallback for stores/mocks without conditional support (no getWithMetadata,
 * no etag, or a set() that returns void and ignores the condition — the
 * legacy library behaviour): write, re-read, and verify the stored value
 * still equals what we wrote. If a concurrent writer changed it in between,
 * loop and re-apply the transform to the fresh value instead of clobbering.
 * This cannot be atomic without server-side conditions, but it converges for
 * union/subtract transforms and never blindly overwrites a value we have
 * already observed.
 *
 * Read errors are NOT swallowed: treating a failed read as "empty index"
 * and writing that back is exactly the data-loss mode this helper exists to
 * prevent. (A genuinely missing key reads as null and is handled via
 * onlyIfNew.) Callers that previously caught get() errors and continued with
 * [] will now surface the error instead of truncating the index.
 */

const DEFAULT_ATTEMPTS = 10;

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
    if (!result) return { exists: false, value: null, etag: null };
    const value =
      typeof result.data === "string" ? JSON.parse(result.data) : result.data;
    return { exists: true, value: value ?? null, etag: result.etag || null };
  }
  const value = await store.get(key, { type: "json", consistency: "strong" });
  if (value === null || value === undefined) {
    return { exists: false, value: null, etag: null };
  }
  return { exists: true, value, etag: null };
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
    const { exists, value, etag } = await readJsonWithEtag(store, key);
    const latest = normalize(exists ? value : null);
    const next = await transform(cloneJson(latest));

    // Transform already satisfied by the latest value (e.g. removing an id
    // that a concurrent writer already removed, or re-adding our own ids
    // after a lost race): nothing to write.
    if (exists && jsonEqual(next, latest)) return latest;
    if (!exists && jsonEqual(next, latest)) return latest;

    const condition = !exists
      ? { onlyIfNew: true }
      : etag
        ? { onlyIfMatch: etag }
        : null;

    const result = await writeJson(store, key, next, condition);

    if (result && result.modified === true) return next;
    if (result && result.modified === false) {
      // Lost the race: a concurrent writer's value is stored. Loop to
      // re-read it and re-apply our delta on top of theirs.
    } else {
      // No conditional-write support (void return / condition ignored, or
      // no etag to condition on): verify our value survived. If a
      // concurrent writer overwrote it, loop and re-apply the transform
      // to the fresh value rather than blindly rewriting our snapshot.
      const verify = await readJsonWithEtag(store, key);
      const stored = normalize(verify.exists ? verify.value : null);
      if (jsonEqual(stored, next)) return next;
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
