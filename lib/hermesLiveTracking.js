const axios = require('axios').default;
const { Agent } = require('node:https');

const ROOT = 'hermes.shipments';
const LIVE_JSON = 'hermes.liveTrackingJson';
const LIVE_CHANNELS = ['livetrackingOptions', 'livetracking'];
const MIN_INTERVAL = 30000;
const MAX_BACKOFF = 15 * 60 * 1000;
const BASE_URL = 'https://api.my-deliveries.de/tnt/v2';

function createClient() {
  return axios.create({
    baseURL: BASE_URL,
    timeout: 10000,
    maxRedirects: 0,
    httpsAgent: new Agent({ rejectUnauthorized: true }),
    headers: {
      Accept: 'application/json',
      'X-Language': 'de',
      Origin: 'https://www.myhermes.de',
      Referer: 'https://www.myhermes.de/',
    },
  });
}

function isBarcode(barcode) {
  return typeof barcode === 'string' && /^(?=[a-z0-9]*\d)[a-z0-9]{8,40}$/i.test(barcode);
}

function selectCandidates(shipments) {
  return new Set(shipments.filter((shipment) =>
    isBarcode(shipment?.barcode) &&
    shipment.status?.parcelStatus === 'ZUSTELLTOUR' &&
    shipment.metaInformation?.delivered === false &&
    shipment.metaInformation.retoure !== true,
  ).map((shipment) => shipment.barcode));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function availability(shipments, barcode) {
  if (!Array.isArray(shipments) || shipments.some((shipment) => !isRecord(shipment) || typeof shipment.barcode !== 'string')) {
    throw new Error('Invalid Hermes shipment response');
  }
  const shipment = shipments.find((item) => item.barcode === barcode);
  const attributes = shipment?.parcelAttributes;
  const ended = attributes?.delivered === true || attributes?.deliveryStopped === true || attributes?.shipmentStopped === true;
  const options = ended ? null : shipment?.livetrackingOptions;
  if (options != null && !isRecord(options)) throw new Error('Invalid Hermes availability response');
  const unavailable = options?.livetrackingCurrentlyUnavailable === true;
  return {
    ended,
    options: {
      livetrackingAvailableLater: options?.livetrackingAvailableLater === true,
      livetrackingAvailableNow: !unavailable && options?.livetrackingAvailableNow === true,
      livetrackingCurrentlyUnavailable: unavailable,
      livetrackingLaterDate: typeof options?.livetrackingLaterDate === 'string' ? options.livetrackingLaterDate : null,
    },
  };
}

function coordinates(location) {
  const { lat, lng } = location ?? {};
  return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lng) && Math.abs(lng) <= 180
    ? { lat, lng }
    : { lat: null, lng: null };
}

function liveData(address) {
  if (!isRecord(address)) throw new Error('Invalid Hermes address response');
  const tracking = address.livetracking;
  if (tracking == null) return null;
  if (!isRecord(tracking)) throw new Error('Invalid Hermes live tracking response');

  const stopsRemaining = Number.isSafeInteger(tracking.stopsRemaining) && tracking.stopsRemaining >= 0 ? tracking.stopsRemaining : null;
  const currentLocation = coordinates(tracking.currentLocation);
  const destination = coordinates(tracking.destination);
  if (stopsRemaining === null && currentLocation.lat === null && destination.lat === null) {
    throw new Error('Hermes live tracking response has no usable data');
  }
  return { stopsRemaining, currentLocation, destination };
}

function snapshot(options, live, lastUpdate, stale = false) {
  return {
    livetrackingOptions: options,
    livetracking: {
      available: live !== null,
      stopsRemaining: live?.stopsRemaining ?? null,
      currentLocation: live?.currentLocation ?? coordinates(null),
      destination: live?.destination ?? coordinates(null),
      lastUpdate,
      stale,
    },
  };
}

function retryAfter(headers, now) {
  const value = headers?.['retry-after'];
  if (typeof value !== 'string' && typeof value !== 'number') return 0;
  if (/^\d+$/.test(String(value))) return Number(value) * 1000;
  return Math.max(0, Date.parse(String(value)) - now) || 0;
}

