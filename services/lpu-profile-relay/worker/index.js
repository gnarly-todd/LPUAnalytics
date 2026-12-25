const GITHUB_ORIGIN = "https://gnarly-todd.github.io";
const UPSTREAM = "https://api.lpubelts.com/api/v1/users/";
const WINDOW_MS = 20 * 60 * 1000;
const CACHE_MS = 30_000;
const SCAN_CONCURRENCY = 3;
const QUOTA_RESET_MARGIN_MS = 1_000;
const PUBLIC_COLLECTIONS = ["own", "wishlist", "picked", "recorded", "recordedLocks", "scorecard", "safelocksOwn", "safelocksCracked", "safelocksWishlist"];

function readUpstreamQuota(headers, currentTime) {
  const remainingValue = headers.get("x-ratelimit-remaining");
  const resetValue = headers.get("x-ratelimit-reset");
  if (!/^\d+$/.test(remainingValue || "") || !/^\d+$/.test(resetValue || "")) return undefined;
  const remaining = Number(remainingValue);
  const resetAt = Number(resetValue) * 1000;
  if (!Number.isSafeInteger(remaining) || !Number.isSafeInteger(resetAt) || resetAt <= currentTime || resetAt > currentTime + WINDOW_MS) return undefined;
  return { remaining, resetAt };
}

export function createRelay({ fetchUpstream = fetch, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), requestTimeout = 20_000, maxAttempts = 2 } = {}) {
  const cache = new Map();
  const pending = new Map();
  let cooldownUntil = 0;
  const retryAt = (headers) => {
    const value = headers.get("retry-after");
    const numeric = value ? Number(value) : NaN;
    const date = Number.isFinite(numeric) ? now() + Math.max(0, numeric) * 1000 : Date.parse(value || "");
    return Number.isFinite(date) && date > now() ? date : now() + WINDOW_MS;
  };
  async function readProfile(id) {
    const saved = cache.get(id);
    if (saved?.until > now()) return saved.result;
    if (cooldownUntil > now()) return { status: 429, body: { message: "LPU requests are temporarily limited. Saved results remain available.", retryAt: cooldownUntil } };
    if (pending.has(id)) return pending.get(id);
    const work = (async () => {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (cooldownUntil > now()) return { status: 429, body: { message: "LPU requests are temporarily limited.", retryAt: cooldownUntil } };
        let response;
        try {
          response = await fetchUpstream(UPSTREAM + encodeURIComponent(id), { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(requestTimeout), redirect: "manual" });
        } catch (error) {
          console.warn("Public LPU relay upstream request failed:", error instanceof Error ? error.message : "Network error");
          if (attempt + 1 < maxAttempts) { await sleep(1000); continue; }
          return { status: 502, body: { message: "The LPU profile service could not be reached. Your saved data remains available." } };
        }
        if (response.status === 429) {
          cooldownUntil = Math.max(cooldownUntil, retryAt(response.headers));
          return { status: 429, body: { message: "LPU requests are temporarily limited. Your saved data remains available.", retryAt: cooldownUntil } };
        }
        if ([500, 502, 503, 504].includes(response.status) && attempt + 1 < maxAttempts) { await response.body?.cancel(); await sleep(1000); continue; }
        if (!response.ok) return { status: response.status === 404 ? 404 : 502, body: { message: response.status === 404 ? "That public LPU profile could not be found." : "LPU could not return that profile. Your saved data remains available." } };
        let upstream;
        try { upstream = await response.json(); } catch { return { status: 502, body: { message: "LPU returned an unreadable profile response." } }; }
        const data = upstream?.data;
        if (data?.userId !== id || !["own", "wishlist", "picked"].every((key) => Array.isArray(data.collections?.[key]) && data.collections[key].every((value) => typeof value === "string")))
          return { status: 502, body: { message: "LPU returned incomplete profile data. Your saved data remains available." } };
        // Forward only the public contract, never future private fields.
        const collections = Object.fromEntries(PUBLIC_COLLECTIONS.filter((key) => Array.isArray(data.collections[key])).map((key) => [key, data.collections[key].filter((value) => typeof value === "string")]));
        const fetchedAt = now();
        const result = { status: 200, fetchedAt, body: { data: { userId: id, displayName: typeof data.displayName === "string" ? data.displayName : "", collections }, metadata: { fetchedDateTime: new Date(fetchedAt).toISOString() } } };
        if (cache.size >= 200) cache.delete(cache.keys().next().value);
        cache.set(id, { result, until: fetchedAt + CACHE_MS });
        // Only fresh upstream responses carry current quota information.
        const quota = readUpstreamQuota(response.headers, fetchedAt);
        return quota ? { ...result, quota } : result;
      }
    })().finally(() => pending.delete(id));
    pending.set(id, work);
    return work;
  }
  return {
    readProfile,
    async fetch(request) {
      const url = new URL(request.url);
      const origin = request.headers.get("origin");
      const allowed = !origin || origin === GITHUB_ORIGIN || origin === url.origin;
      const cors = allowed && origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Expose-Headers": "Retry-After, X-LPU-Fetched-At" } : {};
      const reply = (body, status = 200, extra = {}) => Response.json(body, { status, headers: { ...cors, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra } });
      if (url.pathname === "/" || url.pathname === "/health") return reply({ service: "LPU Analytics public profile relay", status: "ready", readOnly: true });
      if (url.pathname !== "/api/lpu-user") return reply({ message: "Not found." }, 404);
      if (!allowed) return reply({ message: "Origin not allowed." }, 403);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Accept", "Access-Control-Max-Age": "86400" } });
      if (request.method !== "GET") return reply({ message: "Only public profile reads are supported." }, 405, { Allow: "GET, OPTIONS" });
      const id = url.searchParams.get("userId") || "";
      if (!/^[A-Za-z0-9_-]{20,128}$/.test(id)) return reply({ message: "A valid public LPU user ID is required." }, 400);
      const result = await readProfile(id);
      return reply(result.body, result.status, {
        ...(result.fetchedAt ? { "X-LPU-Fetched-At": String(result.fetchedAt) } : {}),
        ...(result.body.retryAt ? { "Retry-After": String(Math.max(1, Math.ceil((result.body.retryAt - now()) / 1000))) } : {}),
      });
    },
  };
}



