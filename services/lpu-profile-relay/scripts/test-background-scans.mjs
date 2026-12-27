import assert from "node:assert/strict";
import { createRelay, createScanQueue, verifyScanRunner, verifySchedulerSecret } from "../worker/index.js";
import { authorized as schedulerAuthorized, createScheduler } from "../../lpu-scan-scheduler/worker/core.mjs";
import { randomUUID, webcrypto } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ts = require("../../../node_modules/typescript");
class Bucket {
  values = new Map();
  async get(key) { const value = this.values.get(key); return value ? { etag: value.etag, json: async () => structuredClone(value.body) } : null; }
  async head(key) { return this.values.has(key) ? {} : null; }
  async put(key, body, options = {}) {
    const previous = this.values.get(key);
    if (options.onlyIf?.etagMatches && previous?.etag !== options.onlyIf.etagMatches) return null;
    if (options.onlyIf?.etagDoesNotMatch === "*" && previous) return null;
    const value = { etag: randomUUID(), body: JSON.parse(body), uploaded: new Date() };
    this.values.set(key, value); return { etag: value.etag };
  }
  async delete(key) { this.values.delete(key); }
  async list({ prefix, limit }) { return { objects: [...this.values].filter(([key]) => key.startsWith(prefix)).slice(0, limit).map(([key, value]) => ({ key, uploaded: value.uploaded })) }; }
}
let now = Date.now(), calls = 0, limited = true, active = 0, peak = 0;
const bucket = new Bucket();
const queue = createScanQueue({ now: () => now, authorize: async () => true, readProfile: async id => {
  calls++; active++; peak = Math.max(peak, active);
  await new Promise(r => setTimeout(r, 1)); active--;
  if (limited && calls > 6) return { status: 429, body: { retryAt: now + 1200_000 } };
  return { status: 200, fetchedAt: now, body: { data: { userId: id, displayName: `Owner ${id}`, collections: { own: ["wanted-lock"] } } } };
} });
const origin = "https://todd-lpu-profile-relay.nice-life.chatgpt.site";
const api = (path, init) => queue.fetch(new Request(origin + path, init), { BUCKET: bucket });
for (const site of ["https://gnarly-todd.github.io", "https://todd-lock-analytics.nice-life.chatgpt.site", "https://untrusted.example"]) {
  const response = await api("/api/owner-scans", { method: "OPTIONS", headers: { Origin: site } });
  const allowed = site !== "https://untrusted.example";
  assert.equal(response.status, allowed ? 204 : 403);
  assert.equal(response.headers.get("access-control-allow-origin"), allowed ? site : null);
}
const tick = async () => (await api("/api/owner-scans/tick", { method: "POST" })).json();
const ids = Array.from({ length: 450 }, (_, i) => `background-owner-id-${String(i).padStart(4,"0")}`);
let failNextPoll = false;
const snapshots = new Map();
const storage = () => { const values = new Map(); return { getItem: k => values.get(k) || null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) }; };
const browser = { location: { hostname: "gnarly-todd.github.io" }, localStorage: storage(), sessionStorage: storage(), setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };
class RateError extends Error { constructor(retryAt) { super("cooldown"); this.retryAt = retryAt; } }
function client(requestApi = api) {
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync("app/cloud-owner-scans.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    module, exports: module.exports, window: browser, document: { addEventListener() {}, removeEventListener() {} },
    crypto: webcrypto, AbortSignal, Date, Map, fetch: (url, init) => {
      if (failNextPoll && url.includes("cursor=")) { failNextPoll = false; return Promise.reject(new Error("Connection discarded during lock")); }
      return requestApi(url.replace(origin, ""), init);
    },
    require: name => name === "./lpu-request" ? { LpuRateLimitError: RateError, RELAY_ORIGIN: origin } : { isExcludedOwner: id => id === "cLfKbWZnfGVAqIb18AoR7cjtr323", hydrateOwnerCache: async () => {}, readOwnerCache: id => snapshots.get(id), writeOwnerBatch: async batch => { for (const snapshot of batch) snapshots.set(snapshot.id, snapshot); } },
  });
  return module.exports;
}
const candidates = ids.map(id => ({ id }));
const controller = new AbortController();
let firstProgress;
const initialStates = [];
const scan = client().loadCloudOwnerSnapshots("selected-profile", candidates, { signal: controller.signal, onProgress: p => { firstProgress = p; initialStates.push(p.backgroundState); } }).catch(() => {});
for (let i=0; i<100 && !firstProgress; i++) await new Promise(r=>setTimeout(r,1));
await new Promise(r => setTimeout(r, 20));
const saved = client().readCloudScan("selected-profile");
assert(saved, "Background job identity persists before submission");
assert.equal(initialStates[0], "submitting", "The app does not claim the job is queued before server acknowledgement");
assert(initialStates.includes("queued"));
controller.abort(); await scan;
assert.equal(calls, 0, "The browser does not fetch owner profiles");
await tick();
assert.equal(peak, 3);
const pausedCalls = calls;
const paused = await tick();
assert.equal(paused.status, "cooldown"); assert.equal(calls, pausedCalls);
const job = await (await api(`/api/owner-scans/${saved.id}`)).json();
assert.equal(job.processed, 6); assert.equal(job.state, "cooldown");
limited = false; now += 1200_001;
for (let i=0; i<10; i++) await tick();
const complete = await (await api(`/api/owner-scans/${saved.id}`)).json();
assert.equal(complete.processed, 450); assert.equal(complete.state, "complete");
assert.equal(complete.snapshots.length, 25); assert(complete.hasMore);
const beforeReturn = calls;
let restored;
failNextPoll = true;
browser.setTimeout = (callback, ms) => setTimeout(callback, Math.min(ms, 10));
let advances = 0;
await client((path, init) => {
  if (path.includes("action=advance")) advances++;
  return api(path, init);
}).loadCloudOwnerSnapshots("selected-profile", candidates, { signal: new AbortController().signal, onProgress: p => restored = p });
assert.equal(advances, 1, "Paging through completed results must not start redundant batches");
assert.equal(restored.snapshots.length, 450);
assert.equal(restored.serverProgress.total, 450);
assert.equal(restored.serverProgress.processed, 450);
assert.equal(restored.serverProgress.fresh, 450);
assert.equal(restored.serverProgress.failed, 0);
assert.equal(restored.serverProgress.updatedAt, now);
assert(restored.serverProgress.checkedAt > 0);
assert.equal(snapshots.size, 450); assert.equal(calls, beforeReturn);
assert.equal(client().readCloudScan("selected-profile"), null);
// Idempotent creates and independent cache-first scans reuse server snapshots.
const secondId = randomUUID();
for(let i=0;i<2;i++) await api("/api/owner-scans", { method: "POST", body: JSON.stringify({ id: secondId, ids, force:false }) });
for(let i=0;i<9;i++) await tick();
assert.equal(calls, beforeReturn);
assert.equal((await (await api(`/api/owner-scans/${secondId}`)).json()).processed, 450);
const cancelId = randomUUID();
await api("/api/owner-scans", { method: "POST", body: JSON.stringify({ id: cancelId, ids, force:true }) });
await api(`/api/owner-scans/${cancelId}`, { method: "DELETE" }); await tick();
assert.equal(calls, beforeReturn); assert.equal((await (await api(`/api/owner-scans/${cancelId}`)).json()).state, "cancelled");
assert.equal((await api("/api/owner-scans", { method:"POST", body:"garbage" })).status, 400);
assert.equal((await api(`/api/owner-scans/${saved.id}`, { headers:{ Origin:"https://untrusted.invalid" } })).status, 403);
assert.equal((await createScanQueue({}).fetch(new Request(origin+"/api/owner-scans/tick", {method:"POST"}), { BUCKET:bucket })).status, 403);
console.log("PASS: 450-profile scan continues after browser abort, durable cooldown, three-worker bound, completion without browser, pagination, reload restoration, idempotence, shared cache, cancellation and CORS.");
// Verify the actual signature and pinning policy, including tampering/expiry.
const keys = await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"}, true, ["sign","verify"]);
const jwk = { ...await crypto.subtle.exportKey("jwk",keys.publicKey), kid: randomUUID() };
const claims = { iss:"https://token.actions.githubusercontent.com",aud:origin,repository:"gnarly-todd/LPUAnalytics",ref:"refs/heads/main",workflow_ref:"gnarly-todd/LPUAnalytics/.github/workflows/owner-scans.yml@refs/heads/main",event_name:"push",nbf:Math.floor(Date.now()/1000)-10,exp:Math.floor(Date.now()/1000)+300 };
async function signed(overrides={}) { const parts=[{alg:"RS256",kid:jwk.kid},{...claims,...overrides}].map(x=>Buffer.from(JSON.stringify(x)).toString("base64url")); const signature=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",keys.privateKey,new TextEncoder().encode(parts.join("."))); return [...parts,Buffer.from(signature).toString("base64url")].join("."); }
const check = async token => verifyScanRunner(new Request(origin,{headers:{Authorization:`Bearer ${token}`}}),async()=>Response.json({keys:[jwk]}));
assert(await check(await signed()));
for(const override of [{repository:"other/repo"},{workflow_ref:"gnarly-todd/LPUAnalytics/.github/workflows/pages.yml@refs/heads/main"},{exp:1},{aud:"other"},{ref:"refs/heads/other"}]) assert(!await check(await signed(override)));
assert(!await check((await signed()).slice(0,-10)+"tampered"));
console.log("PASS: GitHub OIDC signature verification, workflow/repository/branch/audience pinning, expired and forged runner rejection.");

// Progress UI uses server counts, rather than inferring completion from downloaded pages.
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const progressModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync("app/server-scan-progress.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText, {
  module: progressModule, exports: progressModule.exports,
  require: name => name === "./activity-status" ? { DataTimestamp: ({value}) => React.createElement("time", null, String(value)) } : require(name),
});
const Panel = progressModule.exports.default;
const progress = { total: 450, processed: 125, fresh: 100, cached: 20, failed: 5, updatedAt: 1000, checkedAt: 2000, retryAt: 67000 };
const renderPanel = (state, data=progress, busy=true, clock=2000) => renderToStaticMarkup(React.createElement(Panel, {state, progress:data, busy, now:clock}));
const runningHtml = renderPanel("running");
assert(runningHtml.includes("125 of 450 profiles checked"));
assert(runningHtml.includes("27%"));
assert(runningHtml.includes("325 remaining"));
assert(runningHtml.includes("Server cache"));
assert(runningHtml.includes("Last server update"));
assert(runningHtml.includes("Last status received"));
assert(renderPanel("cooldown").includes("1m 05s"));
assert(renderPanel("cooldown",progress,true,68000).includes("Cooldown ended"));
assert(renderPanel("reconnecting").includes("Showing the last received progress"));
assert(renderPanel("complete",{...progress,processed:450},false).includes("Complete with failures"));
assert(renderPanel("cancelled",progress,false).includes("Stopped"));
const sending = renderToStaticMarkup(React.createElement(Panel, {state:"submitting",busy:true}));
assert(sending.includes("Wait for server confirmation"));
assert(!sending.includes("You can lock your phone"));
assert(!sending.includes("0 of 0"));
console.log("PASS: exact server progress counts, percentage, remaining, failure totals, timestamps, live cooldown formatting, reconnecting, complete and stopped states.");

