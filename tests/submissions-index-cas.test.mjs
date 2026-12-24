import assert from "node:assert/strict";
import test from "node:test";
import { updateIndex, updateJson, subtractSnapshot, clearIndexSnapshot, ConditionalWriteUnavailableError } from "../netlify/functions/lib/submissions-index.mjs";

// Mock Netlify Blobs store with v10 conditional-write semantics:
// getWithMetadata returns { data, etag }; set with onlyIfNew / onlyIfMatch
// writes nothing and returns { modified: false } when the condition fails.
// `beforeSet` lets a test land a concurrent writer between our read and our
// write; `rawWrite` bypasses the hook (that concurrent writer's own write).
class MockStore {
  constructor(seed = {}) {
    this.entries = new Map();
    this.counter = 0;
    this.setCalls = 0;
    this.beforeSet = null;
    for (const [key, value] of Object.entries(seed)) this.rawWrite(key, value);
  }
  rawWrite(key, value) {
    this.entries.set(key, { data: JSON.stringify(value), etag: `etag-${++this.counter}` });
  }
  read(key) {
    const entry = this.entries.get(key);
    return entry ? JSON.parse(entry.data) : null;
  }
  async getWithMetadata(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    return { data: JSON.parse(entry.data), etag: entry.etag };
  }
  async get(key) {
    return this.read(key);
  }
  async set(key, data, options = {}) {
    this.setCalls++;
    if (this.beforeSet) this.beforeSet(key, options, this);
    const entry = this.entries.get(key);
    if (options.onlyIfNew && entry) return { modified: false };
    if (options.onlyIfMatch && (!entry || entry.etag !== options.onlyIfMatch)) {
      return { modified: false };
    }
    this.entries.set(key, { data, etag: `etag-${++this.counter}` });
    return { modified: true, etag: this.entries.get(key).etag };
  }
  async setJSON(key, value, options) {
    return this.set(key, JSON.stringify(value), options);
  }
}

// Legacy store: no getWithMetadata/etag, set() returns void and ignores
// conditions (pre-v10 behaviour). Round 6: updateIndex must refuse to
// write through it instead of using a non-atomic fallback.
class LegacyStore {
  constructor(seed = {}) {
    this.values = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
    this.afterSet = null;
  }
  async get(key) {
    const raw = this.values.get(key);
    return raw === undefined ? null : JSON.parse(raw);
  }
  async set(key, data) {
    this.values.set(key, data);
    if (this.afterSet) this.afterSet(key, this);
    return undefined;
  }
  read(key) {
    const raw = this.values.get(key);
    return raw === undefined ? null : JSON.parse(raw);
  }
}

const prepend = (id) => (latest) => [id, ...latest.filter((x) => x !== id)];
const noSleep = { sleep: async () => {} };

test("concurrent add + add: both ids survive, no duplicates", async () => {
  const store = new MockStore({ index: ["old"] });
  const [a, b] = await Promise.all([
    updateIndex(store, prepend("a"), noSleep),
    updateIndex(store, prepend("b"), noSleep),
  ]);
  const final = store.read("index");
  assert.deepEqual([...final].sort(), ["a", "b", "old"]);
  assert.equal(final.length, 3);
  assert.ok(a.includes("a") && b.includes("b"));
});

test("concurrent adds on a missing index: onlyIfNew loser retries and unions", async () => {
  const store = new MockStore();
  await Promise.all([
    updateIndex(store, prepend("a"), noSleep),
    updateIndex(store, prepend("b"), noSleep),
  ]);
  assert.deepEqual([...store.read("index")].sort(), ["a", "b"]);
});

test("add + remove: removal subtracts from latest, concurrent add is kept", async () => {
  const store = new MockStore({ index: ["keep", "drop"] });
  // Concurrent writer adds "fresh" after the remover read its snapshot.
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("index", ["fresh", "keep", "drop"]);
  };
  const final = await updateIndex(
    store,
    (latest) => latest.filter((id) => id !== "drop"),
    noSleep,
  );
  assert.deepEqual(final, ["fresh", "keep"]);
  assert.deepEqual(store.read("index"), ["fresh", "keep"]);
});

test("add + clear-pending: evaluated pending ids removed, concurrent add kept", async () => {
  const store = new MockStore({ index: ["pending-1", "approved-1", "pending-2"] });
  const removed = new Set(["pending-1", "pending-2"]); // evaluated as pending
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    // A new (also pending, but never evaluated by this run) deal lands.
    s.rawWrite("index", ["pending-new", "pending-1", "approved-1", "pending-2"]);
  };
  const final = await updateIndex(
    store,
    (latest) => latest.filter((id) => !removed.has(id)),
    noSleep,
  );
  assert.deepEqual(final, ["pending-new", "approved-1"]);
});

test("fetch rebuild vs concurrent add: prunes evaluated expired, keeps unseen ids", async () => {
  // Mirrors fetch-walmart-deals saveDeals: prune expired ids it evaluated,
  // union newly imported deals newest-first.
  const store = new MockStore({ index: ["walmart-expired", "other-1"] });
  const expiredIds = new Set(["walmart-expired"]);
  const addedIds = ["walmart-new-1", "walmart-new-2"]; // import order
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("index", ["email-fresh", "walmart-expired", "other-1"]);
  };
  const final = await updateIndex(store, (latest) => {
    const kept = latest.filter((id) => !expiredIds.has(id) && !addedIds.includes(id));
    return [...[...addedIds].reverse(), ...kept];
  }, noSleep);
  // New deals newest-first, concurrent email deal retained, expired pruned.
  assert.deepEqual(final, ["walmart-new-2", "walmart-new-1", "email-fresh", "other-1"]);
});

