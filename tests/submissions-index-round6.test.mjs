// Round 6 concurrency regression tests.
// 1. No non-atomic fallback: conditional-write unavailability must error
//    without overwriting the index.
// 2. Snapshot-scoped clear-all: concurrent additions survive in the index
//    and their records are never orphaned.
import assert from "node:assert/strict";
import test from "node:test";
import {
  updateIndex, updateJson, subtractSnapshot, clearIndexSnapshot,
  ConditionalWriteUnavailableError,
} from "../netlify/functions/lib/submissions-index.mjs";
import { mergeSubmissionsIndex } from "../netlify/functions/submit-email-deal.mjs";

const noSleep = { sleep: async () => {} };
const prepend = (id) => (latest) => [id, ...latest.filter((x) => x !== id)];

// Conditional store (v10 semantics) with hooks.
class MockStore {
  constructor(seed = {}) {
    this.entries = new Map(); this.counter = 0; this.setCalls = 0;
    this.beforeSet = null; this.deleted = [];
    for (const [k, v] of Object.entries(seed)) this.rawWrite(k, v);
  }
  rawWrite(key, value) {
    this.entries.set(key, { data: JSON.stringify(value), etag: `etag-${++this.counter}` });
  }
  read(key) { const e = this.entries.get(key); return e ? JSON.parse(e.data) : null; }
  async getWithMetadata(key) {
    const e = this.entries.get(key);
    return e ? { data: JSON.parse(e.data), etag: e.etag } : null;
  }
  async get(key) { return this.read(key); }
  async delete(key) { this.deleted.push(key); this.entries.delete(key); }
  async set(key, data, options = {}) {
    this.setCalls++;
    if (this.beforeSet) this.beforeSet(key, options, this);
    const e = this.entries.get(key);
    if (options.onlyIfNew && e) return { modified: false };
    if (options.onlyIfMatch && (!e || e.etag !== options.onlyIfMatch)) return { modified: false };
    this.entries.set(key, { data, etag: `etag-${++this.counter}` });
    return { modified: true, etag: this.entries.get(key).etag };
  }
  async setJSON(key, value, options) { return this.set(key, JSON.stringify(value), options); }
}

// Store whose getWithMetadata works but set() ignores conditions (void).
class VoidSetStore extends MockStore {
  async set(key, data) {
    this.setCalls++;
    this.entries.set(key, { data, etag: `etag-${++this.counter}` });
    return undefined;
  }
}

// Store returning metadata without etag.
class NoEtagStore extends MockStore {
  async getWithMetadata(key) {
    const e = this.entries.get(key);
    return e ? { data: JSON.parse(e.data) } : null;
  }
}

// Legacy store: no getWithMetadata at all.
class LegacyStore {
  constructor(seed = {}) {
    this.values = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
    this.setCalls = 0;
  }
  async get(key) { const r = this.values.get(key); return r === undefined ? null : JSON.parse(r); }
  async set(key, data) { this.setCalls++; this.values.set(key, data); return undefined; }
  read(key) { const r = this.values.get(key); return r === undefined ? null : JSON.parse(r); }
}

// ---- 1. No non-atomic fallback -------------------------------------------

test("legacy store, existing index: throws, zero writes, index intact", async () => {
  const store = new LegacyStore({ index: ["a", "b"] });
  await assert.rejects(updateIndex(store, prepend("mine"), noSleep),
    ConditionalWriteUnavailableError);
  assert.equal(store.setCalls, 0);
  assert.deepEqual(store.read("index"), ["a", "b"]);
});

test("legacy store, missing index: throws instead of onlyIfNew blind write", async () => {
  const store = new LegacyStore();
  await assert.rejects(updateIndex(store, prepend("mine"), noSleep),
    ConditionalWriteUnavailableError);
  assert.equal(store.setCalls, 0);
  assert.equal(store.read("index"), null);
});

test("existing key without etag: throws before writing", async () => {
  const store = new NoEtagStore({ index: ["a"] });
  await assert.rejects(updateIndex(store, prepend("mine"), noSleep),
    /without an etag/);
  assert.equal(store.setCalls, 0);
  assert.deepEqual(store.read("index"), ["a"]);
});

test("set() returning void (condition ignored): error surfaces, no retry loop", async () => {
  const store = new VoidSetStore({ index: ["a"] });
  await assert.rejects(updateIndex(store, prepend("mine"), noSleep),
    /did not report \{ modified \}/);
  assert.equal(store.setCalls, 1); // reported immediately, never verify-rewrites
});

test("etag mismatch storm: bounded retries, throws, concurrent value never clobbered", async () => {
  const store = new MockStore({ index: ["old"] });
  let n = 0;
  store.beforeSet = (key, options, s) => { s.rawWrite("index", [`w${++n}`, "old"]); };
  await assert.rejects(
    updateIndex(store, prepend("mine"), { ...noSleep, attempts: 5 }),
    /after 5 attempts/);
  assert.equal(store.setCalls, 5);
  assert.ok(!store.read("index").includes("mine"));
  assert.ok(store.read("index").includes("old"));
});

