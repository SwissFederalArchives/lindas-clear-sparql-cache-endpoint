import assert from "node:assert/strict";
import { test } from "node:test";
import { observeMetadata, metadataQuery } from "../lib/metadata-observer.js";

const iri = "https://example.org/cube";
const type = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const marker = "http://schema.org/dateModified";
const datatype = "http://www.w3.org/2001/XMLSchema#dateTime";
const row = (predicate, value, extra = {}) => ({ dataset: { type: "uri", value: iri },
  predicate: { type: "uri", value: predicate }, object: { type: "literal", value, ...extra } });
const rows = [row(type, "https://cube.link/Cube", { type: "uri" }),
  row(marker, "2026-11-11T12:00:00Z", { datatype })];
const body = (value) => (async function* () { yield Buffer.from(JSON.stringify(value)); })();

function harness() {
  let saved;
  let currentRows = rows;
  let readError;
  let writeError;
  let httpStatus = 200;
  let responseBody;
  let deadline;
  const events = [];
  const writes = [];
  let queries = 0;
  const run = (options = {}) => observeMetadata({
    endpointUrl: "https://example.org/query", headers: { Authorization: "Basic secret" },
    discovery: [], decisions: new Map(), checkpoint: "2026-11-11T12:44:00Z", stateKey: "test.metadata-v1.json",
    logEvent: (event, fields, level) => events.push({ event, ...fields, level }),
    getObject: async (key, signal) => {
      assert.equal(key, "test.metadata-v1.json");
      assert.ok(signal instanceof AbortSignal);
      deadline = signal;
      if (readError) throw readError;
      if (!saved) throw Object.assign(new Error("absent"), { name: "NoSuchKey" });
      return { Body: body(JSON.parse(saved)) };
    },
    saveObject: async (key, value, contentType, signal) => {
      assert.equal(signal, deadline);
      assert.equal(contentType, "application/json");
      if (writeError) throw writeError;
      saved = value;
      writes.push(value);
    },
    fetchImpl: async (url, options) => {
      queries++;
      assert.equal(options.headers.get("Authorization"), "Basic secret");
      assert.equal(options.signal, deadline);
      assert.equal(new URL(url).searchParams.get("query"), metadataQuery);
      return { ok: httpStatus === 200, status: httpStatus,
        body: responseBody || body({ results: { bindings: currentRows } }) };
    }, ...options,
  });
  return { run, events, writes, setRows: (value) => { currentRows = value; },
    setReadError: (value) => { readError = value; }, setWriteError: (value) => { writeError = value; },
    setStatus: (value) => { httpStatus = value; }, setBody: (value) => { responseBody = value; },
    setState: (value) => { saved = value; }, state: () => JSON.parse(saved), queries: () => queries };
}

test("unchanged inventory emits no repeated events despite reordered or duplicate rows", async () => {
  const h = harness();
  await h.run();
  assert.equal(h.events.filter((e) => e.event === "metadata_changed").length, 1);
  assert.equal(h.events[0].reason, "baseline");
  const first = h.state().datasets[0].firstObservedAt;
  h.setRows([rows[1], rows[0], rows[0]]);
  await h.run();
  assert.equal(h.events.filter((e) => e.event === "metadata_changed").length, 1);
  assert.equal(h.events.at(-1).changedCount, 0);
  assert.equal(h.state().datasets[0].firstObservedAt, first);
});

test("changed and newly visible old markers are recorded even when normal discovery excludes them", async () => {
  const h = harness();
  await h.run();
  h.setRows([rows[0], row(marker, "2026-11-11T12:01:00Z", { datatype }),
    { ...rows[0], dataset: { type: "uri", value: iri + "/new" } },
    { ...rows[1], dataset: { type: "uri", value: iri + "/new" } }]);
  await h.run();
  const changes = h.events.filter((e) => e.event === "metadata_changed" && e.reason !== "baseline");
  assert.deepEqual(changes.map((e) => e.reason), ["changed", "appeared"]);
  assert.ok(changes.every((e) => e.anomalies.includes("observed_change_with_old_marker")));
  assert.ok(changes.every((e) => e.anomalies.includes("excluded_from_discovery")));
  assert.deepEqual(changes[0].previousMetadata, h.events[0].metadata);
});

