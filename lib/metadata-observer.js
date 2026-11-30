// Diagnostic state is separate from invalidation state. Never select purge targets here.
const maxRows = 50000;
const maxBytes = 8 * 1024 * 1024;
const rdfType = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const marker = "http://schema.org/dateModified";
const predicates = [rdfType, marker, "https://schema.org/dateModified"];
const dateTypes = ["date", "dateTime", "dateTimeStamp"].map((type) => `http://www.w3.org/2001/XMLSchema#${type}`);
const invalid = (reason) => Object.assign(new Error(reason), { observationReason: reason });

const datasetTypes = [
  "https://cube.link/Cube", "http://rdfs.org/ns/void#Dataset",
  "http://schema.org/Dataset", "https://schema.org/Dataset",
  "http://www.w3.org/ns/dcat#Dataset", "http://purl.org/linked-data/cube#DataSet",
];

export const metadataQuery = `
  SELECT DISTINCT ?dataset ?predicate ?object WHERE {
    { SELECT DISTINCT ?dataset WHERE {
      VALUES ?type { ${datasetTypes.map((iri) => `<${iri}>`).join(" ")} }
      ?dataset a ?type .
      FILTER(isIRI(?dataset))
    } }
    VALUES ?predicate { ${predicates.map((iri) => `<${iri}>`).join(" ")} }
    ?dataset ?predicate ?object .
    FILTER(?predicate != <${rdfType}> || ?object IN (${datasetTypes.map((iri) => `<${iri}>`).join(", ")}))
  }
  LIMIT ${maxRows + 1}
`;