// Durable scans: only an authenticated background runner can advance the queue.
const SCAN_ORIGIN = "https://todd-lpu-profile-relay.nice-life.chatgpt.site";
const SCAN_TTL = 7 * 86400_000;
// The leaderboard still lists this account, but its public profile is gone.
// Match by ID: another, working account has the same display name.
const UNAVAILABLE_OWNER_ID = "cLfKbWZnfGVAqIb18AoR7cjtr323";
const isScannableOwner = id => id !== UNAVAILABLE_OWNER_ID;
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{20,128}$/.test(value);
const validJob = value => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const decode64 = value => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
let githubKeys;
export async function verifyScanRunner(request, fetchKeys = fetch, now = Date.now()) {
  try {
    const token = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const header = JSON.parse(new TextDecoder().decode(decode64(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(decode64(parts[1])));
    if (header.alg !== "RS256" || claims.iss !== "https://token.actions.githubusercontent.com" || claims.aud !== SCAN_ORIGIN ||
      claims.repository !== "gnarly-todd/LPUAnalytics" || claims.ref !== "refs/heads/main" ||
      claims.workflow_ref !== "gnarly-todd/LPUAnalytics/.github/workflows/owner-scans.yml@refs/heads/main" ||
      !["push", "schedule", "workflow_dispatch"].includes(claims.event_name) ||
      !Number.isFinite(claims.exp) || claims.exp * 1000 <= now || !Number.isFinite(claims.nbf) || claims.nbf * 1000 > now + 30_000) return false;
    if (!githubKeys || githubKeys.until < now || !githubKeys.keys.some(k => k.kid === header.kid)) {
      const response = await fetchKeys("https://token.actions.githubusercontent.com/.well-known/jwks", { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) return false;
      githubKeys = { ...(await response.json()), until: now + 3600_000 };
    }
    const jwk = githubKeys.keys.find(k => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode64(parts[2]), new TextEncoder().encode(parts.slice(0, 2).join(".")));
  } catch { return false; }
}

export async function verifySchedulerSecret(request, secret) {
  if (typeof secret !== "string" || secret.length < 32) return false;
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return false;
  const encode = new TextEncoder();
  const [supplied, expected] = await Promise.all(
    [header.slice(7), secret].map(
      async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", encode.encode(value))),
    ),
  );
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= supplied[i] ^ expected[i];
  return difference === 0;
}

async function authorizeScanRunner(request, env) {
  if (await verifySchedulerSecret(request, env?.SCAN_TICK_SECRET)) return true;
  // Keep the existing authenticated runner available while migrating jobs.
  return verifyScanRunner(request);
}

function eligibleScanJob(job) {
  if (!job.ids.includes(UNAVAILABLE_OWNER_ID) && !job.done.includes(UNAVAILABLE_OWNER_ID) && !job.errors[UNAVAILABLE_OWNER_ID]) return job;
  const ids = job.ids.filter(isScannableOwner);
  const done = job.done.filter(isScannableOwner);
  const errors = { ...job.errors };
  const attempts = { ...job.attempts };
  delete errors[UNAVAILABLE_OWNER_ID];
  delete attempts[UNAVAILABLE_OWNER_ID];
  const removedDone = job.done.length - done.length;
  // Older jobs do not record each owner's cache/fresh source. If this now
  // unavailable owner was saved, it most likely came from an earlier cache.
  const removedCached = Math.min(job.cached, removedDone);
  const cached = job.cached - removedCached;
  const fresh = Math.max(0, job.fresh - (removedDone - removedCached));
  const completed = new Set(done);
  const complete = ids.every(id => completed.has(id) || errors[id]);
  return { ...job, ids, done, errors, attempts, fresh, cached, ...(complete && job.state !== "cancelled" ? { state: "complete", retryAt: 0 } : {}) };
}

export function createScanQueue({ readProfile, now = Date.now, authorize = authorizeScanRunner, fetchScheduler = fetch } = {}) {
  const read = async (bucket, key) => { const object = await bucket.get(key); return object ? object.json() : null; };
  const put = (bucket, key, value, options = {}) => bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" }, ...options });
  const isFresh = snapshot => snapshot && Number.isFinite(snapshot.fetchedAt) && snapshot.fetchedAt <= now() && snapshot.fetchedAt > now() - SCAN_TTL;
  async function wakeScheduler(env) {
    if (!env.SCAN_SCHEDULER_URL) return; // Legacy runner remains usable until configured.
    if (typeof env.SCAN_WAKE_SECRET !== "string" || env.SCAN_WAKE_SECRET.length < 32)
      throw new Error("The background scheduler is not configured.");
    const url = new URL(env.SCAN_SCHEDULER_URL);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      throw new Error("The background scheduler address is invalid.");
    url.pathname = "/wake";
    const response = await fetchScheduler(url.toString(), {
      method: "POST",
      headers: { Authorization: `Bearer ${env.SCAN_WAKE_SECRET}` },
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
    });
    if (!response.ok) throw new Error("The background scheduler did not accept the scan.");
  }
  async function tick(bucket, { jobId, maxProfiles = 50 } = {}) {
    const lock = await bucket.get("state/scan-lease");
    if (lock && (await lock.json()).until > now()) return { status: "already-running", pending: 1 };
    const lease = await put(bucket, "state/scan-lease", { until: now() + 120_000 }, { onlyIf: lock ? { etagMatches: lock.etag } : { etagDoesNotMatch: "*" } });
    if (!lease) return { status: "already-running", pending: 1 };
    try {
      const housekeeping = await read(bucket, "state/scan-cleanup");
      if (!housekeeping || housekeeping.nextAt <= now()) {
        const cursors = housekeeping?.cursors || {};
        for (const prefix of ["owners/", "jobs/", "cancelled/"]) {
          const page = await bucket.list({ prefix, limit: 100, ...(cursors[prefix] ? { cursor: cursors[prefix] } : {}) });
          for (const object of page.objects) if (new Date(object.uploaded).getTime() < now() - SCAN_TTL) await bucket.delete(object.key);
          cursors[prefix] = page.truncated ? page.cursor : undefined;
        }
        await put(bucket, "state/scan-cleanup", { nextAt: now() + 3600_000, cursors });
      }
      const list = jobId
        ? { objects: await bucket.head(`pending/${jobId}`) ? [{ key: `pending/${jobId}`, uploaded: new Date(now()) }] : [] }
        : await bucket.list({ prefix: "pending/", limit: 1000 });
      if (!list.objects.length) return { status: "idle", processed: 0, pending: 0 };
      const cooldown = await read(bucket, "state/scan-cooldown");
      if (cooldown?.retryAt > now()) return { status: "cooldown", pending: list.objects.length, retryAt: cooldown.retryAt, ...(cooldown.reason ? { pauseReason: cooldown.reason } : {}) };
      const deadline = now() + 25_000;
      let processed = 0, fetched = 0, cacheHits = 0, probedUpstream = false;
      for (const entry of list.objects.sort((a, b) => new Date(a.uploaded).getTime() - new Date(b.uploaded).getTime())) {
        const id = entry.key.slice(8);
        const storedJob = await read(bucket, `jobs/${id}`);
        if (!storedJob || storedJob.createdAt < now() - SCAN_TTL || await bucket.head(`cancelled/${id}`)) {
          await bucket.delete(entry.key);
          if (storedJob && storedJob.createdAt < now() - SCAN_TTL) await bucket.delete(`jobs/${id}`);
          continue;
        }
        const job = eligibleScanJob(storedJob);
        const done = new Set(job.done);
        const pending = job.ids.filter(id => !done.has(id) && !job.errors[id]);
        job.state = "running";
        job.retryAt = 0;
        while (pending.length && processed < maxProfiles && now() < deadline) {
          if (await bucket.head(`cancelled/${id}`)) { job.state = "cancelled"; break; }
          let rateAt = 0, pauseReason = "";
          const batch = pending.splice(0, Math.min(SCAN_CONCURRENCY, maxProfiles - processed));
          const toFetch = (await Promise.all(batch.map(async ownerId => {
            const saved = job.force ? null : await read(bucket, `owners/${ownerId}`);
            if (isFresh(saved)) { done.add(ownerId); job.cached++; cacheHits++; return null; }
            return ownerId;
          }))).filter(Boolean);
          processed += batch.length - toFetch.length;
          const fetchOwner = async ownerId => {
            let result;
            try { result = await readProfile(ownerId); } catch { result = { status: 502 }; }
            if (result.status === 429) {
              rateAt = Math.max(rateAt, result.body?.retryAt || now() + WINDOW_MS);
              pauseReason = "rate-limit";
              return;
            }
            if (result.quota?.remaining <= SCAN_CONCURRENCY && result.quota.resetAt > now()) {
              rateAt = Math.max(rateAt, result.quota.resetAt + QUOTA_RESET_MARGIN_MS);
              if (!pauseReason) pauseReason = "quota-window";
            }
            const data = result.body?.data;
            if (result.status !== 200 || !data?.displayName?.trim() || /^(no display name|anonymous|unnamed|undefined|null)$/i.test(data.displayName.trim())) {
              const attempts = (job.attempts[ownerId] || 0) + 1;
              job.attempts[ownerId] = attempts;
              if (result.status === 404 || attempts >= 3) job.errors[ownerId] = "This public profile could not be loaded.";
              return;
            }
            const snapshot = { id: ownerId, name: data.displayName.trim(), own: data.collections.own, fetchedAt: result.fetchedAt || now() };
            await put(bucket, `owners/${ownerId}`, snapshot);
            done.add(ownerId);
            job.fresh++;
            fetched++;
          };
          // Start each queue check with one upstream request. If another client
          // has exhausted the shared quota, one rejection avoids multiplying
          // LPU's penalty before the remaining requests can be stopped.
          if (!probedUpstream && toFetch.length) {
            await fetchOwner(toFetch.shift());
            processed++;
            probedUpstream = true;
          }
          if (!rateAt && toFetch.length) {
            await Promise.all(toFetch.map(fetchOwner));
            processed += toFetch.length;
          }
          job.done = [...done];
          job.updatedAt = now();
          if (rateAt) {
            job.state = "cooldown";
            job.retryAt = rateAt;
            await put(bucket, "state/scan-cooldown", { retryAt: rateAt, reason: pauseReason });
          }
          if (await bucket.head(`cancelled/${id}`)) job.state = "cancelled";
          await put(bucket, `jobs/${id}`, job);
          if (rateAt || job.state === "cancelled") break;
        }
        if (job.state !== "cancelled" && job.done.length + Object.keys(job.errors).length === job.ids.length) job.state = "complete";
        job.updatedAt = now();
        await put(bucket, `jobs/${id}`, job);
        if (["complete", "cancelled"].includes(job.state)) await bucket.delete(entry.key);
        else await put(bucket, entry.key, { createdAt: job.createdAt });
        if (job.retryAt > now() || processed >= maxProfiles || now() >= deadline) break;
      }
      const remaining = await bucket.list({ prefix: "pending/", limit: 1000 });
      const remainingCooldown = await read(bucket, "state/scan-cooldown");
      const waiting = remainingCooldown?.retryAt > now();
      return { status: "checked", processed, fetched, cacheHits, pending: remaining.objects.length, retryAt: waiting ? remainingCooldown.retryAt : 0, ...(waiting && remainingCooldown.reason ? { pauseReason: remainingCooldown.reason } : {}) };
    } finally {
      await put(bucket, "state/scan-lease", { until: 0 }, { onlyIf: { etagMatches: lease.etag } });
    }
  }
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const origin = request.headers.get("origin");
      const allowed = !origin || [GITHUB_ORIGIN, "https://todd-lock-analytics.nice-life.chatgpt.site", "http://terminal.local:4173", SCAN_ORIGIN].includes(origin);
      const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(allowed && origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}) };
      const reply = (body, status = 200) => Response.json(body, { status, headers });
      if (!allowed) return reply({ message: "Origin not allowed." }, 403);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "86400" } });
      if (!env?.BUCKET) return reply({ message: "Background scan storage is not available." }, 503);
      const bucket = env.BUCKET;
      if (url.pathname === "/api/owner-scans/health" && request.method === "GET") {
        const runner = await read(bucket, "state/scan-runner");
        const lastBatch = await read(bucket, "state/scan-last-result");
        const cooldown = await read(bucket, "state/scan-cooldown");
        const pending = await bucket.list({ prefix: "pending/", limit: 1000 });
        return reply({ serverTime: now(), runnerLastSeenAt: runner?.checkedAt || 0, pending: pending.objects.length, retryAt: cooldown?.retryAt || 0, lastBatch });
      }
      if (url.pathname === "/api/owner-scans/tick") {
        if (request.method !== "POST" || !await authorize(request, env)) return reply({ message: "Runner authorization required." }, 403);
        await put(bucket, "state/scan-runner", { checkedAt: now() });
        const result = await tick(bucket);
        const previous = await read(bucket, "state/scan-last-result");
        await put(bucket, "state/scan-last-result", { ...result, finishedAt: now(), totalFetched: (previous?.totalFetched || 0) + (result.fetched || 0) });
        return reply(result);
      }
      if (url.pathname === "/api/owner-scans" && request.method === "POST") {
        if (Number(request.headers.get("content-length")) > 2_000_000) return reply({ message: "Scan request is too large." }, 413);
        const text = await request.text();
        if (text.length > 2_000_000) return reply({ message: "Scan request is too large." }, 413);
        let body; try { body = JSON.parse(text); } catch { return reply({ message: "Invalid scan request." }, 400); }
        if (!validJob(body?.id) || !Array.isArray(body.ids) || !body.ids.length || !body.ids.every(validId) || typeof body.force !== "boolean") return reply({ message: "Valid public profile IDs are required." }, 400);
        const storedJob = await read(bucket, `jobs/${body.id}`);
        if (storedJob) {
          const existing = eligibleScanJob(storedJob);
          if (await bucket.head(`cancelled/${body.id}`)) return reply({ id: body.id, state: "cancelled" }, 200);
          if (!["complete", "cancelled"].includes(existing.state)) {
            // Recover a submission interrupted between writing the job and queue entry.
            if (!await bucket.head(`pending/${body.id}`)) await put(bucket, `pending/${body.id}`, { createdAt: existing.createdAt });
            try { await wakeScheduler(env); }
            catch { return reply({ message: "The scan is saved, but the background scheduler could not start. Retrying is safe." }, 503); }
          }
          return reply({ id: body.id, state: existing.state }, 200);
        }
        const eligibleIds = [...new Set(body.ids)].filter(isScannableOwner);
        const job = { id: body.id, ids: eligibleIds, force: body.force, state: eligibleIds.length ? "queued" : "complete", done: [], errors: {}, attempts: {}, fresh: 0, cached: 0, retryAt: 0, createdAt: now(), updatedAt: now() };
        await put(bucket, `jobs/${body.id}`, job);
        if (!eligibleIds.length) return reply({ id: body.id, state: "complete" }, 202);
        // The runner reads pending entries independently of browser sessions.
        await put(bucket, `pending/${body.id}`, { createdAt: job.createdAt });
        try { await wakeScheduler(env); }
        catch { return reply({ message: "The scan is saved, but the background scheduler could not start. Retrying is safe." }, 503); }
        // The first bounded batch starts on submission, independent of cron.
        ctx?.waitUntil(tick(bucket, { jobId: body.id, maxProfiles: 3 }).catch(error => console.error("Initial scan batch failed", error.message)));
        return reply({ id: body.id, state: "queued" }, 202);
      }
      const match = url.pathname.match(/^\/api\/owner-scans\/([a-f0-9-]{36})$/);
      if (!match) return reply({ message: "Not found." }, 404);
      const id = match[1];
      const storedJob = await read(bucket, `jobs/${id}`);
      if (!storedJob || storedJob.createdAt < now() - SCAN_TTL) return reply({ message: "This background scan has expired." }, 404);
      const job = eligibleScanJob(storedJob);
      if (url.searchParams.get("action") === "advance" && request.method === "POST") {
        if (!ctx?.waitUntil) return reply({ message: "Background execution is unavailable." }, 503);
        ctx.waitUntil(tick(bucket, { jobId: id, maxProfiles: 3 }).catch(error => console.error("Scan batch failed", error.message)));
        return reply({ id, state: "accepted" }, 202);
      }
      if (request.method === "DELETE") {
        await put(bucket, `cancelled/${id}`, { cancelledAt: now() });
        await bucket.delete(`pending/${id}`);
        return reply({ id, state: "cancelled" });
      }
      if (request.method !== "GET") return reply({ message: "Method not allowed." }, 405);
      const cursor = Math.max(0, Number(url.searchParams.get("cursor")) || 0);
      if (!Number.isSafeInteger(cursor)) return reply({ message: "Invalid cursor." }, 400);
      // Keep cursors based on the original page positions for clients already
      // paging through a job created before the exclusion was introduced.
      const rawPage = storedJob.done.slice(cursor, cursor + 25);
      const page = rawPage.filter(isScannableOwner);
      const snapshots = (await Promise.all(page.map(ownerId => read(bucket, `owners/${ownerId}`)))).filter(Boolean);
      const cancelled = await bucket.head(`cancelled/${id}`);
      const cooldown = await read(bucket, "state/scan-cooldown");
      const runner = await read(bucket, "state/scan-runner");
      return reply({ runnerLastSeenAt: runner?.checkedAt || 0, id, state: cancelled ? "cancelled" : (cooldown?.retryAt > now() && !["complete", "cancelled"].includes(job.state) ? "cooldown" : job.state), total: job.ids.length, processed: job.done.length + Object.keys(job.errors).length, fresh: job.fresh, cached: job.cached, errors: job.errors, retryAt: cancelled || ["complete", "cancelled"].includes(job.state) ? 0 : Math.max(job.retryAt || 0, cooldown?.retryAt || 0), updatedAt: job.updatedAt, snapshots, nextCursor: cursor + rawPage.length, hasMore: cursor + rawPage.length < storedJob.done.length });
    },
  };
}

const publicRelay = createRelay();
// Short, single-attempt reads keep browser-triggered batches below waitUntil's limit.
const scanRelay = createRelay({ requestTimeout: 10_000, maxAttempts: 1 });
const scanQueue = createScanQueue({ readProfile: scanRelay.readProfile });
export default {
  fetch(request, env, ctx) {
    return new URL(request.url).pathname.startsWith("/api/owner-scans")
      ? scanQueue.fetch(request, env, ctx)
      : publicRelay.fetch(request);
  },
};