// A single runner must keep processing after the first 50 and through cooldowns.
const { drainScans } = await import("../../../scripts/run-owner-scans.mjs");
let runnerNow = 0, runnerChecks = 0;
const results = [
  { status: "checked", processed: 50, pending: 1 },
  { status: "cooldown", pending: 1, retryAt: 120000 },
  { status: "cooldown", pending: 1, retryAt: 120000 },
  { status: "checked", processed: 50, pending: 1 },
  { status: "checked", processed: 50, pending: 0 },
];
const moreWork = await drainScans({ check: async () => { runnerChecks++; return results.shift(); }, wait: async ms => { runnerNow += ms; }, now: () => runnerNow });
assert.equal(moreWork, false);
assert.equal(runnerChecks, 5, "A runner does not exit after one batch or a cooldown");
assert(runnerNow >= 120000, "Cooldown is not bypassed");
const handoff = await drainScans({ check: async () => ({ status: "checked", pending: 1 }), wait: async ms => { runnerNow += ms; }, now: () => runnerNow, durationMs: 30000 });
assert(handoff, "Pending work requests a handoff before the runner deadline");
const batchId = randomUUID();
const backgroundWork = [];
const beforeBatch = calls;
await queue.fetch(new Request(origin+"/api/owner-scans", { method:"POST", body:JSON.stringify({id:batchId,ids:ids.slice(0,10),force:true}) }), {BUCKET:bucket}, { waitUntil: p => backgroundWork.push(p) });
assert.equal(backgroundWork.length, 1, "Submission starts a batch without waiting for cron");
await Promise.all(backgroundWork);
assert.equal(calls-beforeBatch, 3, "Submission batch is bounded to three requests");
await api(`/api/owner-scans/${batchId}`, { method:"DELETE" });
console.log("PASS: runner drains multiple batches, waits through cooldowns, hands off long jobs, and starts a bounded batch on submission.");

