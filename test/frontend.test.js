const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const nunjucks = require("nunjucks");
const source = fs.readFileSync(require.resolve("../MMM-SolarEdge.js"), "utf8");
function moduleWith(config) {
  let module;
  const notifications = [];
  const timers = [];
  const intervals = [];
  const context = { Module: { register: (_name, definition) => { module = definition; } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    setInterval: (callback, delay) => { intervals.push({ callback, delay }); return intervals.length; } };
  vm.runInNewContext(source, context);
  module.config = { ...module.defaults, siteId: "42", clientId: "test-id", clientSecret: "test-secret", ...config };
  module.sendSocketNotification = (name) => notifications.push(name);
  return { module, notifications, timers, intervals };
}
test("default API mode renders energy without live power polling", () => {
  const { module, notifications } = moduleWith({});
  module.start();
  assert.equal(module.config.updateIntervalBasicData, 15 * 60 * 1000);
  assert.equal(module.config.dataSource, "api");
  assert.equal(module.getTemplate(), "templates/energy.njk");
  assert.ok(!notifications.some(n => n.includes("CURRENTPOWER")));
  assert.ok(!("powerAndStatus" in module.getTemplateData()));
  module.dataNotificationOverview = { overview: { lastDayData: { energy: 1000 }, lastMonthData: { energy: 2000 }, lastYearData: { energy: 3000 } } };
  assert.equal(module.getTemplateData().lifeTimeData.today, "1,00");
});
// MagicMirror resolves templates against the module's root directory, not
// the directory of the current template. Exercise the actual Nunjucks render.
function renderModule(module) {
  const env = new nunjucks.Environment(
    new nunjucks.FileSystemLoader(path.dirname(require.resolve("../package.json"))),
    { trimBlocks: true, lstripBlocks: true }
  );
  const translations = require("../translations/en.json");
  env.addFilter("translate", (key) => translations[key]);
  return env.render(module.getTemplate(), module.getTemplateData());
}

test("API energy template resolves its parent and renders energy totals", () => {
  const { module } = moduleWith({ decimal: "period" });
  module.start();
  module.updateDom = () => {};
  module.socketNotificationReceived(
    "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_OVERVIEW_DATA_RECEIVED",
    require("../mock/overview.json")
  );
  module.socketNotificationReceived(
    "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DAY_ENERGY_DATA_RECEIVED",
    require("../mock/dayEnergy.json")
  );
  const html = renderModule(module);
  assert.match(html, /solaredge-container/);
  assert.match(html, /5\.37 kWh/);
  assert.match(html, /16\.65 kWh/);
  assert.doesNotMatch(html, /solaredge-parent-pv/);
});

test("Modbus PV templates still resolve their parent and render power flow", () => {
  for (const [fixture, cssClass] of [
    ["currentPowerFlowPv.json", "solaredge-parent-pv-only"],
    ["currentPowerFlowPvBattery.json", "solaredge-parent-pv-battery"]
  ]) {
    const { module } = moduleWith({ dataSource: "modbus", modbus: { host: "localhost" } });
    module.start();
    module.updateDom = () => {};
    module.socketNotificationReceived(
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_CURRENTPOWER_DATA_RECEIVED",
      require(path.join("../mock", fixture))
    );
    const html = renderModule(module);
    assert.ok(html.includes(cssClass));
    assert.match(html, /solaredge-container/);
  }
});

test("basic polling timer starts with the first request, not before startup jitter", () => {
  const { module, notifications, timers, intervals } = moduleWith({});
  module.start();
  assert.equal(intervals.length, 0);
  const firstBasic = timers.find(t => t.delay === module.startupJitter * 2);
  assert.ok(firstBasic);
  firstBasic.callback();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].delay, 15 * 60 * 1000);
  assert.ok(notifications.some(n => n.includes("OVERVIEW_DATA_REQUESTED")));
});
test("polling intervals and missing OAuth settings are validated after Modbus fallback", () => {
  const noAuth = moduleWith({ dataSource: "modbus", modbus: { host: "localhost" }, clientId: undefined, clientSecret: undefined,
    updateInterval: 0, updateIntervalBasicData: 1 });
  noAuth.module.start();
  assert.equal(noAuth.module.config.updateInterval, 5000);
  assert.equal(noAuth.module.config.updateIntervalBasicData, 15 * 60 * 1000);
  assert.equal(noAuth.module.config.showOverview, false);
  assert.equal(noAuth.module.config.showDayEnergy, false);
  assert.equal(noAuth.module.canFetchBasicData(), false);
  assert.equal(noAuth.notifications.length, 1);
  const fallback = moduleWith({ dataSource: "modbus", clientId: undefined, clientSecret: undefined });
  fallback.module.start();
  assert.equal(fallback.module.config.dataSource, "api");
  assert.equal(fallback.module.configComplete(), false);
  assert.equal(fallback.notifications.length, 0);
});
test("missing Modbus host falls back to API; configured Modbus still polls", () => {
  const fallback = moduleWith({ dataSource: "modbus" });
  fallback.module.start();
  assert.equal(fallback.module.config.dataSource, "api");
  assert.equal(fallback.notifications.length, 0);
  const live = moduleWith({ dataSource: "modbus", modbus: { host: "localhost" } });
  live.module.start();
  assert.equal(live.notifications.length, 1);
  assert.match(live.notifications[0], /CURRENTPOWER/);
});
test("follower mode needs no OAuth credentials and polls upstream every 15 minutes", () => {
  const { module, notifications, timers, intervals } = moduleWith({ siteId: undefined, clientId: undefined,
    clientSecret: undefined, upstreamUrl: "http://192.168.1.10:8080" });
  module.start();
  assert.equal(module.configComplete(), true);
  assert.equal(module.canFetchBasicData(), true);
  assert.equal(module.config.updateIntervalBasicData, 15 * 60 * 1000);
  assert.equal(module.getTemplate(), "templates/energy.njk");
  timers.find(t => t.delay === module.startupJitter * 2).callback();
  assert.equal(intervals[0].delay, 15 * 60 * 1000);
  timers.find(t => t.delay === module.startupJitter).callback();
  assert.ok(notifications.some(n => n.includes("DETAILS_DATA_REQUESTED")));
  const tooFast = moduleWith({ upstreamUrl: "http://192.168.1.10:8080", updateIntervalBasicData: 1000 });
  tooFast.module.start();
  assert.equal(tooFast.module.config.updateIntervalBasicData, 15 * 60 * 1000);
  const custom = moduleWith({ upstreamUrl: "http://192.168.1.10:8080", updateIntervalBasicData: 10 * 60 * 1000 });
  custom.module.start();
  assert.equal(custom.module.config.updateIntervalBasicData, 10 * 60 * 1000);
});
test("follower with Modbus keeps cloud views without local OAuth credentials", () => {
  const { module } = moduleWith({ clientId: undefined, clientSecret: undefined, dataSource: "modbus",
    modbus: { host: "localhost" }, upstreamUrl: "http://192.168.1.10:8080" });
  module.start();
  assert.equal(module.config.showOverview, true);
  assert.equal(module.config.showDayEnergy, true);
  assert.equal(module.config.updateIntervalBasicData, 15 * 60 * 1000);
});
