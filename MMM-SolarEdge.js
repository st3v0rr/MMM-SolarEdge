/* global Module, setTimeout */

/* MagicMirror²
 * Module: MMM-SolarEdge
 *
 * By Stefan Nachtrab
 * MIT Licensed.
 */

Module.register("MMM-SolarEdge", {
  defaults: {
    // Live power polling applies only to Modbus.
    updateInterval: 5000,
    siteId: undefined,
    clientId: undefined,
    clientSecret: undefined,
    redirectUri: "http://localhost:8080/oauth/callback",
    //Two hours plus cache timing margin against the API, 15 minutes when
    //reading from another mirror via upstreamUrl. Set in sanitizeConfig.
    updateIntervalBasicData: undefined,
    portalUrl: "https://monitoringapi.solaredge.com/v2",
    //Share this mirror's cached API data with other mirrors on the LAN.
    shareData: false,
    //Read API data from a sharing mirror instead of SolarEdge, e.g.
    //"http://192.168.1.10:8080". No OAuth credentials are needed then.
    upstreamUrl: undefined,
    //Optional shared secret, set to the same value on both sides.
    shareToken: undefined,
    //"api" reads everything from the SolarEdge monitoring API,
    //"modbus" reads the live power flow straight from the inverters instead.
    dataSource: "api",
    modbus: {
      host: undefined, //e.g. the inverter itself or a Modbus/TCP proxy
      port: 1502,
      inverterUnitIds: [1], //leader first, then the followers
      meterUnitId: undefined, //defaults to the first inverter unit
      invertGridSign: false, //flip if export and import show up swapped
      flowThreshold: 10, //W below which a flow is treated as zero
      timeout: 5000
    },
    showOverview: true,
    showDayEnergy: true,
    decimal: "comma",
    moduleRelativePath: "modules/MMM-SolarEdge", //workaround for nunjucks image location
    //false, or which site the mock data should describe: "pv" or "pvbatt".
    mockData: false //for development purposes only!
  },

  validDecimal: ["comma", "period"],
  validDataSource: ["api", "modbus"],
  validMockData: ["pv", "pvbatt"],

  //Spread the first requests so they do not all fire at once on startup.
  startupJitter: 3000,

  requiresVersion: "2.1.0", // Required version of MagicMirror

  start: function () {
    console.log("Starting module MMM-SolarEdge");

    //Flag for check if module is loaded
    this.loaded = false;

    this.sanitizeConfig();

    if (!this.configComplete()) {
      //Nothing to talk to. The template says so, polling would only fill the
      //log with authentication errors.
      console.error("MMM-SolarEdge: incomplete configuration, not fetching");
      this.loaded = true;
      return;
    }

    if (this.config.dataSource === "modbus") {
      this.getCurrentPowerData();
      setInterval(() => this.getCurrentPowerData(), this.config.updateInterval);
    }

    if (this.canFetchBasicData()) {
      //Details never change during a session, so it is fetched once.
      setTimeout(() => this.getDetailsData(), this.startupJitter);
      if (this.config.showOverview || this.config.showDayEnergy) {
        setTimeout(() => {
          this.getBasicData();
          // Give the backend's two-hour cache five minutes to expire even
          // if the previous request arrived later over the socket. Without
          // this margin a slightly early tick can show stale data until the
          // following cycle (roughly four hours after startup). Followers do
          // not cache, so they need no margin.
          const margin = this.config.upstreamUrl ? 0 : 1000 * 60 * 5;
          setInterval(
            () => this.getBasicData(),
            this.config.updateIntervalBasicData + margin
          );
        }, this.startupJitter * 2);
      }
    }

    this.loaded = true;
  },

  // Cloud energy and details need Site Access credentials even with Modbus;
  // mock data is served locally without credentials, upstream data by the
  // sharing mirror.
  canFetchBasicData: function () {
    return Boolean(this.config.mockData) || Boolean(this.config.upstreamUrl) ||
      (Boolean(this.config.siteId) && Boolean(this.config.clientId) && Boolean(this.config.clientSecret));
  },

  sanitizeConfig: function () {
    if (this.validDecimal.indexOf(this.config.decimal) === -1) {
      this.config.decimal = "comma";
    }

    //mockData used to be a boolean. Keep that working, but settle on one type
    //from here on so nothing downstream has to handle both.
    if (
      this.config.mockData &&
      this.validMockData.indexOf(this.config.mockData) === -1
    ) {
      console.warn(
        "MMM-SolarEdge: mockData expects " +
          this.validMockData.map((v) => "\"" + v + "\"").join(" or ") +
          ", using \"pvbatt\" for \"" + this.config.mockData + "\""
      );
      this.config.mockData = "pvbatt";
    }

    if (this.validDataSource.indexOf(this.config.dataSource) === -1) {
      console.warn(
        "MMM-SolarEdge: unknown dataSource \"" + this.config.dataSource +
          "\", falling back to \"api\""
      );
      this.config.dataSource = "api";
    }

    //MagicMirror merges config and defaults one level deep only, so a partial
    //modbus block would drop the remaining defaults.
    this.config.modbus = Object.assign(
      {},
      this.defaults.modbus,
      this.config.modbus
    );

    if (this.config.dataSource === "modbus" && !this.config.modbus.host) {
      console.warn("MMM-SolarEdge: modbus.host is not set, falling back to the monitoring API");
      this.config.dataSource = "api";
    }
    // V2 Basic costs four credits per complete energy poll. Do not schedule
    // a fast frontend timer even though the backend also caches for two hours.
    // Reading from a sharing mirror costs no credits, so followers poll more
    // often and pick up the sharing mirror's refresh soon after it happens.
    const upstream = Boolean(this.config.upstreamUrl);
    const basicFloor = upstream ? 1000 * 60 * 5 : 1000 * 60 * 60 * 2;
    const basicDefault = upstream ? 1000 * 60 * 15 : 1000 * 60 * 60 * 2;
    if (this.config.updateIntervalBasicData === undefined) {
      this.config.updateIntervalBasicData = basicDefault;
    } else if (!Number.isFinite(this.config.updateIntervalBasicData) ||
        this.config.updateIntervalBasicData < basicFloor) {
      console.warn(upstream
        ? "MMM-SolarEdge: invalid or too-fast basic polling; using 15 minutes for upstream reads"
        : "MMM-SolarEdge: invalid or too-fast basic polling; using two hours for V2 credits");
      this.config.updateIntervalBasicData = basicDefault;
    }
    if (!Number.isFinite(this.config.updateInterval) || this.config.updateInterval < 1000) {
      console.warn("MMM-SolarEdge: invalid or too-fast Modbus polling; using 5000 ms");
      this.config.updateInterval = 5000;
    }
    // Modbus live readings need no OAuth. Suppress optional cloud views when
    // the Site Access credentials are absent; API-only mode cannot run then.
    if (!this.config.mockData && !upstream && (!this.config.clientId || !this.config.clientSecret)) {
      if (this.config.dataSource === "modbus") {
        if (this.config.showOverview || this.config.showDayEnergy) {
          console.warn("MMM-SolarEdge: no OAuth client credentials; hiding cloud energy views; Modbus live power remains available");
        }
        this.config.showOverview = false;
        this.config.showDayEnergy = false;
      } else {
        console.warn("MMM-SolarEdge: API mode requires clientId and clientSecret");
      }
    }

    if (this.config.userName || this.config.userPassword) {
      console.warn(
        "MMM-SolarEdge: userName and userPassword are no longer used. " +
          "SolarEdge retired the portal live data endpoint, the module now " +
          "uses the official API or Modbus/TCP instead."
      );
    }
  },

  getBasicData: function () {
    if (this.config.showOverview) {
      this.getOverviewData();
    }
    if (this.config.showDayEnergy) {
      setTimeout(() => this.getDayEnergyData(), this.startupJitter);
    }
  },

  getDetailsData: function () {
    this.sendSocketNotification(
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DETAILS_DATA_REQUESTED",
      {
        config: this.config
      }
    );
  },

  getCurrentPowerData: function () {
    this.sendSocketNotification(
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_CURRENTPOWER_DATA_REQUESTED",
      {
        config: this.config
      }
    );
  },

  getOverviewData: function () {
    this.sendSocketNotification(
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_OVERVIEW_DATA_REQUESTED",
      {
        config: this.config
      }
    );
  },

  getDayEnergyData: function () {
    this.sendSocketNotification(
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DAY_ENERGY_DATA_REQUESTED",
      {
        config: this.config
      }
    );
  },

  getDecimalAdjustedValue: function (value) {
    if (this.config.decimal === "comma") {
      return value == null ? "–" : value.toFixed(2).replace(".", "," );
    } else {
      return value == null ? "–" : value.toFixed(2);
    }
  },

  getArrowConnections: function (connections) {
    return connections.map(
      (connection) =>
        connection.from.toLowerCase() + "_" + connection.to.toLowerCase()
    );
  },

  getHeader: function () {
    var title;
    if (this.data.header) {
      // Static header from config
      title = this.data.header;
    } else {
      // Header with SolarEdge Data
      if (this.dataNotificationDetails) {
        title =
          this.translate("TITLE") +
          " - " +
          this.dataNotificationDetails.details.location.address +
          ", " +
          this.dataNotificationDetails.details.location.city +
          " - " +
          this.getDecimalAdjustedValue(this.dataNotificationDetails.details.peakPower) +
          " KWP";
      } else {
        title = this.translate("TITLE");
      }
    }
    return title;
  },

  getTemplate: function () {
    if (!this.configComplete() || !this.loaded) {
      return "templates/default.njk";
    }
    if (this.config.dataSource === "api") {
      return "templates/energy.njk";
    }
    if (this.dataNotificationCurrentPower !== undefined) {
      if (
        this.dataNotificationCurrentPower.siteCurrentPowerFlow.STORAGE !==
        undefined
      ) {
        return "templates/pvbattery.njk";
      } else {
        return "templates/pv.njk";
      }
    }
    return "templates/default.njk";
  },

  //Modbus needs a host, the API needs a key - the site id is needed either way.
  configComplete: function () {
    if (this.config.mockData) {
      return true; //mock data is served without talking to anything
    }
    const upstream = Boolean(this.config.upstreamUrl);
    if (!this.config.siteId && !upstream) {
      return false;
    }
    if (this.config.dataSource === "api") {
      return upstream || Boolean(this.config.clientId && this.config.clientSecret);
    }
    return Boolean(this.config.modbus.host);
  },

  getTemplateData: function () {
    if (!this.configComplete()) {
      return {
        status: "Missing configuration for MMM-SolarEdge.",
        config: this.config
      };
    }
    if (!this.loaded) {
      return {
        status: "Loading MMM-SolarEdge...",
        config: this.config
      };
    }

    if (this.config.dataSource === "api") {
      return {
        config: this.config,
        lifeTimeData: this.mapLifeTime(),
        dayEnergyData: this.mapDayEnergy()
      };
    }
    if (this.dataNotificationCurrentPower !== undefined) {
      return {
        config: this.config,
        arrowDirections: this.mapArrowDirections(),
        powerAndStatus: this.mapCurrentPowerAndStatus(),
        lifeTimeData: this.mapLifeTime(),
        dayEnergyData: this.mapDayEnergy()
      };
    }

    return {
      status: "Loading MMM-SolarEdge...",
      config: this.config
    };
  },

  mapArrowDirections: function () {
    var allArrowConnections = this.getArrowConnections(
      this.dataNotificationCurrentPower.siteCurrentPowerFlow.connections
    );
    var arrowPvLoad = "none";
    if (allArrowConnections.includes("pv_load")) {
      arrowPvLoad = "right_green";
    }
    var arrowStorageLoad = "none";
    if (allArrowConnections.includes("pv_storage")) {
      arrowStorageLoad = "left_green";
    } else if (allArrowConnections.includes("storage_load")) {
      arrowStorageLoad = "right_green";
    } else if (allArrowConnections.includes("load_storage")) {
      arrowStorageLoad = "left_red";
    }
    var arrowGridLoad = "none";
    if (allArrowConnections.includes("load_grid")) {
      arrowGridLoad = "right_green";
    } else if (allArrowConnections.includes("grid_load")) {
      arrowGridLoad = "left_red";
    }
    return {
      arrowPvLoad,
      arrowStorageLoad,
      arrowGridLoad
    };
  },

  mapCurrentPowerAndStatus: function () {
    var powerAndStatus = this.dataNotificationCurrentPower.siteCurrentPowerFlow;
    var storage;
    if (powerAndStatus.STORAGE !== undefined) {
      storage = {
        power: this.getDecimalAdjustedValue(powerAndStatus.STORAGE.currentPower),
        status: powerAndStatus.STORAGE.status,
        chargeLevel: powerAndStatus.STORAGE.chargeLevel,
        chargeLevelVisual: {
          rectFillValue: (
            54 * //hardcoded end of battery svg position
            (powerAndStatus.STORAGE.chargeLevel / 100)
          ).toFixed(0),
          rectFillColor: this.getChargeColor(
            powerAndStatus.STORAGE.chargeLevel / 100
          )
        }
      };
    }
    return {
      pv: {
        power: this.getDecimalAdjustedValue(powerAndStatus.PV.currentPower),
        status: powerAndStatus.PV.status
      },
      storage,
      load: {
        power: this.getDecimalAdjustedValue(powerAndStatus.LOAD.currentPower),
        status: powerAndStatus.LOAD.status
      },
      grid: {
        power: this.getDecimalAdjustedValue(powerAndStatus.GRID.currentPower),
        status: powerAndStatus.GRID.status
      },
      unit: powerAndStatus.unit
    };
  },

  mapLifeTime: function () {
    if (this.dataNotificationOverview) {
      var lifeTime = this.dataNotificationOverview.overview;
      return {
        today: this.getDecimalAdjustedValue(lifeTime.lastDayData.energy / 1000),
        this_month: this.getDecimalAdjustedValue(lifeTime.lastMonthData.energy / 1000),
        this_year: this.getDecimalAdjustedValue(lifeTime.lastYearData.energy / 1000)
      };
    }
  },

  meterKwh: function (details, type) {
    const meter = details.meters.find((entry) => entry.type === type);
    const value = meter && meter.values[0].value;
    return value == null ? null : value / 1000;
  },

  mapDayEnergy: function () {
    if (this.dataNotificationDayEnergy) {
      var energyDetails = this.dataNotificationDayEnergy.energyDetails;
      return {
        production: this.getDecimalAdjustedValue(this.meterKwh(energyDetails, "Production")),
        consumption: this.getDecimalAdjustedValue(this.meterKwh(energyDetails, "Consumption")),
        feedIn: this.getDecimalAdjustedValue(this.meterKwh(energyDetails, "FeedIn")),
        purchased: this.getDecimalAdjustedValue(this.meterKwh(energyDetails, "Purchased")),
        selfConsumption: this.getDecimalAdjustedValue(this.meterKwh(energyDetails, "SelfConsumption")),
      };
    }
  },

  getChargeColor: function (chargeLevel) {
    //value from 0 to 1
    var hue = (chargeLevel * 120).toString(10);
    return ["hsl(", hue, ",100%,20%)"].join("");
  },

  getScripts: function () {
    return [];
  },

  getStyles: function () {
    return ["MMM-SolarEdge.css"];
  },

  // Load translations files
  getTranslations: function () {
    return {
      en: "translations/en.json",
      de: "translations/de.json",
      fr: "translations/fr.json"
    };
  },

  // socketNotificationReceived from helper
  socketNotificationReceived: function (notification, payload) {
    if (
      notification ===
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_CURRENTPOWER_DATA_RECEIVED"
    ) {
      // set dataNotification
      this.dataNotificationCurrentPower = payload;
      this.updateDom();
    }

    if (
      notification ===
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DETAILS_DATA_RECEIVED"
    ) {
      // set dataNotification
      this.dataNotificationDetails = payload;
      this.updateDom();
    }

    if (
      notification ===
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_OVERVIEW_DATA_RECEIVED"
    ) {
      // set dataNotification
      this.dataNotificationOverview = payload;
      this.updateDom();
    }

    if (
      notification ===
      "MMM-SolarEdge-NOTIFICATION_SOLAREDGE_DAY_ENERGY_DATA_RECEIVED"
    ) {
      // set dataNotification
      this.dataNotificationDayEnergy = payload;
      this.updateDom();
    }
  }
});