const STATE_TYPES = {
  'livetrackingOptions.livetrackingAvailableLater': 'boolean',
  'livetrackingOptions.livetrackingAvailableNow': 'boolean',
  'livetrackingOptions.livetrackingCurrentlyUnavailable': 'boolean',
  'livetrackingOptions.livetrackingLaterDate': 'string',
  'livetracking.available': 'boolean',
  'livetracking.stopsRemaining': 'number',
  'livetracking.currentLocation.lat': 'number',
  'livetracking.currentLocation.lng': 'number',
  'livetracking.destination.lat': 'number',
  'livetracking.destination.lng': 'number',
  'livetracking.lastUpdate': 'number',
  'livetracking.stale': 'boolean',
};

const EMPTY_OPTIONS = availability([], '').options;

class HermesLiveTracking {
  /** @param {{client?: {get: Function}, clock?: {now: () => number}, timers?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>}} options */
  constructor(adapter, options = {}) {
    const { client, clock = Date, timers = globalThis } = options;
    this.adapter = adapter;
    this.client = client;
    this.clock = clock;
    this.timers = timers;
    this.entries = new Map();
    this.published = new Map();
    this.retired = new Set();
    this.shipmentPaths = new Set();
    this.writes = Promise.resolve();
    this.rateLimitedUntil = 0;
    this.interval = 60000;
    this.lastWarning = new Map();
    this.stopped = false;
  }

  async initialize() {
    const config = this.adapter.config;
    const enabled = config.hermesActive !== false && config.hermesLiveTrackingActive === true;
    const zip = config.hermesLiveTrackingZipCode;
    if (enabled && (typeof zip !== 'string' || !/^\d{5}$/.test(zip))) {
      this.adapter.log.warn('Hermes live tracking requires a five-digit recipient postal code.');
    } else if (enabled) {
      this.zip = zip;
      const interval = Number(config.hermesLiveTrackingInterval);
      this.interval = Number.isFinite(interval) && interval > 0 ? Math.max(interval * 1000, MIN_INTERVAL) : 60000;
      if (!this.client) this.client = createClient();
    }

    await this.initializeObjects();
    if (!this.stopped && this.zip) this.ready = true;
  }

  async initializeObjects() {
    const prefix = this.adapter.namespace + '.';
    const startkey = prefix + 'hermes.';
    const { rows } = await this.adapter.getObjectViewAsync('system', 'channel', { startkey, endkey: startkey + '\u9999' });
    for (const { id } of rows) {
      if (this.stopped) return;
      const path = id.slice(prefix.length);
      if (/^hermes\.sendungen\d+$/.test(path) || path === 'hermes.liveTracking') {
        await this.adapter.delObjectAsync(path, { recursive: true });
      } else if (path.startsWith(ROOT + '.')) {
        const [barcode, channel, ...nested] = path.slice(ROOT.length + 1).split('.');
        if (!isBarcode(barcode) || nested.length) continue;
        if (!channel) this.shipmentPaths.add(barcode);
        else if (LIVE_CHANNELS.includes(channel)) await this.adapter.delObjectAsync(path, { recursive: true });
      }
    }
    if (!this.stopped && await this.adapter.getObjectAsync(LIVE_JSON) && !this.stopped) {
      await this.adapter.delObjectAsync(LIVE_JSON, { recursive: true });
    }
  }

  // Serialize object writes with live publication, leaving network polling independent.
  queueWrites(write) {
    const pending = this.writes.then(write);
    this.writes = pending.catch(() => {});
    return pending;
  }

  async syncShipments(shipments) {
    await this.queueWrites(async () => {
      if (this.stopped) return;
      const byBarcode = new Map(shipments.filter((shipment) => isBarcode(shipment.barcode)).map((shipment) => [shipment.barcode, shipment]));
      this.setShipments([...byBarcode.values()]);
      for (const barcode of this.shipmentPaths) {
        if (this.stopped) return;
        if (byBarcode.has(barcode)) continue;
        await this.adapter.delObjectAsync(`${ROOT}.${barcode}`, { recursive: true });
        this.shipmentPaths.delete(barcode);
        this.retired.delete(barcode);
        this.published.delete(barcode);
      }
      if (byBarcode.size && !this.stopped) await this.createChannel(ROOT, 'Hermes shipments');
      for (const [barcode, shipment] of byBarcode) {
        if (this.stopped) return;
        const data = { ...shipment };
        for (const channel of LIVE_CHANNELS) delete data[channel];
        this.shipmentPaths.add(barcode);
        await this.adapter.json2iob.parse(`${ROOT}.${barcode}`, data, { forceIndex: true, dontSaveCreatedObjects: true });
      }
      await this.publishLiveStates();
    });
  }

