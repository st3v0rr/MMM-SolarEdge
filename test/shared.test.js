const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const original = Module._load;
Module._load = function (name, ...args) {
  if (name === "node_helper") return { create: (obj) => obj };
  return original.call(this, name, ...args);
};
const helper = require("../node_helper");
Module._load = original;

const leaderConfig = { siteId: "42", clientId: "id", clientSecret: "secret", shareData: true };

function leader(server = leaderConfig, provide) {
  let calls = 0;
  const instance = Object.assign({}, helper, {
    apiCache: {}, apiPending: {},
    getServerModuleConfig: () => server,
    provide: provide || (async (endpoint) => ({ endpoint, serial: ++calls }))
  });
  return { instance, calls: () => calls };
}

function call(instance, endpoint, headers = {}) {
  const res = { statusCode: 200, headers: {}, body: undefined };
  res.set = (name, value) => { res.headers[name] = value; return res; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const req = { params: { endpoint }, get: (name) => lower[name.toLowerCase()] };
  return instance.serveShared(req, res).then(() => res);
}

test("sharing mirror serves cached results, so followers cost no extra credits", async () => {
  const { instance, calls } = leader();
  const first = await call(instance, "overview");
  const second = await call(instance, "overview");
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["Cache-Control"], "no-store");
  assert.deepEqual(second.body, { endpoint: "overview", serial: 1 });
  assert.equal(calls(), 1);
});

test("concurrent requests at cache expiry share one SolarEdge request", async () => {
  let release;
  let requests = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const { instance } = leader(leaderConfig, async () => { requests++; await gate; return { serial: requests }; });
  const all = Promise.all([call(instance, "dayEnergy"), call(instance, "dayEnergy"),
    instance.provideCached("dayEnergy", { siteId: "42" })]);
  release();
  const [a, b, local] = await all;
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(local, a.body);
  assert.equal(requests, 1);
  assert.deepEqual(instance.apiPending, {});
});

test("a failed SolarEdge request is not cached and does not block the next one", async () => {
  let fail = true;
  const { instance } = leader(leaderConfig, async () => {
    if (fail) throw new Error("boom");
    return { ok: true };
  });
  const errorLog = console.error;
  console.error = () => {};
  try {
    assert.equal((await call(instance, "overview")).statusCode, 502);
  } finally { console.error = errorLog; }
  fail = false;
  const res = await call(instance, "overview");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true });
});

test("sharing is off unless the server config enables it", async () => {
  for (const server of [
    { siteId: "42", clientId: "id", clientSecret: "secret" },
    { ...leaderConfig, shareData: "yes" },
    { ...leaderConfig, upstreamUrl: "http://192.168.1.11:8080" }
  ]) {
    const { instance, calls } = leader(server);
    assert.equal((await call(instance, "overview")).statusCode, 404);
    assert.equal(calls(), 0);
  }
});

test("only Basic API endpoints are shared, never live power", async () => {
  const { instance, calls } = leader();
  for (const endpoint of ["currentPower", "energy", "__proto__", "constructor"]) {
    assert.equal((await call(instance, endpoint)).statusCode, 404);
  }
  assert.equal(calls(), 0);
});

test("share token is enforced when configured", async () => {
  const { instance, calls } = leader({ ...leaderConfig, shareToken: "s3cret" });
  assert.equal((await call(instance, "overview")).statusCode, 401);
  assert.equal((await call(instance, "overview", { "X-MMM-SolarEdge-Token": "wrong" })).statusCode, 401);
  assert.equal(calls(), 0);
  assert.equal((await call(instance, "overview", { "x-mmm-solaredge-token": "s3cret" })).statusCode, 200);
});

test("sharing mirror without OAuth credentials says so instead of calling SolarEdge", async () => {
  const { instance, calls } = leader({ siteId: "42", shareData: true });
  assert.equal((await call(instance, "overview")).statusCode, 503);
  assert.equal(calls(), 0);
});