// Bound both the query response and the saved state before parsing JSON.
async function readJson(body, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => { reject(signal.reason); body?.destroy?.(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([collectJson(body, signal), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function collectJson(body, signal) {
  let size = 0;
  const chunks = [];
  for await (const chunk of body) {
    signal.throwIfAborted();
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw invalid("byte_limit");
    chunks.push(bytes);
  }
  signal.throwIfAborted();
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readSnapshot(getObject, stateKey, signal) {
  try {
    const response = await getObject(stateKey, signal);
    const previous = await readJson(response.Body, signal);
    if (previous.version !== 1 || !Array.isArray(previous.datasets) ||
        previous.datasets.length > maxRows ||
        previous.datasets.some((item) => typeof item.iri !== "string" || !Array.isArray(item.metadata) ||
          typeof item.presentInDiscovery !== "boolean" ||
          !Number.isFinite(Date.parse(item.firstObservedAt)) || !Number.isFinite(Date.parse(item.stateObservedAt)) ||
          item.metadata.some((tuple) => !Array.isArray(tuple) || tuple.length !== 5 ||
            tuple.some((value) => typeof value !== "string"))) ||
        new Set(previous.datasets.map((item) => item.iri)).size !== previous.datasets.length ||
        !Number.isFinite(Date.parse(previous.observedAt))) {
      throw invalid("invalid_snapshot");
    }
    return previous;
  } catch (error) {
    // Only a genuinely absent object establishes a new baseline. Denied/corrupt reads must not reset it.
    if (error?.name !== "NoSuchKey") throw error;
    return null;
  }
}

/** Observe complete metadata snapshots; failures retain the last good baseline. */
export async function observeMetadata({ endpointUrl, headers, discovery, decisions, checkpoint,
  getObject, saveObject, stateKey, logEvent, fetchImpl = fetch }) {
  const startedAt = Date.now();
  const signal = AbortSignal.timeout(10000);
  let phase = "state_read";
  let httpStatus = null;
  try {
    const previous = await readSnapshot(getObject, stateKey, signal);

    phase = "query";
    const url = new URL(endpointUrl);
    url.searchParams.append("query", metadataQuery);
    const requestHeaders = new Headers(headers);
    requestHeaders.set("Accept", "application/sparql-results+json");
    const response = await fetchImpl(url, { headers: requestHeaders, signal });
    httpStatus = response.status;
    if (!response.ok) throw invalid("http_error");
    const result = await readJson(response.body, signal);
    const rows = result.results?.bindings;
    if (!Array.isArray(rows) || rows.length > maxRows) throw invalid("row_limit_or_invalid_results");
    const observedAt = new Date().toISOString();
    const grouped = new Map();
    for (const row of rows) {
      if (row.dataset?.type !== "uri" || !predicates.includes(row.predicate?.value) ||
          !row.object || !["uri", "literal", "typed-literal", "bnode"].includes(row.object.type) ||
          typeof row.object.value !== "string") throw invalid("invalid_row");
      const tuple = [row.predicate.value, row.object.type, row.object.type === "bnode" ? "" : row.object.value,
        row.object.datatype || "", row.object["xml:lang"] || ""];
      // Blank-node identifiers are not stable across runs, so they cannot form a reliable baseline.
      const items = grouped.get(row.dataset.value) || new Set();
      items.add(JSON.stringify(tuple));
      grouped.set(row.dataset.value, items);
    }

    const old = new Map((previous?.datasets || []).map((item) => [item.iri, item]));
    const discovered = new Map(discovery.map((item) => [item.dataset.value, item.lastModified?.value || null]));
    const datasets = [];
    const events = [];
    for (const [iri, values] of grouped) {
      const metadata = [...values].sort().map((value) => JSON.parse(value));
      const before = old.get(iri);
      const presentInDiscovery = discovered.has(iri);
      const changed = !before || JSON.stringify(before.metadata) !== JSON.stringify(metadata) ||
        before.presentInDiscovery !== presentInDiscovery;
      const item = { iri, metadata, presentInDiscovery,
        firstObservedAt: before?.firstObservedAt || observedAt,
        stateObservedAt: changed ? observedAt : before.stateObservedAt };
      datasets.push(item);
      if (changed) {
        const markers = metadata.filter((tuple) => tuple[0] !== rdfType);
        const anomalies = [];
        if (!presentInDiscovery) anomalies.push("excluded_from_discovery");
        if (!markers.length) anomalies.push("missing_modification_marker");
        if (markers.some((tuple) => !["literal", "typed-literal"].includes(tuple[1]) ||
            !dateTypes.includes(tuple[3]) ||
            !Number.isFinite(Date.parse(tuple[2])))) anomalies.push("invalid_modification_marker");
        if (markers.length && !markers.some((tuple) => tuple[0] === marker)) anomalies.push("https_marker_only");
        const decision = decisions.get(iri) || null;
        const markerOlderThanCheckpoint = markers.some((tuple) =>
          Number.isFinite(Date.parse(tuple[2])) && Date.parse(tuple[2]) < Date.parse(checkpoint));
        if (previous && markerOlderThanCheckpoint && decision?.reason !== "selected") {
          anomalies.push("observed_change_with_old_marker");
        }
        events.push({ datasetIri: iri,
          reason: !previous ? "baseline" : !before ? "appeared" : "changed",
          previousObservedAt: previous?.observedAt || null, observedAt,
          metadata, presentInDiscovery, firstObservedAt: item.firstObservedAt, stateObservedAt: item.stateObservedAt,
          previousMetadata: before?.metadata || null,
          previousPresentInDiscovery: before?.presentInDiscovery ?? null,
          checkpoint, discoveryMarker: discovered.get(iri) || null, decision,
          markerOlderThanCheckpoint, anomalies });
      }
      old.delete(iri);
    }
    for (const item of old.values()) {
      events.push({ datasetIri: item.iri, reason: "disappeared",
        previousObservedAt: previous.observedAt, observedAt, previousMetadata: item.metadata, anomalies: ["disappeared"] });
    }
    const snapshot = JSON.stringify({ version: 1, observedAt, datasets });
    if (Buffer.byteLength(snapshot) > maxBytes) throw invalid("snapshot_byte_limit");
    signal.throwIfAborted();
    // Emit before persisting: a failed write may repeat events, but cannot silently skip them next run.
    for (const fields of events) logEvent("metadata_changed", fields, fields.anomalies.length ? "warn" : "info");
    phase = "state_write";
    await saveObject(stateKey, snapshot, "application/json", signal);
    logEvent("metadata_observation_completed", { observedAt, previousObservedAt: previous?.observedAt || null,
      datasetCount: datasets.length, changedCount: events.length, baseline: !previous,
      durationMs: Date.now() - startedAt });
  } catch (error) {
    logEvent("metadata_observation_failed", { phase, errorName: error?.name || "UnknownError",
      reason: error?.observationReason || null, httpStatus, durationMs: Date.now() - startedAt }, "warn");
  }
}