test("email mergeSubmissionsIndex: legacy store throws, index untouched", async () => {
  const store = new LegacyStore({ index: ["existing"] });
  await assert.rejects(mergeSubmissionsIndex(store, ["new-id"]),
    ConditionalWriteUnavailableError);
  assert.equal(store.setCalls, 0);
  assert.deepEqual(store.read("index"), ["existing"]);
});

test("email mergeSubmissionsIndex: concurrent add unions, nothing lost", async () => {
  const store = new MockStore({ index: ["existing"] });
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    s.rawWrite("index", ["concurrent", "existing"]);
  };
  await mergeSubmissionsIndex(store, ["mine"]);
  assert.deepEqual([...store.read("index")].sort(), ["concurrent", "existing", "mine"]);
});

test("updateJson lookup index: legacy store throws, value intact", async () => {
  const store = new LegacyStore({ "asin-index": { B1: "x" } });
  await assert.rejects(
    updateJson(store, "asin-index", (latest) => ({ ...latest, B2: "y" }), noSleep),
    ConditionalWriteUnavailableError);
  assert.equal(store.setCalls, 0);
  assert.deepEqual(store.read("asin-index"), { B1: "x" });
});

// ---- 2. Snapshot-scoped clear-all -----------------------------------------

test("clear vs concurrent add: add survives in index, record not orphaned", async () => {
  const store = new MockStore({
    index: ["a", "b"], a: { id: "a" }, b: { id: "b" },
  });
  const { snapshot, final } = await clearIndexSnapshot(store, {
    onSnapshot: async (snap) => {
      for (const id of snap) await store.delete(id);
      // Concurrent writer adds a deal + index entry mid-clear.
      store.rawWrite("fresh", { id: "fresh" });
      store.rawWrite("index", ["fresh", "a", "b"]);
    },
  });
  assert.deepEqual(snapshot, ["a", "b"]);
  assert.deepEqual(final, ["fresh"]);
  assert.deepEqual(store.read("index"), ["fresh"]);
  assert.deepEqual(store.read("fresh"), { id: "fresh" }); // record reachable via index
  assert.equal(store.read("a"), null);
  assert.equal(store.read("b"), null);
});

test("clear vs concurrent add + delete: both honoured", async () => {
  const store = new MockStore({ index: ["a", "b", "c"] });
  const snapshot = ["a", "b", "c"];
  store.beforeSet = (key, options, s) => {
    store.beforeSet = null;
    // fresh added, b deleted by another writer, during our clear write.
    s.rawWrite("index", ["fresh", "a", "c"]);
  };
  const final = await updateIndex(store,
    (latest) => subtractSnapshot(latest, snapshot), noSleep);
  assert.deepEqual(final, ["fresh"]);
});

test("repeated clears: second clear removes only its own snapshot", async () => {
  const store = new MockStore({ index: ["a"] });
  await clearIndexSnapshot(store);
  assert.deepEqual(store.read("index"), []);
  store.rawWrite("index", ["x", "y"]);
  const { final } = await clearIndexSnapshot(store, {
    onSnapshot: async () => { store.rawWrite("index", ["z", "x", "y"]); },
  });
  assert.deepEqual(final, ["z"]);
  assert.deepEqual(store.read("index"), ["z"]);
});

test("queue clear: concurrent queued entry survives (object identity)", async () => {
  const e1 = { id: "1", title: "One" };
  const e2 = { id: "2", title: "Two" };
  const fresh = { id: "3", title: "Three" };
  const store = new MockStore({ queue: [e1, e2] });
  const { final } = await clearIndexSnapshot(store, {
    key: "queue",
    onSnapshot: async () => { store.rawWrite("queue", [e1, e2, fresh]); },
  });
  assert.deepEqual(final, [fresh]);
  assert.deepEqual(store.read("queue"), [fresh]);
});

test("subtractSnapshot: duplicate occurrences — only snapshot count removed", () => {
  const entry = { id: "1" };
  // Snapshot had one occurrence; a concurrent writer queued the same
  // entry again — the extra occurrence must survive.
  assert.deepEqual(subtractSnapshot([entry, entry], [entry]), [entry]);
  assert.deepEqual(subtractSnapshot(["a", "a", "b"], ["a"]), ["a", "b"]);
  assert.deepEqual(subtractSnapshot(["a", "b"], []), ["a", "b"]);
  assert.deepEqual(subtractSnapshot([], ["a"]), []);
});

test("clear with no concurrent writes empties the index", async () => {
  const store = new MockStore({ index: ["a", "b"] });
  const { snapshot, final } = await clearIndexSnapshot(store);
  assert.deepEqual(snapshot, ["a", "b"]);
  assert.deepEqual(final, []);
  assert.deepEqual(store.read("index"), []);
});

test("clear on missing index is a no-op, creates nothing blindly", async () => {
  const store = new MockStore();
  const { snapshot, final } = await clearIndexSnapshot(store);
  assert.deepEqual(snapshot, []);
  assert.deepEqual(final, []);
});