test("follower reads from the sharing mirror with the token and without caching", async () => {
  const seen = [];
  const savedFetch = global.fetch;
  global.fetch = async (url, options) => {
    seen.push({ url, headers: options.headers });
    return { ok: true, json: async () => ({ serial: seen.length }) };
  };
  try {
    const instance = Object.assign({}, helper, { apiCache: {}, apiPending: {} });
    const cfg = { upstreamUrl: "http://192.168.1.10:8080", shareToken: "s3cret" };
    assert.deepEqual(await instance.provideCached("overview", cfg), { serial: 1 });
    assert.deepEqual(await instance.provideCached("overview", cfg), { serial: 2 });
    assert.equal(seen[0].url, "http://192.168.1.10:8080/MMM-SolarEdge/shared/overview");
    assert.equal(seen[0].headers["X-MMM-SolarEdge-Token"], "s3cret");
    assert.ok(!("Authorization" in seen[0].headers));
    assert.deepEqual(instance.apiCache, {});
  } finally { global.fetch = savedFetch; }
});

test("follower reports upstream errors", async () => {
  const savedFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 401 });
  try {
    await assert.rejects(helper.readUpstream("details", { upstreamUrl: "http://mirror1:8080" }), /HTTP 401/);
  } finally { global.fetch = savedFetch; }
});

test("upstream URL accepts base or full path and rejects unsafe forms", () => {
  const url = (upstreamUrl, endpoint = "details") => helper.buildUpstreamUrl(endpoint, { upstreamUrl });
  assert.equal(url("http://mirror1:8080"), "http://mirror1:8080/MMM-SolarEdge/shared/details");
  assert.equal(url("http://mirror1:8080/"), "http://mirror1:8080/MMM-SolarEdge/shared/details");
  assert.equal(url("http://mirror1:8080/MMM-SolarEdge/shared/"), "http://mirror1:8080/MMM-SolarEdge/shared/details");
  assert.equal(url("https://mm.example/mirror"), "https://mm.example/mirror/MMM-SolarEdge/shared/details");
  for (const bad of ["ftp://mirror1", "http://user:pw@mirror1", "http://mirror1/?x=1", "http://mirror1/#x"]) {
    assert.throws(() => url(bad), /Invalid upstreamUrl/);
  }
  assert.throws(() => url("http://mirror1", "currentPower"), /not shared/);
});

test("browser payload cannot point a mirror at an upstream or switch sharing on", async () => {
  const seen = [];
  const instance = Object.assign({}, helper, {
    inFlight: {}, skipped: {}, apiCache: {}, apiPending: {},
    getServerModuleConfig: () => ({ siteId: "42", dataSource: "api" }),
    provide: async (_endpoint, cfg) => { seen.push(cfg); return {}; },
    sendSocketNotification: () => {}
  });
  await instance.socketNotificationReceived("MMM-SolarEdge-NOTIFICATION_SOLAREDGE_OVERVIEW_DATA_REQUESTED", {
    config: { upstreamUrl: "http://attacker.example", shareData: true, shareToken: "x" }
  });
  assert.equal(seen[0].upstreamUrl, undefined);
  assert.equal(seen[0].shareData, false);
  assert.equal(seen[0].shareToken, undefined);
});

test("follower without siteId is served over the socket from upstream", async () => {
  const notifications = [];
  const savedFetch = global.fetch;
  global.fetch = async (url) => ({ ok: true, json: async () => ({ from: url }) });
  try {
    const instance = Object.assign({}, helper, {
      inFlight: {}, skipped: {}, apiCache: {}, apiPending: {},
      getServerModuleConfig: () => ({ upstreamUrl: "http://mirror1:8080" }),
      sendSocketNotification: (name, data) => notifications.push({ name, data })
    });
    await instance.socketNotificationReceived("MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DETAILS_DATA_REQUESTED", { config: {} });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].data.from, "http://mirror1:8080/MMM-SolarEdge/shared/details");
  } finally { global.fetch = savedFetch; }
});
