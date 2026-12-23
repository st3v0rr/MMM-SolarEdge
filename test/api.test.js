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
const siteAccess = require("../lib/site-access");
const config = { siteId: "42", apiKey: "secret", portalUrl: "https://monitoringapi.solaredge.com/v2" };

test("V2 routes use header auth and normalize overview and day breakdown", async () => {
  const urls = [];
  const original = siteAccess.accessToken;
  siteAccess.accessToken = async () => "access";
  global.fetch = async (url, options) => {
    urls.push(url);
    assert.equal(options.headers.Authorization, "Bearer access");
    assert.ok(!url.includes("secret"));
    const body = url.endsWith("/overview")
      ? { production: { total: 3, unit: "KWH", toGrid: 1, toSelfConsumption: 2 }, consumption: { total: 4, unit: "kWh", fromGrid: null } }
      : url.endsWith("/sites/42") ? { peakPower: 12, location: { city: "Test" } }
      : { unit: "Wh", values: [{ value: 1000 }, { value: 2000 }] };
    return { ok: true, json: async () => body };
  };
  assert.equal((await helper.readApi("details", config)).details.peakPower, 12);
  const day = await helper.readApi("dayEnergy", config);
  assert.deepEqual(day.energyDetails.meters.map(m => m.values[0].value), [3000, 4000, 1000, null, 2000]);
  const energy = await helper.readApi("overview", config);
  assert.equal(energy.overview.lastMonthData.energy, 3000);
  assert.equal(energy.overview.lastYearData.energy, 3000);
  assert.equal(urls.filter(u => u.includes("/energy?")).length, 3);
  assert.ok(urls.every(u => !u.includes("api_key")));
  siteAccess.accessToken = original;
});

test("browser config cannot redirect authenticated API calls or Modbus reads", async () => {
  const seen = [];
  const instance = Object.assign({}, helper, {
    inFlight: {}, skipped: {},
    getServerModuleConfig: () => ({ siteId: "42", dataSource: "modbus", modbus: { host: "192.168.1.100", inverterUnitIds: [1] } }),
    provide: async (_endpoint, cfg) => { seen.push(cfg); return {}; },
    sendSocketNotification: () => {}
  });
  await instance.socketNotificationReceived("MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DETAILS_DATA_REQUESTED", {
    config: { siteId: "99", portalUrl: "https://attacker.example", modbus: { host: "attacker.example" } }
  });
  assert.equal(seen[0].siteId, "42");
  assert.equal(seen[0].modbus.host, "192.168.1.100");
  assert.equal(new URL(helper.buildUrl("details", seen[0])).origin, "https://monitoringapi.solaredge.com");
});

test("trusted server proxy is used but browser cannot override it", async () => {
  const seen = [];
  const instance = Object.assign({}, helper, {
    inFlight: {}, skipped: {}, apiCache: {},
    getServerModuleConfig: () => ({ siteId: "42", dataSource: "api", portalUrl: "http://192.168.1.100:9080/", modbus: {} }),
    provide: async (_endpoint, cfg) => { seen.push(cfg); return {}; },
    sendSocketNotification: () => {}
  });
  await instance.socketNotificationReceived("MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DETAILS_DATA_REQUESTED", {
    config: { siteId: "99", portalUrl: "https://attacker.example" }
  });
  assert.equal(helper.buildUrl("details", seen[0]), "http://192.168.1.100:9080/v2/sites/42");
  assert.equal(helper.buildUrl("overview", { ...seen[0], portalUrl: "http://192.168.1.100:9080/v2" }),
    "http://192.168.1.100:9080/v2/sites/42/overview");
  assert.throws(() => helper.buildUrl("details", { ...seen[0], portalUrl: "http://public.example" }), /Invalid/);
});

test("API-only server config without a Modbus block still serves requests", async () => {
  const seen = [];
  const instance = Object.assign({}, helper, {
    inFlight: {}, skipped: {}, apiCache: {},
    getServerModuleConfig: () => ({ siteId: "42", dataSource: "api" }),
    provide: async (_endpoint, cfg) => { seen.push(cfg); return { ok: true }; },
    sendSocketNotification: () => {}
  });
  await instance.socketNotificationReceived("MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DETAILS_DATA_REQUESTED", {
    config: { siteId: "99", modbus: { host: "attacker.example" } }
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].siteId, "42");
  assert.equal(seen[0].modbus.host, undefined);
});

test("V2 Basic does not request live power", async () => {
  await assert.rejects(helper.readApi("currentPower", config), /Modbus/);
});