  setShipments(shipments) {
    if (!this.ready || this.stopped) return;
    const candidates = selectCandidates(shipments);
    for (const [barcode, entry] of this.entries) {
      if (!candidates.has(barcode)) {
        this.entries.delete(barcode);
        if (this.published.has(barcode)) this.retired.add(barcode);
        entry.controller?.abort();
      }
    }
    for (const barcode of candidates) {
      if (this.entries.has(barcode)) continue;
      this.entries.set(barcode, { due: 0, searchDue: 0, failures: 0, validationFailures: 0 });
    }
    this.schedule();
  }

  schedule() {
    this.timers.clearTimeout(this.timer);
    if (this.stopped || this.running) return;
    let due = Infinity;
    for (const entry of this.entries.values()) due = Math.min(due, entry.due);
    due = Math.max(due, this.rateLimitedUntil);
    if (this.publicationRetry) {
      due = Math.min(due, this.publicationRetry);
    } else if (this.retired.size) {
      due = 0;
    }
    if (Number.isFinite(due)) {
      const delay = Math.min(Math.max(0, due - this.clock.now()), 2147483647);
      this.timer = this.timers.setTimeout(() => this.run(), delay);
    }
  }

  async run() {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      // Remove invalidated data promptly, independently of slow network requests.
      if (!this.publicationRetry || this.publicationRetry <= this.clock.now()) await this.publish();
      for (const [barcode, entry] of this.entries) {
        const now = this.clock.now();
        if (this.stopped || now < this.rateLimitedUntil) break;
        if (entry.due <= now) await this.poll(barcode, entry);
        if (this.retired.size && (!this.publicationRetry || this.publicationRetry <= this.clock.now())) await this.publish();
      }
      if (!this.publicationRetry || this.publicationRetry <= this.clock.now()) await this.publish();
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  async poll(barcode, entry) {
    const client = this.client;
    if (!client) return;
    const controller = new AbortController();
    entry.controller = controller;
    const { signal } = controller;
    let options = entry.result?.livetrackingOptions ?? EMPTY_OPTIONS;
    const shouldSearch = this.clock.now() >= entry.searchDue;
    let stage = 'availability';
    const lastUpdate = entry.result?.livetracking.lastUpdate ?? null;
    try {
      if (shouldSearch) {
        const { data } = await client.get('/shipments/search/' + encodeURIComponent(barcode), { signal });
        if (signal.aborted) return;
        const result = availability(data, barcode);
        options = result.options;
        if (result.ended) {
          entry.result = snapshot(options, null, lastUpdate);
          entry.due = Infinity;
          return;
        }
      }

      let live = null;
      if (options.livetrackingAvailableNow) {
        stage = 'address';
        const { data } = await client.get('/address/' + encodeURIComponent(barcode), { signal, headers: { 'X-ZipCode': this.zip } });
        if (signal.aborted) return;
        live = liveData(data);
      }
      const now = this.clock.now();
      entry.result = snapshot(options, live, live ? now : lastUpdate);
      entry.failures = 0;
      entry.validationFailures = 0;
      entry.due = now + this.interval;
      if (!live || shouldSearch) entry.searchDue = now + this.interval * (live ? 5 : 1);
    } catch (error) {
      if (!signal.aborted) this.handleError(error, stage, entry, lastUpdate);
    } finally {
      entry.controller = undefined;
    }
  }

  handleError(error, stage, entry, lastUpdate) {
    const now = this.clock.now();
    const status = error?.response?.status;
    const backoff = Math.max(this.interval, Math.min(MAX_BACKOFF, this.interval * 2 ** Math.min(++entry.failures, 10)));
    entry.result = snapshot(EMPTY_OPTIONS, null, lastUpdate, status !== 404);
    entry.searchDue = 0;
    entry.due = now + backoff;
    if (status === 429) {
      const wait = retryAfter(error.response.headers, now);
      this.rateLimitedUntil = now + Math.max(backoff, Number.isFinite(wait) ? wait : 0);
      for (const other of this.entries.values()) {
        if (other.result?.livetracking.available) {
          other.result = snapshot(EMPTY_OPTIONS, null, other.result.livetracking.lastUpdate, true);
          other.searchDue = 0;
        }
      }
      this.warn('rate limit', 'Hermes live tracking was rate limited. Requests will resume after the retry delay.');
    } else if (stage === 'address' && (status === 400 || status === 401 || status === 403)) {
      if (++entry.validationFailures >= 3 || status !== 400) entry.due = Infinity;
      this.warn('address verification', `Hermes live tracking address verification failed (HTTP ${status}). Check the configured recipient postal code.`);
    } else if (status !== 404) {
      const reason = Number.isInteger(status) ? `HTTP ${status}` : 'network error or invalid response';
      this.warn(reason, `Hermes live tracking request failed (${reason}). Retrying with backoff.`);
    }
  }

  warn(key, message) {
    const now = this.clock.now();
    if ((this.lastWarning.get(key) ?? -Infinity) + 600000 <= now) {
      this.lastWarning.set(key, now);
      this.adapter.log.warn(message);
    }
  }

  publish() {
    return this.queueWrites(() => this.publishLiveStates());
  }

  async publishLiveStates() {
    try {
      const data = {};
      for (const barcode of this.retired) {
        if (this.stopped) return;
        for (const channel of LIVE_CHANNELS) {
          if (this.stopped) return;
          await this.adapter.delObjectAsync(`${ROOT}.${barcode}.${channel}`, { recursive: true });
        }
        this.published.delete(barcode);
        this.retired.delete(barcode);
      }
      for (const [barcode, entry] of this.entries) {
        if (this.stopped) return;
        if (!entry.result) continue;
        const result = entry.result;
        const previous = this.published.get(barcode);
        if (result !== previous && !await this.writeShipment(barcode, entry, result, previous)) continue;
        data[barcode] = result;
      }
      for (const barcode of this.retired) delete data[barcode];
      if (this.stopped || (!this.jsonReady && !Object.keys(data).length)) return;
      const json = JSON.stringify(data);
      if (json !== this.json) {
        await this.adapter.setStateAsync(LIVE_JSON, json, true);
        this.json = json;
      }
      this.publicationRetry = undefined;
    } catch {
      this.publicationRetry = this.clock.now() + this.interval;
      this.warn('objects', 'Hermes live tracking could not update ioBroker objects. Retrying.');
    }
  }

  async writeShipment(barcode, entry, result, previous) {
    const current = () => !this.stopped && this.entries.get(barcode) === entry;
    if (!this.jsonReady) {
      await this.createState(LIVE_JSON, 'string', 'json');
      this.jsonReady = true;
    }
    if (!current()) return false;
    const path = `${ROOT}.${barcode}`;
    this.published.set(barcode, null);
    if (!previous) {
      for (const suffix of ['livetrackingOptions', 'livetracking', 'livetracking.currentLocation', 'livetracking.destination']) {
        if (!current()) return false;
        await this.createChannel(path + '.' + suffix, suffix.split('.').pop());
      }
    }
    for (const [field, type] of Object.entries(STATE_TYPES)) {
      if (!current()) return false;
      const keys = field.split('.');
      const value = keys.reduce((object, key) => object?.[key], result);
      if (!previous) await this.createState(`${path}.${field}`, type);
      if (!current()) return false;
      if (value !== keys.reduce((object, key) => object?.[key], previous)) {
        await this.adapter.setStateAsync(`${path}.${field}`, value, true);
      }
    }
    if (!current()) return false;
    this.published.set(barcode, result);
    return true;
  }

  createChannel(id, name) {
    return this.adapter.setObjectNotExistsAsync(id, { type: 'channel', common: { name }, native: {} });
  }

  createState(id, type, role = 'value') {
    return this.adapter.setObjectNotExistsAsync(id, {
      type: 'state',
      common: { name: id.split('.').pop(), type, role: type === 'boolean' ? 'indicator' : role, read: true, write: false },
      native: {},
    });
  }

  stop() {
    this.stopped = true;
    this.timers.clearTimeout(this.timer);
    for (const entry of this.entries.values()) entry.controller?.abort();
  }
}

module.exports = { HermesLiveTracking, selectCandidates };