// A saved scan is not reported as accepted until the durable scheduler has
// acknowledged it. Retrying the same submission must never duplicate it.
const wakeSecret = "wake-" + "a".repeat(40);
const tickSecret = "tick-" + "b".repeat(40);
const authRequest = (secret) =>
  new Request(origin, { headers: { Authorization: `Bearer ${secret}` } });
assert(await verifySchedulerSecret(authRequest(tickSecret), tickSecret));
assert.equal(await verifySchedulerSecret(authRequest("wrong"), tickSecret), false);
assert.equal(await verifySchedulerSecret(authRequest(tickSecret), "short"), false);
let wakes = 0;
const scheduleBucket = new Bucket();
const durableQueue = createScanQueue({
  now: () => now,
  authorize: async () => true,
  readProfile: async () => {
    throw new Error("No upstream request expected");
  },
  fetchScheduler: async (url, init) => {
    wakes++;
    assert.equal(url, "https://scheduler.example/wake");
    assert.equal(init.headers.Authorization, `Bearer ${wakeSecret}`);
    assert.equal(init.redirect, "manual");
    if (wakes === 1) throw new Error("Temporary outage");
    return new Response(null, { status: 202 });
  },
});
const scanId = randomUUID();
const body = JSON.stringify({ id: scanId, ids: ids.slice(0, 3), force: false });
const schedulerEnv = {
  BUCKET: scheduleBucket,
  SCAN_SCHEDULER_URL: "https://scheduler.example",
  SCAN_WAKE_SECRET: wakeSecret,
};
const submit = () =>
  durableQueue.fetch(
    new Request(origin + "/api/owner-scans", { method: "POST", body }),
    schedulerEnv,
  );