test("cleanup rebuild vs concurrent add/remove: unknown ids kept, removed survivors not resurrected", async () => {
  // Mirrors cleanup-duplicates: survivors re-sorted, evaluated snapshot known.
  const store = new MockStore({ index: ["survivor-a", "dup-b", "survivor-c"] });
  const evaluatedIds = new Set(["survivor-a", "dup-b", "survivor-c"]);
  const newIndex = ["survivor-c", "survivor-a"]; // survivors, newest first
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    // Concurrent add of "fresh"; concurrent delete of survivor-a.
    s.rawWrite("index", ["fresh", "dup-b", "survivor-c"]);
  };
  const final = await updateIndex(store, (latest) => {
    const latestIds = new Set(latest);
    const concurrentIds = latest.filter((id) => !evaluatedIds.has(id));
    return [...concurrentIds, ...newIndex.filter((id) => latestIds.has(id))];
  }, noSleep);
  assert.deepEqual(final, ["fresh", "survivor-c"]);
});

test("conflict retry: modified:false re-reads and re-applies the transform", async () => {
  const store = new MockStore({ index: ["old"] });
  let transformCalls = 0;
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("index", ["concurrent", "old"]);
  };
  const final = await updateIndex(store, (latest) => {
    transformCalls++;
    return prepend("mine")(latest);
  }, noSleep);
  assert.equal(transformCalls, 2);
  assert.equal(store.setCalls, 2);
  assert.deepEqual(final, ["mine", "concurrent", "old"]);
});

test("snapshot-scoped clear: concurrent add survives, snapshot ids removed", async () => {
  const store = new MockStore({ index: ["a", "b"] });
  const snapshot = ["a", "b"];
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("index", ["fresh", "a", "b"]);
  };
  const final = await updateIndex(store, (latest) => subtractSnapshot(latest, snapshot), noSleep);
  assert.deepEqual(final, ["fresh"]);
  assert.deepEqual(store.read("index"), ["fresh"]);
  assert.equal(store.setCalls, 2); // first attempt lost the race, retried
});

test("no-op transform performs no write", async () => {
  const store = new MockStore({ index: ["a"] });
  const final = await updateIndex(store, (latest) => latest.filter((id) => id !== "absent"), noSleep);
  assert.deepEqual(final, ["a"]);
  assert.equal(store.setCalls, 0);
});

test("append writer keeps append ordering under concurrency", async () => {
  // Mirrors capture-paypal-order (push, not unshift).
  const store = new MockStore({ index: ["first"] });
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("index", ["concurrent", "first"]);
  };
  const final = await updateIndex(
    store,
    (latest) => [...latest.filter((x) => x !== "mine"), "mine"],
    noSleep,
  );
  assert.deepEqual(final, ["concurrent", "first", "mine"]);
});

test("no conditional support: throws, index untouched, no blind write", async () => {
  const store = new LegacyStore({ index: ["old"] });
  let setCalls = 0;
  const origSet = store.set.bind(store);
  store.set = async (...args) => { setCalls++; return origSet(...args); };
  await assert.rejects(
    updateIndex(store, prepend("mine"), noSleep),
    (e) => e instanceof ConditionalWriteUnavailableError && /Refusing to overwrite/.test(e.message),
  );
  assert.equal(setCalls, 0);
  assert.deepEqual(store.read("index"), ["old"]);
});

test("no conditional support + already-satisfied transform: returns without writing", async () => {
  const store = new LegacyStore({ index: ["mine", "old"] });
  const final = await updateIndex(store, prepend("mine"), noSleep);
  assert.deepEqual(final, ["mine", "old"]);
  assert.deepEqual(store.read("index"), ["mine", "old"]);
});

test("attempts exhausted: throws instead of blind-overwriting", async () => {
  const store = new MockStore({ index: ["old"] });
  let n = 0;
  store.beforeSet = (key, options, s) => {
    s.rawWrite("index", [`concurrent-${++n}`, "old"]); // always wins
  };
  await assert.rejects(
    updateIndex(store, prepend("mine"), { ...noSleep, attempts: 3 }),
    /Could not update "index" after 3 attempts/,
  );
  assert.ok(!store.read("index").includes("mine"));
});

test("updateJson merges lookup objects without dropping concurrent entries", async () => {
  // Mirrors cleanup-duplicates asin-index overlay.
  const store = new MockStore({ "asin-index": { B000000001: "dup-id", B000000002: "keep-id" } });
  const toDelete = new Set(["dup-id"]);
  const rebuilt = { B000000001: "keeper-id" };
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("asin-index", { B000000001: "dup-id", B000000002: "keep-id", B000000003: "fresh-id" });
  };
  const final = await updateJson(store, "asin-index", (latest) => ({
    ...Object.fromEntries(
      Object.entries(latest && typeof latest === "object" ? latest : {})
        .filter(([, id]) => !toDelete.has(id)),
    ),
    ...rebuilt,
  }), noSleep);
  assert.deepEqual(final, {
    B000000002: "keep-id",
    B000000003: "fresh-id",
    B000000001: "keeper-id",
  });
});

test("transform must return an array", async () => {
  const store = new MockStore({ index: [] });
  await assert.rejects(updateIndex(store, () => null, noSleep), /must return an array/);
});