test("cache TTL starts when the request starts, not after a slow response", async () => {
  const ttl = 1000 * 60 * 180;
  let calls = 0;
  const instance = Object.assign({}, helper, {
    apiCache: {},
    provide: async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 30));
      return { calls };
    }
  });
  const cfg = { siteId: "42" };
  const requestStarted = Date.now();
  await instance.provideCached("overview", cfg);
  const responseFinished = Date.now();
  assert.ok(instance.apiCache["overview@42"].at >= requestStarted);
  assert.ok(instance.apiCache["overview@42"].at <= responseFinished - 15);
  // Simulate the two-hour poll without waiting or calling the actual API.
  instance.apiCache["overview@42"].at -= ttl;
  assert.equal((await instance.provideCached("overview", cfg)).calls, 2);
});
test("backend cache shares Basic reads across clients", async () => {
  let calls = 0;
  const instance = Object.assign({}, helper, {
    apiCache: {}, provide: async () => ({ serial: ++calls })
  });
  const cfg = { siteId: "42" };
  assert.equal((await instance.provideCached("overview", cfg)).serial, 1);
  assert.equal((await instance.provideCached("overview", cfg)).serial, 1);
  assert.equal((await instance.provideCached("dayEnergy", cfg)).serial, 2);
  assert.equal((await instance.provideCached("details", cfg)).serial, 3);
  assert.equal((await instance.provideCached("details", cfg)).serial, 3);
  instance.apiCache["overview@42"].at -= 1000 * 60 * 180;
  assert.equal((await instance.provideCached("overview", cfg)).serial, 4);
  instance.apiCache["dayEnergy@42"].at -= 1000 * 60 * 44;
  assert.equal((await instance.provideCached("dayEnergy", cfg)).serial, 2);
  instance.apiCache["dayEnergy@42"].at -= 1000 * 60;
  assert.equal((await instance.provideCached("dayEnergy", cfg)).serial, 5);
});

test("default cache durations stay within the free tier with room for restarts", () => {
  const minutes = helper.cacheMinutes({});
  assert.deepEqual(minutes, { dayEnergy: 45, overview: 180 });
  assert.equal(Math.round(helper.monthlyCalls(minutes)), 1736);
});

test("cache durations that would overspend fall back to the defaults", () => {
  const instance = Object.assign({}, helper, { cacheWarned: false });
  const warn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    assert.deepEqual(instance.cacheMinutes({ cacheMinutesDayEnergy: 30, cacheMinutesOverview: 120 }),
      { dayEnergy: 45, overview: 180 });
    assert.deepEqual(instance.cacheMinutes({ cacheMinutesDayEnergy: "abc" }), { dayEnergy: 45, overview: 180 });
    assert.deepEqual(instance.cacheMinutes({ cacheMinutesDayEnergy: 0 }), { dayEnergy: 45, overview: 180 });
    assert.deepEqual(instance.cacheMinutes({ cacheMinutesDayEnergy: 60, cacheMinutesOverview: 240 }),
      { dayEnergy: 60, overview: 240 });
    const higher = instance.cacheMinutes({ monthlyCallLimit: 4000, cacheMinutesDayEnergy: 20, cacheMinutesOverview: 120 });
    assert.deepEqual(higher, { dayEnergy: 20, overview: 120 });
    const lower = instance.cacheMinutes({ monthlyCallLimit: 1000 });
    assert.ok(instance.monthlyCalls(lower) <= 900 + 1e-9);
    assert.ok(lower.dayEnergy > 45 && lower.overview > 180);
  } finally { console.warn = warn; }
  assert.equal(warnings.length, 1);
});

test("browser payload cannot shorten the cache", async () => {
  const seen = [];
  const instance = Object.assign({}, helper, {
    inFlight: {}, skipped: {}, apiCache: {}, apiPending: {},
    getServerModuleConfig: () => ({ siteId: "42", dataSource: "api" }),
    provide: async (_endpoint, cfg) => { seen.push(cfg); return {}; },
    sendSocketNotification: () => {}
  });
  await instance.socketNotificationReceived("MMM-SolarEdge-NOTIFICATION_SOLAREDGE_OVERVIEW_DATA_REQUESTED", {
    config: { cacheMinutesDayEnergy: 1, cacheMinutesOverview: 1, monthlyCallLimit: 1e9 }
  });
  assert.equal(seen[0].cacheMinutesDayEnergy, undefined);
  assert.equal(seen[0].cacheMinutesOverview, undefined);
  assert.equal(seen[0].monthlyCallLimit, undefined);
});

test("overview takes today's production from a fresher dayEnergy read", async () => {
  const dayEnergy = (value) => ({ energyDetails: { meters: [{ type: "Production", values: [{ value }] }] } });
  const overview = { overview: { lastDayData: { energy: 1000 }, lastMonthData: { energy: 50000 }, lastYearData: { energy: 900000 } } };
  let today = 1500;
  const instance = Object.assign({}, helper, {
    apiCache: {}, apiPending: {},
    provide: async (endpoint) => (endpoint === "overview" ? overview : dayEnergy(today))
  });
  const cfg = { siteId: "42" };
  assert.equal((await instance.provideCached("overview", cfg)).overview.lastDayData.energy, 1000);
  instance.apiCache["overview@42"].at -= 1000; // the dayEnergy read below is newer
  await instance.provideCached("dayEnergy", cfg);
  const fresh = await instance.provideCached("overview", cfg);
  assert.equal(fresh.overview.lastDayData.energy, 1500);
  assert.equal(fresh.overview.lastMonthData.energy, 50000);
  assert.equal(overview.overview.lastDayData.energy, 1000, "cached overview must not be mutated");
  today = null;
  instance.apiCache["dayEnergy@42"].at -= 1000 * 60 * 45;
  await instance.provideCached("dayEnergy", cfg);
  assert.equal((await instance.provideCached("overview", cfg)).overview.lastDayData.energy, 1000);
});