assert.equal((await submit()).status, 503);
assert(await scheduleBucket.head(`pending/${scanId}`), "A failed wake preserves the scan");
await scheduleBucket.delete(`pending/${scanId}`);
assert.equal((await submit()).status, 200, "The same saved job can be safely resubmitted");
assert(await scheduleBucket.head(`pending/${scanId}`), "Retry repairs an interrupted queue write");
assert.equal(wakes, 2);
assert.equal((await scheduleBucket.list({ prefix: "pending/", limit: 100 })).objects.length, 1);
console.log("PASS: scheduler authentication and idempotent scan recovery after a failed wake.");

// Exercise the relay and the durable scheduler together after the browser has
// disconnected, including an actual upstream cooldown and resumption.
let clock = 1_000_000,
  alarmAt = null,
  reads = 0,
  hitLimit = false;
const integrationBucket = new Bucket();
const schedulerState = {
  storage: {
    async getAlarm() {
      return alarmAt;
    },
    async setAlarm(value) {
      alarmAt = value;
    },
    async get() {
      return 0;
    },
    async put() {},
    async delete() {},
  },
};
let integrationQueue;
const integrationEnv = {
  BUCKET: integrationBucket,
  SCAN_TICK_SECRET: tickSecret,
  SCAN_SCHEDULER_URL: "https://scheduler.example",
  SCAN_WAKE_SECRET: wakeSecret,
};
const liveScheduler = createScheduler(schedulerState, integrationEnv, {
  now: () => clock,
  send: async (url, init) => integrationQueue.fetch(new Request(url, init), integrationEnv),
});
integrationQueue = createScanQueue({
  now: () => clock,
  readProfile: async (id) => {
    reads++;
    if (!hitLimit && reads === 4) {
      hitLimit = true;
      return { status: 429, body: { retryAt: clock + 120_000 } };
    }
    return {
      status: 200,
      fetchedAt: clock,
      body: { data: { userId: id, displayName: "Owner", collections: { own: ["wanted-lock"] } } },
    };
  },
  fetchScheduler: async (url, init) => {
    assert(await schedulerAuthorized(new Request(url, init), wakeSecret));
    await liveScheduler.wake();
    return new Response(null, { status: 202 });
  },
});
const integrationId = randomUUID();
const integrationIds = ids.slice(0, 9);
const integrationPost = await integrationQueue.fetch(
  new Request(origin + "/api/owner-scans", {
    method: "POST",
    body: JSON.stringify({ id: integrationId, ids: integrationIds, force: true }),
  }),
  integrationEnv,
);
assert.equal(integrationPost.status, 202);
assert.equal(alarmAt, clock + 1_000);
clock = alarmAt;
alarmAt = null;
await liveScheduler.run();
let integrationJob = await (await integrationBucket.get(`jobs/${integrationId}`)).json();
assert.equal(integrationJob.state, "cooldown");
assert.equal(alarmAt, clock + 120_000, "The scheduler waits for the upstream cooldown");
const beforeResume = reads;
clock = alarmAt;
alarmAt = null;
await liveScheduler.run();
integrationJob = await (await integrationBucket.get(`jobs/${integrationId}`)).json();
assert.equal(integrationJob.state, "complete");
assert.equal(integrationJob.done.length, integrationIds.length);
assert.equal(alarmAt, null, "The coordinator goes idle after the queue completes");
assert(reads > beforeResume, "The scheduler resumed without another browser request");
assert.equal((await integrationBucket.list({ prefix: "pending/", limit: 100 })).objects.length, 0);
console.log(
  "PASS: a closed-browser scan wakes, respects a real cooldown, and resumes to completion.",
);