test("discovery-only changes carry selection details without suggesting publication time", async () => {
  const h = harness();
  await h.run();
  await h.run({ discovery: [{ dataset: { value: iri }, lastModified: { value: "2026-11-11T12:00:00Z" } }],
    decisions: new Map([[iri, { reason: "selected" }]]) });
  const event = h.events.filter((e) => e.event === "metadata_changed").at(-1);
  assert.equal(event.presentInDiscovery, true);
  assert.equal(event.previousPresentInDiscovery, false);
  assert.equal(event.decision.reason, "selected");
  assert.ok(!event.anomalies.includes("observed_change_with_old_marker"));
});

test("missing, HTTPS-only, invalid markers and unstable blank-node labels are handled", async () => {
  const h = harness();
  h.setRows([rows[0]]);
  await h.run();
  assert.ok(h.events[0].anomalies.includes("missing_modification_marker"));
  h.setRows([rows[0], row("https://schema.org/dateModified", "invalid", { datatype })]);
  await h.run();
  let event = h.events.filter((e) => e.event === "metadata_changed").at(-1);
  assert.ok(event.anomalies.includes("https_marker_only"));
  assert.ok(event.anomalies.includes("invalid_modification_marker"));
  h.setRows([rows[0], row(marker, "node-1", { type: "bnode" })]);
  await h.run();
  event = h.events.filter((e) => e.event === "metadata_changed").at(-1);
  assert.ok(event.anomalies.includes("invalid_modification_marker"));
  const count = h.events.filter((e) => e.event === "metadata_changed").length;
  h.setRows([rows[0], row(marker, "node-2", { type: "bnode" })]);
  await h.run();
  assert.equal(h.events.filter((e) => e.event === "metadata_changed").length, count);
});

test("disappearing datasets are recorded and reappearance starts a new observation", async () => {
  const h = harness();
  await h.run();
  h.setRows([]);
  await h.run();
  assert.equal(h.events.filter((e) => e.event === "metadata_changed").at(-1).reason, "disappeared");
  h.setRows(rows);
  await h.run();
  assert.equal(h.events.filter((e) => e.event === "metadata_changed").at(-1).reason, "appeared");
});

for (const mode of ["denied", "corrupt", "http", "json", "row_limit", "bytes", "invalid_row", "timeout", "write"]) {
  test(`${mode} failure preserves baseline and emits an operational warning`, async () => {
    const h = harness();
    await h.run();
    const baseline = h.writes[0];
    if (mode === "denied") h.setReadError(Object.assign(new Error("secret"), { name: "AccessDenied" }));
    if (mode === "corrupt") h.setState(JSON.stringify({ version: 9000 }));
    if (mode === "http") h.setStatus(503);
    if (mode === "json") h.setBody((async function* () { yield Buffer.from("invalid"); })());
    if (mode === "row_limit") h.setRows(Array(50001).fill(rows[0]));
    if (mode === "bytes") h.setBody((async function* () { yield Buffer.alloc(8 * 1024 * 1024 + 1); })());
    if (mode === "invalid_row") h.setRows([{}]);
    if (mode === "timeout") h.setBody((async function* () { yield await Promise.reject(new DOMException("secret", "TimeoutError")); })());
    if (mode === "write") {
      h.setRows([rows[0]]);
      h.setWriteError(new Error("secret"));
    }
    await h.run();
    assert.equal(h.writes.length, 1);
    assert.equal(h.writes[0], baseline);
    const failure = h.events.at(-1);
    assert.equal(failure.event, "metadata_observation_failed");
    assert.equal(failure.level, "warn");
    assert.ok(!JSON.stringify(failure).includes("secret"));
    if (mode === "denied" || mode === "corrupt") assert.equal(h.queries(), 1);
  });
}

test("query covers missing markers and broader dataset types, and has a truncation sentinel", () => {
  for (const value of ["cube.link/Cube", "void#Dataset", "dcat#Dataset", "cube#DataSet",
    "http://schema.org/Dataset", "https://schema.org/Dataset", "https://schema.org/dateModified", "LIMIT 50001"]) {
    assert.ok(metadataQuery.includes(value), value);
  }
});


test("deadline aborts a stalled response body without advancing the baseline", async () => {
  const h = harness();
  await h.run();
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => originalTimeout(5);
  h.setBody((async function* () {
    await new Promise((resolve) => setTimeout(resolve, 50));
    yield Buffer.from("{}");
  })());
  try {
    const outcome = await Promise.race([
      h.run().then(() => "completed"),
      new Promise((resolve) => setTimeout(() => resolve("stalled"), 25)),
    ]);
    assert.equal(outcome, "completed", "must return before the stalled body resumes");
    assert.equal(h.writes.length, 1);
    assert.equal(h.events.at(-1).event, "metadata_observation_failed");
    assert.equal(h.events.at(-1).errorName, "TimeoutError");
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});
