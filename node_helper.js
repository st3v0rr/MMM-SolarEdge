/* global __dirname, fetch, AbortSignal */
/* MagicMirror²
 * Node Helper: MMM-SolarEdge
 *
 * Serves three data sources behind one set of notifications:
 *   - the SolarEdge V2 Basic Monitoring API for energy data
 *   - Modbus/TCP straight from the inverters, which has no rate limit
 *   - mock files for development
 *
 * By Stefan Nachtrab
 * MIT Licensed.
 */

var NodeHelper = require("node_helper");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");

var SolarEdgeModbus = require("./lib/solaredge-modbus");
const siteAccess = require("./lib/site-access");
const oauthRoutes = require("./lib/oauth-routes");

const NOTIFICATION_PREFIX = "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_";

/* One instance (shareData: true) talks to SolarEdge and hands its cached
 * results to the others (upstreamUrl), so several mirrors on one site spend
 * the monthly credit pool once and need only one set of OAuth credentials.
 * Live power is not shared: Modbus has no credit limit and stays local. */
const SHARED_PATH = "/MMM-SolarEdge/shared";
const SHARED_ENDPOINTS = ["details", "overview", "dayEnergy"];
const SHARE_TOKEN_HEADER = "X-MMM-SolarEdge-Token";
const UPSTREAM_TIMEOUT = 15000;

/* How long Basic API results are reused. Today's figures (dayEnergy, one
 * call) move visibly during the day, the day/month/year production totals
 * (overview, three calls) barely do, so the cheap one is refreshed more often.
 * The defaults cost 1,736 calls in a 31-day month, leaving ten percent of the
 * 2,000-call free tier for restarts (five calls each). */
const CACHE_DEFAULTS = { dayEnergy: 45, overview: 180, monthlyCallLimit: 2000 };
const CALL_LIMIT_SHARE = 0.9;
const MINUTES_PER_LONG_MONTH = 31 * 24 * 60;
const CALLS_PER_REFRESH = { dayEnergy: 1, overview: 3 };

/* Which site the mock data describes, selected via the mockData option. */
const MOCK_VARIANTS = {
  pv: "currentPowerFlowPv.json",
  pvbatt: "currentPowerFlowPvBattery.json"
};

const ENDPOINTS = {
  currentPower: {
    request: NOTIFICATION_PREFIX + "CURRENTPOWER_DATA_REQUESTED",
    received: NOTIFICATION_PREFIX + "CURRENTPOWER_DATA_RECEIVED",
    mock: MOCK_VARIANTS.pvbatt
  },
  details: {
    request: NOTIFICATION_PREFIX + "DETAILS_DATA_REQUESTED",
    received: NOTIFICATION_PREFIX + "DETAILS_DATA_RECEIVED",
    mock: "details.json"
  },
  overview: {
    request: NOTIFICATION_PREFIX + "OVERVIEW_DATA_REQUESTED",
    received: NOTIFICATION_PREFIX + "OVERVIEW_DATA_RECEIVED",
    mock: "overview.json"
  },
  dayEnergy: {
    request: NOTIFICATION_PREFIX + "DAY_ENERGY_DATA_REQUESTED",
    received: NOTIFICATION_PREFIX + "DAY_ENERGY_DATA_RECEIVED",
    mock: "dayEnergy.json"
  }
};