// Model the upstream fixed window, including its penalty for a 429. A scan
// should pause from successful response headers before triggering that penalty.
let quotaClock = 1_000_000, resetAt = quotaClock + 60_000, remaining = 60;
let quotaRequests = 0, rejections = 0, pauses = 0;
const quotaBucket = new Bucket();
const quotaRelay = createRelay({
  now: () => quotaClock,
  fetchUpstream: async url => {
    if (quotaClock >= resetAt) { resetAt = quotaClock + 60_000; remaining = 60; }
    quotaRequests++;
    if (!remaining) { rejections++; return new Response("", { status: 429, headers: { "Retry-After": "90" } }); }
    remaining--;
    const ownerId = decodeURIComponent(url.split("/").at(-1));
    return Response.json({ data: { userId: ownerId, displayName: "Owner", collections: { own: [], wishlist: [], picked: [] } } }, {
      headers: { "X-RateLimit-Remaining": String(remaining), "X-RateLimit-Reset": String(resetAt / 1000) },
    });
  },
});
const quotaQueue = createScanQueue({ now: () => quotaClock, authorize: async () => true, readProfile: quotaRelay.readProfile });
const quotaId = randomUUID();
const quotaEnv = { BUCKET: quotaBucket };
await quotaQueue.fetch(new Request(origin + "/api/owner-scans", { method: "POST", body: JSON.stringify({ id: quotaId, ids: ids.slice(0, 130), force: true }) }), quotaEnv);
for (let i = 0; i < 10; i++) {
  const result = await (await quotaQueue.fetch(new Request(origin + "/api/owner-scans/tick", { method: "POST" }), quotaEnv)).json();
  if (result.retryAt > quotaClock) {
    pauses++;
    assert.equal(result.pauseReason, "quota-window");
    const beforeWait = quotaRequests;
    const waiting = await (await quotaQueue.fetch(new Request(origin + "/api/owner-scans/tick", { method: "POST" }), quotaEnv)).json();
    assert.equal(waiting.status, "cooldown");
    assert.equal(quotaRequests, beforeWait, "No upstream requests are made before the reset");
    quotaClock = result.retryAt;
  }
  if (!result.pending) break;
}
const quotaJob = await (await quotaBucket.get(`jobs/${quotaId}`)).json();
assert.equal(quotaJob.state, "complete");
assert.equal(quotaJob.fresh, 130);
assert.equal(quotaRequests, 130);
assert.equal(rejections, 0, "The scan stays below the upstream limit");
assert.equal(pauses, 2);

