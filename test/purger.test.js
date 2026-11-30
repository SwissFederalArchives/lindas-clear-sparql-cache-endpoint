import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run the actual entry point with offline SPARQL/S3/HTTP boundaries.
function run(enabled, failure = false, s3 = true, { level = "1", rows = [{
  dataset: { value: "https://example.org/cube" },
  lastModified: { value: "2026-11-11T13:47:14Z", datatype: { value: "http://www.w3.org/2001/XMLSchema#dateTime" } },
}] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "purger-observation-"));
  const actions = join(dir, "actions.jsonl");
  const preamble = `import {appendFileSync} from "node:fs";
    const record = (value) => appendFileSync(${JSON.stringify(actions)}, JSON.stringify(value)+"\\n");`;
  const modules = {
    dotenv: "export default {config(){}};",
    "sparql-http-client": preamble + `export class ParsingClient {
      headers = new Headers();
      query = {select: async () => { record({action:"discovery"}); return ${JSON.stringify(rows)}; }};
    }`,
    "./lib/s3.js": preamble + `
      export const getObject = async (key) => {
        if (key.endsWith(".metadata-v1.json")) throw Object.assign(new Error(),{name:"NoSuchKey"});
        return {Body:key === "last_timestamp.txt" ? "2026-11-11T12:44:02Z" : "{}"};
      };
      export const getDataAsString = async (body) => body;
      export const saveObject = async (key) => record({action:"save",key});`,
  };
  writeFileSync(join(dir, "loader.mjs"), `const modules = ${JSON.stringify(modules)};
    export async function resolve(specifier,context,next) {
      if(Object.hasOwn(modules,specifier)) return {url:"data:text/javascript,"+encodeURIComponent(modules[specifier]),shortCircuit:true};
      return next(specifier,context);
    }`);
  writeFileSync(join(dir, "bootstrap.mjs"), preamble + `
    import {register} from "node:module";
    register("./loader.mjs",import.meta.url);
    globalThis.fetch = async (url, options) => {
      if(options.method === "PURGE") {record({action:"purge"});return {status:200,statusText:"OK",text:async()=>"Invalidated 1 objects"};}
      record({action:"observation"});
      if(${failure}) throw new Error("secret");
      return new Response(JSON.stringify({results:{bindings:[]}}),{status:200});
    };`);
  try {
    const result = spawnSync(process.execPath, ["--import", join(dir, "bootstrap.mjs"),
      new URL("../index.js", import.meta.url).pathname], { encoding: "utf8", timeout: 15000,
      env: { PATH: process.env.PATH, TZ: "UTC", LOG_LEVEL: level, S3_ENABLED: String(s3),
        METADATA_OBSERVATION_ENABLED: String(enabled), CACHE_ENDPOINT: "http://cache.local/",
        SPARQL_ENDPOINT_URL: "http://data.local/query", DEFAULT_PREVIOUS_DATE: "2026-11-11T12:44:02Z" } });
    assert.ifError(result.error);
    const events = (result.stdout + "\n" + result.stderr).split("\n")
      .filter((line) => line.startsWith("{\"level\":")).map(JSON.parse);
    return { status: result.status, events,
      actions: readFileSync(actions, "utf8").trim().split("\n").map(JSON.parse) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("observation is off by default and normal invalidation has no extra HTTP reads", () => {
  const result = run(false);
  assert.equal(result.status, 0);
  assert.equal(result.actions.filter((item) => item.action === "purge").length, 3);
  assert.ok(!result.actions.some((item) => item.action === "observation"));
});

test("enabled observation preserves purge/checkpoint operations and makes outcomes visible in normal mode", () => {
  const before = run(false);
  const after = run(true);
  assert.equal(after.status, 0);
  assert.deepEqual(after.actions.filter((item) => item.action !== "observation" &&
    !item.key?.endsWith(".metadata-v1.json")), before.actions);
  for (const event of ["dataset_decision", "purge_result", "checkpoint_saved", "metadata_observation_completed"]) {
    assert.ok(after.events.some((item) => item.event === event), event);
  }
  assert.ok(after.actions.some((item) => item.key === "last_timestamp.txt.metadata-v1.json"));
});

test("observer failure does not fail the purger or alter invalidation state writes", () => {
  const result = run(true, true);
  assert.equal(result.status, 0);
  assert.ok(result.events.some((item) => item.event === "metadata_observation_failed"));
  assert.ok(!result.actions.some((item) => item.key?.endsWith(".metadata-v1.json")));
});

test("enabling observation without S3 reports misconfiguration without adding reads", () => {
  const result = run(true, false, false);
  assert.equal(result.status, 0);
  assert.ok(result.events.some((item) => item.reason === "s3_required"));
  assert.ok(!result.actions.some((item) => item.action === "observation"));
});


test("legacy wording remains searchable within single structured events", () => {
  const result = run(true);
  const event = (name) => result.events.find((item) => item.event === name);
  assert.equal(event("run_started").message, "Checking for cubes modified after 2026-11-11T12:44:02.000Z:");
  assert.equal(event("dataset_decision").message, "  - https://example.org/cube was last modified on 2026-11-11T13:47:14.000Z");
  assert.equal(event("purges_completed").message, "Found 3 cache entries to clear:");
  assert.equal(event("purge_result").message, "  - https://example.org/cube (200 OK): Invalidated 1 objects");
  assert.equal(result.events.filter((item) => item.event === "dataset_decision").length, 1);
  assert.equal(result.events.filter((item) => item.event === "purge_result").length, 3);
});

test("detailed logs retain S3 and skip wording without dumping stored state", () => {
  const result = run(false, false, true, { level: "0", rows: [
    { dataset: { value: "https://example.org/missing" } },
    { dataset: { value: "https://example.org/unsupported" }, lastModified: {
      value: "2026-11-11", datatype: { value: "http://www.w3.org/2001/XMLSchema#string" },
    } },
  ] });
  assert.equal(result.status, 0);
  const event = (name) => result.events.find((item) => item.event === name);
  assert.equal(event("checkpoint_loaded").message, "Last timestamp found in S3: 2026-11-11T12:44:02Z");
  assert.equal(event("simple_date_state_loaded").message, "Simple date workaround data found in S3:");
  assert.equal(event("simple_date_state_loaded").entryCount, 0);
  assert.deepEqual(result.events.filter((item) => item.event === "dataset_decision").map((item) => item.message), [
    "  - https://example.org/missing has no dateModified value, skipping…",
    "  - https://example.org/unsupported don't have a dateTime value, skipping…",
  ]);
});