module.exports = NodeHelper.create({
  setExpressApp: function (app) {
    this.expressApp = app;
    oauthRoutes.install(app);
    app.get(SHARED_PATH + "/:endpoint", (req, res) => this.serveShared(req, res));
  },

  getServerModuleConfig: function () {
    return siteAccess.moduleConfig();
  },

  start: function () {
    this.modbus = {}; // per site id
    this.inFlight = {}; // per site id and endpoint
    this.skipped = {};
    this.apiCache = {};
    this.apiPending = {};
  },

  stop: function () {
    Object.values(this.modbus).forEach((client) => client.close());
  },

  socketNotificationReceived: async function (notification, payload) {
    const endpoint = Object.keys(ENDPOINTS).find(
      (name) => ENDPOINTS[name].request === notification
    );
    if (!endpoint) {
      return;
    }

    /* The frontend polls on a fixed interval no matter how long a read takes.
     * A power flow over Modbus is five to eight round trips over the RS485
     * chain, so a slow bus can easily push one poll past the next. Starting it
     * anyway would queue work that is never worked off again: the backlog only
     * grows, and the frontend ends up being served answers to requests made
     * hours ago. Dropping the poll instead keeps the data current. */
    const config = this.serverConfig(payload && payload.config);
    if (!config) return;
    if (endpoint === "currentPower" && (config.dataSource !== "modbus" || !config.modbus.host)) return;
    const key = endpoint + "@" + (config.upstreamUrl ? "upstream" : config.siteId);
    if (this.inFlight[key]) {
      this.reportSkip(key, endpoint);
      return;
    }
    this.inFlight[key] = true;

    try {
      const data = await this.provideCached(endpoint, config);
      this.sendSocketNotification(ENDPOINTS[endpoint].received, data);
    } catch (error) {
      // The frontend keeps showing the values it already has.
      console.error("[MMM-SolarEdge] " + endpoint + ": request failed (check private backend credentials and connectivity)");
    } finally {
      delete this.inFlight[key];
    }
  },

  /* Socket payloads are browser-controlled. Never use them to choose the
   * destination for a request carrying server-side OAuth credentials, nor the
   * instance that is trusted to supply data. Returns null when the server
   * config names neither a site nor an upstream instance. */
  serverConfig: function (browserConfig) {
    const server = this.getServerModuleConfig();
    const upstreamUrl = server.upstreamUrl || undefined;
    if (!server.siteId && !upstreamUrl) return null;
    return {
      ...browserConfig,
      ...server,
      siteId: server.siteId,
      upstreamUrl,
      shareData: server.shareData === true,
      shareToken: server.shareToken,
      cacheMinutesDayEnergy: server.cacheMinutesDayEnergy,
      cacheMinutesOverview: server.cacheMinutesOverview,
      monthlyCallLimit: server.monthlyCallLimit,
      modbus: { ...browserConfig?.modbus, ...server.modbus, host: server.modbus?.host },
      // The browser payload is untrusted; only the on-server MagicMirror
      // config may select a reverse proxy that receives the bearer token.
      portalUrl: server.portalUrl || "https://monitoringapi.solaredge.com/v2"
    };
  },

  /* ---------------------------------------------------------------- shared */

  /* Serves this instance's cached Basic API results to follower instances.
   * Requests from followers go through the same per-site cache as the local
   * frontend, so any number of followers costs no extra credits. */
  serveShared: async function (req, res) {
    res.set("Cache-Control", "no-store");
    let config;
    try {
      config = this.serverConfig();
    } catch (error) {
      return res.status(503).json({ error: "unavailable" });
    }
    // An instance that itself reads from upstream does not re-share, which
    // rules out loops between two misconfigured mirrors.
    if (!config || !config.shareData || config.upstreamUrl || !config.siteId) {
      return res.status(404).json({ error: "sharing disabled" });
    }
    const endpoint = req.params.endpoint;
    if (!SHARED_ENDPOINTS.includes(endpoint)) {
      return res.status(404).json({ error: "unknown endpoint" });
    }
    if (config.shareToken && !this.shareTokenMatches(req.get(SHARE_TOKEN_HEADER), config.shareToken)) {
      return res.status(401).json({ error: "invalid share token" });
    }
    if (!config.mockData && (!config.clientId || !config.clientSecret)) {
      return res.status(503).json({ error: "no OAuth credentials on the sharing instance" });
    }
    try {
      return res.json(await this.provideCached(endpoint, config));
    } catch (error) {
      console.error("[MMM-SolarEdge] shared " + endpoint + ": request failed (check private backend credentials and connectivity)");
      return res.status(502).json({ error: "request failed" });
    }
  },

  shareTokenMatches: function (given, expected) {
    if (typeof given !== "string") return false;
    const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
    return crypto.timingSafeEqual(digest(given), digest(expected));
  },

  readUpstream: async function (endpoint, config) {
    const headers = { Accept: "application/json" };
    if (config.shareToken) headers[SHARE_TOKEN_HEADER] = String(config.shareToken);
    const response = await fetch(this.buildUpstreamUrl(endpoint, config), {
      headers,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT)
    });
    if (!response.ok) {
      throw new Error("MMM-SolarEdge upstream request failed: HTTP " + response.status);
    }
    return response.json();
  },

  /* Accepts either the mirror's base address ("http://mirror1:8080") or the
   * full shared path, so both spellings in the config work. */
  buildUpstreamUrl: function (endpoint, config) {
    if (!SHARED_ENDPOINTS.includes(endpoint)) {
      throw new Error("Endpoint " + endpoint + " is not shared by upstream instances");
    }
    const url = new URL(config.upstreamUrl);
    if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid upstreamUrl in server config");
    }
    let base = url.pathname.replace(/\/+$/, "");
    if (!base.endsWith(SHARED_PATH)) base += SHARED_PATH;
    return url.origin + base + "/" + endpoint;
  },

  /* A single skipped poll means nothing, the next one delivers. A run of them
   * means the reads take longer than updateInterval, which is worth saying out
   * loud rather than quietly showing values that never change. Logged at
   * powers of ten so a permanently overloaded bus does not flood the log. */
  reportSkip: function (key, endpoint) {
    const count = (this.skipped[key] = (this.skipped[key] || 0) + 1);
    if (Math.log10(count) % 1 !== 0) {
      return;
    }
    console.warn(
      "[MMM-SolarEdge] " + endpoint + ": the previous read is still running, " +
        "skipping this one (" + count + " skipped so far). Raise " +
        "updateInterval if this keeps happening."
    );
  },

  /* ----------------------------------------------------------------- cache */

  /* Worst case: every refresh happens the moment the cache expires, all
   * month long. */
  monthlyCalls: function (minutes) {
    return Object.keys(CALLS_PER_REFRESH).reduce(
      (sum, endpoint) => sum + (MINUTES_PER_LONG_MONTH / minutes[endpoint]) * CALLS_PER_REFRESH[endpoint], 0);
  },

  /* Cache durations from the server config, checked against the monthly call
   * limit. Durations that would overspend fall back to the defaults, which
   * are stretched further if the limit is lower than the free tier. The
   * cache is the only thing standing between client timers and the credit
   * pool, so it must never be configurable into overspending. */
  cacheMinutes: function (config) {
    const number = (value, fallback) => (value === undefined || value === null ? fallback : Number(value));
    const limit = number(config.monthlyCallLimit, CACHE_DEFAULTS.monthlyCallLimit);
    const wanted = {
      dayEnergy: number(config.cacheMinutesDayEnergy, CACHE_DEFAULTS.dayEnergy),
      overview: number(config.cacheMinutesOverview, CACHE_DEFAULTS.overview)
    };
    const budget = (Number.isFinite(limit) && limit > 0 ? limit : CACHE_DEFAULTS.monthlyCallLimit) * CALL_LIMIT_SHARE;
    const valid = Object.values(wanted).every((minutes) => Number.isFinite(minutes) && minutes > 0);
    if (valid && this.monthlyCalls(wanted) <= budget) return wanted;
    const defaults = { dayEnergy: CACHE_DEFAULTS.dayEnergy, overview: CACHE_DEFAULTS.overview };
    const stretch = Math.max(1, this.monthlyCalls(defaults) / budget);
    const used = { dayEnergy: defaults.dayEnergy * stretch, overview: defaults.overview * stretch };
    if (!this.cacheWarned) {
      this.cacheWarned = true;
      console.warn(
        "[MMM-SolarEdge] cacheMinutesDayEnergy/cacheMinutesOverview would exceed " +
          Math.round(CALL_LIMIT_SHARE * 100) + "% of " + Math.round(budget / CALL_LIMIT_SHARE) +
          " calls per month or are invalid; using " + Math.ceil(used.dayEnergy) + " and " +
          Math.ceil(used.overview) + " minutes (" + Math.round(this.monthlyCalls(used)) + " calls in a 31-day month)"
      );
    }
    return used;
  },

  cacheTtl: function (endpoint, config) {
    if (endpoint === "details") return Infinity;
    return this.cacheMinutes(config)[endpoint] * 60 * 1000;
  },

  /* The overview's "today" comes from the three-call energy request, which
   * is refreshed least often. The one-call dayEnergy request carries the same
   * figure, so a fresher copy of it replaces the stale one; otherwise the two
   * views would disagree about today's production for hours. */
  provideCached: function (endpoint, config) {
    const result = this.fetchCached(endpoint, config);
    if (endpoint !== "overview" || config.mockData || config.upstreamUrl) return result;
    return result.then((data) => this.withFreshDay(data, config));
  },

  withFreshDay: function (data, config) {
    const overview = this.apiCache && this.apiCache["overview@" + config.siteId];
    const day = this.apiCache && this.apiCache["dayEnergy@" + config.siteId];
    if (!overview || !day || day.at <= overview.at || !data || !data.overview) return data;
    const meters = (day.data && day.data.energyDetails && day.data.energyDetails.meters) || [];
    const production = meters.find((meter) => meter.type === "Production");
    const energy = production && production.values && production.values[0] && production.values[0].value;
    if (!Number.isFinite(energy)) return data;
    return { ...data, overview: { ...data.overview, lastDayData: { ...data.overview.lastDayData, energy } } };
  },

  // Cache Basic API results per site across browser clients and follower
  // instances. Client timers may poll as often as they like; the cache
  // durations alone decide how many credits are spent. Upstream reads cost
  // no credits and are not cached here, so followers pick up a refresh on
  // their next poll.
  fetchCached: function (endpoint, config) {
    if (config.mockData || endpoint === "currentPower" || config.upstreamUrl) {
      return this.provide(endpoint, config);
    }
    const key = endpoint + "@" + config.siteId;
    this.apiCache ||= {};
    this.apiPending ||= {};
    const cached = this.apiCache[key];
    const ttl = this.cacheTtl(endpoint, config);
    if (cached && Date.now() - cached.at < ttl) return Promise.resolve(cached.data);
    // Followers and the local frontend may ask at the same moment the cache
    // expires; they all wait for one SolarEdge request instead of each
    // spending credits on its own.
    if (this.apiPending[key]) return this.apiPending[key];
    const startedAt = Date.now();
    const request = Promise.resolve()
      .then(() => this.provide(endpoint, config))
      .then((data) => {
        // Start the TTL with the request, not its response, so a slow
        // response does not push every later refresh back by its duration.
        this.apiCache[key] = { at: startedAt, data };
        return data;
      })
      .finally(() => {
        delete this.apiPending[key];
      });
    this.apiPending[key] = request;
    return request;
  },

  provide: function (endpoint, config) {
    if (config.mockData) {
      return this.readMock(this.mockFileFor(endpoint, config));
    }
    if (config.dataSource === "modbus" && endpoint === "currentPower") {
      return this.getModbus(config).readPowerFlow();
    }
    if (config.upstreamUrl) {
      return this.readUpstream(endpoint, config);
    }
    return this.readApi(endpoint, config);
  },

  mockFileFor: function (endpoint, config) {
    if (endpoint !== "currentPower") {
      return ENDPOINTS[endpoint].mock;
    }
    // Unknown values fall back to the battery variant, which keeps the
    // long standing mockData: true working.
    return MOCK_VARIANTS[config.mockData] || ENDPOINTS[endpoint].mock;
  },

  readMock: function (fileName) {
    return JSON.parse(
      fs.readFileSync(path.join(__dirname, "mock", fileName), "utf8")
    );
  },

  /* ---------------------------------------------------------------- modbus */

  getModbus: function (config) {
    const key = String(config.siteId);
    if (!this.modbus[key]) {
      if (!config.modbus || !config.modbus.host) {
        throw new Error(
          "dataSource is set to \"modbus\" but modbus.host is missing"
        );
      }
      const inverterUnitIds = config.modbus.inverterUnitIds;
      this.modbus[key] = new SolarEdgeModbus({
        host: config.modbus.host,
        port: config.modbus.port,
        timeout: config.modbus.timeout,
        inverterUnitIds,
        meterUnitId:
          config.modbus.meterUnitId !== undefined
            ? config.modbus.meterUnitId
            : inverterUnitIds[0],
        invertGridSign: config.modbus.invertGridSign,
        flowThreshold: config.modbus.flowThreshold,
        updateInterval: config.updateInterval
      });
      console.log(
        "[MMM-SolarEdge] Reading live data over Modbus/TCP from " +
          config.modbus.host + ":" + config.modbus.port +
          " (units " + inverterUnitIds.join(", ") + ")"
      );
      this.probeModbus(this.modbus[key], inverterUnitIds);
    }
    return this.modbus[key];
  },

  /* Logs what actually answers on the bus, which is the first thing worth
   * knowing when the wrong unit ids are configured. */
  probeModbus: async function (client, inverterUnitIds) {
    for (const unitId of inverterUnitIds) {
      try {
        const device = await client.probe(unitId);
        console.log(
          "[MMM-SolarEdge] Modbus unit " + unitId + ": " + device.manufacturer +
            " " + device.model + " (serial " + device.serial + ")"
        );
      } catch (error) {
        console.error(
          "[MMM-SolarEdge] Modbus unit " + unitId + " did not answer: " +
            error.message
        );
      }
    }
  },

  /* ------------------------------------------------------------------- api */

  readApi: async function (endpoint, config) {
    if (endpoint === "currentPower") {
      throw new Error("V2 Basic has no live power flow; configure Modbus/TCP");
    }
    const request = async (url) => {
      const headers = { Authorization: "Bearer " + await siteAccess.accessToken() };
      const response = await fetch(url, { headers });
      if (response.status === 429) {
        throw new Error("SolarEdge V2 credit limit reached; increase updateIntervalBasicData");
      }
      if (!response.ok) {
        // Do not log response bodies: proxies can echo credentials.
        throw new Error("SolarEdge V2 request failed: HTTP " + response.status);
      }
      return response.json();
    };
    if (endpoint === "details") {
      return { details: await request(this.buildUrl(endpoint, config)) };
    }
    if (endpoint === "dayEnergy") {
      const overview = await request(this.buildUrl("overview", config));
      const production = overview.production || {};
      const consumption = overview.consumption || {};
      const value = (number, unit) => {
        const scale = { WH: 1, KWH: 1000, MWH: 1000000, GWH: 1000000000 }[String(unit).toUpperCase()];
        if (number == null) return null;
        if (!Number.isFinite(number) || !scale) throw new Error("Unexpected SolarEdge V2 overview unit or value");
        return number * scale;
      };
      const meter = (type, number, unit) => ({ type, values: [{ value: value(number, unit) }] });
      return { energyDetails: { meters: [
        meter("Production", production.total, production.unit),
        meter("Consumption", consumption.total, consumption.unit),
        meter("FeedIn", production.toGrid, production.unit),
        meter("Purchased", consumption.fromGrid, consumption.unit),
        meter("SelfConsumption", production.toSelfConsumption, production.unit)
      ] } };
    }
    const now = new Date();
    const range = (start) => ({ from: start.toISOString(), to: now.toISOString() });
    const monthly = new Date(now.getFullYear(), now.getMonth(), 1);
    const yearly = new Date(now.getFullYear(), 0, 1);
    const [today, month, year] = await Promise.all([
      request(this.buildUrl("energy", config, "DAY", range(new Date(now.getFullYear(), now.getMonth(), now.getDate())))),
      request(this.buildUrl("energy", config, "MONTH", range(monthly))),
      request(this.buildUrl("energy", config, "YEAR", range(yearly)))
    ]);
    const total = (result) => {
      if (String(result.unit).toUpperCase() !== "WH" || !Array.isArray(result.values)) {
        throw new Error("Unexpected SolarEdge V2 energy response");
      }
      return result.values.reduce((sum, entry) => sum + (Number.isFinite(entry.value) ? entry.value : 0), 0);
    };
    return { overview: {
      lastDayData: { energy: total(today) },
      lastMonthData: { energy: total(month) },
      lastYearData: { energy: total(year) }
    } };
  },

  buildUrl: function (endpoint, config, resolution, range) {
    const configured = config.portalUrl || "https://monitoringapi.solaredge.com/v2";
    const url = new URL(configured);
    // Explicit LAN reverse proxies may use HTTP. Refuse non-LAN HTTP
    // destinations because the bearer token travels in the request header.
    const lan = /^(localhost|127\.0\.0\.1|10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.(?:\d{1,3}\.)\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3})$/i.test(url.hostname);
    if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || url.search || url.hash ||
        (url.protocol === "http:" && !lan)) {
      throw new Error("Invalid SolarEdge API proxy URL in server config");
    }
    // Existing V1 reverse-proxy entries point at the proxy root. V2 requests
    // need the /v2 path; an already configured /v2 suffix is not duplicated.
    const base = url.origin + (url.pathname.replace(/\/$/, "").endsWith("/v2")
      ? url.pathname.replace(/\/$/, "") : url.pathname.replace(/\/$/, "") + "/v2");
    const site = base + "/sites/" + encodeURIComponent(config.siteId);
    if (endpoint === "details") return site;
    if (endpoint === "overview") return site + "/overview";
    if (endpoint === "energy") {
      const params = new URLSearchParams({ resolution, unit: "WH", from: range.from, to: range.to });
      return site + "/energy?" + params;
    }
    throw new Error("Unknown endpoint " + endpoint);
  }
});