// If quota was consumed elsewhere between checks, only the first request is
// sent until we know whether the API will accept another concurrent batch.
let probeCalls = 0;
const probeBucket = new Bucket();
const probeQueue = createScanQueue({ now: () => quotaClock, authorize: async () => true, readProfile: async () => { probeCalls++; return { status: 429, body: { retryAt: quotaClock + 90_000 } }; } });
const probeId = randomUUID();
await probeQueue.fetch(new Request(origin + "/api/owner-scans", { method: "POST", body: JSON.stringify({ id: probeId, ids: ids.slice(0, 3), force: true }) }), { BUCKET: probeBucket });
const probeResult = await (await probeQueue.fetch(new Request(origin + "/api/owner-scans/tick", { method: "POST" }), { BUCKET: probeBucket })).json();
assert.equal(probeCalls, 1, "Only one request is rejected when starting with an exhausted quota");
assert.equal(probeResult.pauseReason, "rate-limit");
assert.equal(probeResult.pending, 1);
console.log("PASS: proactive quota pauses avoid repeated upstream penalties and resume safely.");

// The unavailable account is omitted by ID, including in saved jobs created
// before this exclusion. A valid account with the same display name remains.
const excludedOwner = "cLfKbWZnfGVAqIb18AoR7cjtr323";
const namesakeOwner = "o5JnzTy5Y0S5gEmRQ4XCFXqoCU83";
const excludeBucket = new Bucket();
const excludeReads = [];
const excludeQueue = createScanQueue({ now: () => now, authorize: async () => true, readProfile: async ownerId => {
  excludeReads.push(ownerId);
  return { status: 200, fetchedAt: now, body: { data: { userId: ownerId, displayName: "Fantasm", collections: { own: [] } } } };
} });
const excludeEnv = { BUCKET: excludeBucket };
const excludeApi = (path, init) => excludeQueue.fetch(new Request(origin + path, init), excludeEnv);
const onlyExcludedId = randomUUID();
assert.equal((await excludeApi("/api/owner-scans", { method: "POST", body: JSON.stringify({ id: onlyExcludedId, ids: [excludedOwner], force: false }) })).status, 202);
let excludedStatus = await (await excludeApi(`/api/owner-scans/${onlyExcludedId}`)).json();
assert.equal(excludedStatus.state, "complete");
assert.equal(excludedStatus.total, 0);
assert.equal(excludedStatus.processed, 0);
assert.equal((await excludeBucket.list({ prefix: "pending/", limit: 100 })).objects.length, 0);
const mixedId = randomUUID();
await excludeApi("/api/owner-scans", { method: "POST", body: JSON.stringify({ id: mixedId, ids: [excludedOwner, namesakeOwner], force: false }) });
await excludeApi("/api/owner-scans/tick", { method: "POST" });
excludedStatus = await (await excludeApi(`/api/owner-scans/${mixedId}`)).json();
assert.equal(excludedStatus.total, 1);
assert.equal(excludedStatus.processed, 1);
assert.deepEqual(excludeReads, [namesakeOwner]);
assert.equal(excludedStatus.snapshots[0].id, namesakeOwner);

const cachedLegacyId = randomUUID();
await excludeBucket.put(`jobs/${cachedLegacyId}`, JSON.stringify({ id: cachedLegacyId, ids: [excludedOwner, namesakeOwner], force: false, state: "complete", done: [excludedOwner, namesakeOwner], errors: {}, attempts: {}, fresh: 1, cached: 1, retryAt: 0, createdAt: now, updatedAt: now }));
await excludeBucket.put(`owners/${excludedOwner}`, JSON.stringify({ id: excludedOwner, name: "Fantasm", own: [], fetchedAt: now }));
excludedStatus = await (await excludeApi(`/api/owner-scans/${cachedLegacyId}`)).json();
assert.equal(excludedStatus.total, 1);
assert.equal(excludedStatus.processed, 1);
assert.equal(excludedStatus.cached, 0);
assert.equal(excludedStatus.fresh, 1);
assert.deepEqual(excludedStatus.snapshots.map(snapshot => snapshot.id), [namesakeOwner]);
assert.equal(excludedStatus.nextCursor, 2, "Legacy pagination keeps its original cursor positions");

const legacyId = randomUUID();
const legacyOwner = "legacy-valid-owner-000001";
const replacementOwner = "legacy-valid-owner-000002";
await excludeBucket.put(`jobs/${legacyId}`, JSON.stringify({ id: legacyId, ids: [legacyOwner, excludedOwner], force: false, state: "running", done: [], errors: { [excludedOwner]: "This public profile could not be loaded." }, attempts: { [excludedOwner]: 1 }, fresh: 0, cached: 0, retryAt: 0, createdAt: now, updatedAt: now }));
await excludeBucket.put(`pending/${legacyId}`, JSON.stringify({ createdAt: now }));
excludedStatus = await (await excludeApi(`/api/owner-scans/${legacyId}`)).json();
assert.equal(excludedStatus.total, 1);
assert.equal(excludedStatus.processed, 0);
assert.deepEqual(excludedStatus.errors, {});
const originalReadCount = excludeReads.length;
const resumeProfile = "profile-resuming-excluded-owner";
browser.localStorage.setItem(`lpu-cloud-scan-v1-${resumeProfile}`, JSON.stringify({ id: legacyId, ids: [legacyOwner, excludedOwner], force: false, count: 2, createdAt: Date.now() }));
const submittedIds = [];
const resumeApi = async (path, init = {}) => {
  if (path === "/api/owner-scans" && init.method === "POST") submittedIds.push(JSON.parse(init.body).ids);
  if (path.includes("?cursor=")) await excludeApi("/api/owner-scans/tick", { method: "POST" });
  return excludeApi(path, init);
};
let resumeProgress;
await client(resumeApi).loadCloudOwnerSnapshots(resumeProfile, [{ id: legacyOwner }, { id: excludedOwner }, { id: replacementOwner }], { signal: new AbortController().signal, onProgress: p => { resumeProgress = p; } });
assert.equal(resumeProgress.total, 2);
assert.equal(resumeProgress.processed, 2);
assert.equal(resumeProgress.fresh, 2);
assert.equal(resumeProgress.serverProgress.total, 2);
assert.equal(resumeProgress.serverProgress.processed, 2);
assert.deepEqual(Object.keys(resumeProgress.errors), []);
assert.deepEqual(excludeReads.slice(originalReadCount), [legacyOwner, replacementOwner]);
assert.equal(submittedIds.length, 2, "The resumed job automatically fills the excluded account's place");
assert.deepEqual(Array.from(submittedIds[1]), [replacementOwner]);
assert.equal(client(resumeApi).readCloudScan(resumeProfile), null);
const forceLegacyId = randomUUID();
const forceOwner = "forced-valid-owner-000001";
const forceReplacement = "forced-valid-owner-000002";
for (const ownerId of [forceOwner, forceReplacement]) snapshots.set(ownerId, { id: ownerId, name: "Old cached owner", own: [], fetchedAt: now - 1000 });
await excludeBucket.put(`jobs/${forceLegacyId}`, JSON.stringify({ id: forceLegacyId, ids: [forceOwner, excludedOwner], force: true, state: "running", done: [], errors: { [excludedOwner]: "This public profile could not be loaded." }, attempts: { [excludedOwner]: 1 }, fresh: 0, cached: 0, retryAt: 0, createdAt: now, updatedAt: now }));
await excludeBucket.put(`pending/${forceLegacyId}`, JSON.stringify({ createdAt: now }));
const forceProfile = "profile-resuming-forced-exclusion";
browser.localStorage.setItem(`lpu-cloud-scan-v1-${forceProfile}`, JSON.stringify({ id: forceLegacyId, ids: [forceOwner, excludedOwner], force: true, count: 2, createdAt: Date.now() }));
let forceProgress;
await client(resumeApi).loadCloudOwnerSnapshots(forceProfile, [{ id: forceOwner }, { id: forceReplacement }], { signal: new AbortController().signal, onProgress: p => { forceProgress = p; } });
assert.equal(forceProgress.total, 2);
assert.equal(forceProgress.processed, 2);
assert.equal(forceProgress.fresh, 2);
assert.equal(forceProgress.cached, 0, "A refreshed replacement is not also counted as cached");
console.log("PASS: unavailable owner excluded from new, cached, and resumed scan counts without excluding the working namesake.");
