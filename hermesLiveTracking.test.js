const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const axios = require('axios').default;
const Json2iob = require('json2iob');
const sinon = require('sinon');
const { afterEach, describe, it } = require('mocha');
const { HermesLiveTracking, selectCandidates } = require('./lib/hermesLiveTracking');

const ROOT = 'hermes.shipments';
const LIVE_JSON = 'hermes.liveTrackingJson';
const FIRST = 'H000000000000001';
const SECOND = 'H000000000000002';
const THIRD = 'H000000000000003';
const MINUTE = 60000;

function shipment(barcode, parcelStatus = 'ZUSTELLTOUR', metaInformation = {}) {
  return { barcode, status: { parcelStatus }, metaInformation: { delivered: false, ...metaInformation } };
}

/** @param {Record<string, boolean | string>} [flags] */
function search(barcode, flags = { livetrackingAvailableNow: true }, parcelAttributes = {}) {
  return { data: [{ barcode, livetrackingOptions: flags, parcelAttributes }] };
}

function address(stopsRemaining = 2) {
  return { data: {
    firstName: 'Synthetic fixture',
    zipCode: '01234',
    livetracking: { stopsRemaining, currentLocation: { lat: 1, lng: 2 }, destination: { lat: 3, lng: 4 } },
  } };
}

function httpError(status, headers = {}) {
  return Object.assign(new Error('private request details'), { response: { status, headers } });
}

function fixture(config = {}, { mockClient = true } = {}) {
  const timer = sinon.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  const states = new Map();
  const objects = new Map();
  const warnings = [];
  const adapter = {
    namespace: 'parcel.0',
    config: { hermesLiveTrackingActive: true, hermesLiveTrackingZipCode: '01234', ...config },
    log: { warn: (warning) => warnings.push(warning), debug() {}, error(error) { throw error; } },
    getObjectAsync: async (id) => objects.get(id),
    getObjectViewAsync: async (_design, type, { startkey, endkey }) => ({
      rows: [...objects.entries()].filter(([, object]) => object.type === type)
        .map(([path]) => ({ id: 'parcel.0.' + path }))
        .filter(({ id }) => id >= startkey && id <= endkey),
    }),
    extendObjectAsync: async (id, object) => { objects.set(id, object); },
    setObjectNotExistsAsync: async (id, object) => { if (!objects.has(id)) objects.set(id, object); },
    setStateAsync: async (id, value, ack) => {
      assert.equal(ack, true);
      assert.equal(objects.get(id)?.common.write, false);
      states.set(id, value);
    },
    delObjectAsync: async (id, options) => {
      assert.equal(options.recursive, true);
      for (const map of [states, objects]) {
        for (const key of map.keys()) if (key === id || key.startsWith(id + '.')) map.delete(key);
      }
    },
  };
  Object.assign(adapter, { json2iob: new Json2iob(adapter) });
  const get = sinon.stub();
  const tracker = new HermesLiveTracking(adapter, mockClient ? { client: { get } } : {});
  const json = () => JSON.parse(states.get(LIVE_JSON));
  const value = (barcode, field) => states.get(`${ROOT}.${barcode}.livetracking.${field}`);
  return { timer, adapter, get, tracker, json, value, warnings, states, objects };
}

describe('Hermes live tracking', () => {
  let context;

  afterEach(() => {
    context?.tracker.stop();
    sinon.restore();
    context?.timer.restore();
  });

  it('selects unique, valid barcodes in delivery and excludes delivered shipments and returns', () => {
    assert.deepEqual([...selectCandidates([
      shipment(FIRST), shipment(FIRST), shipment(SECOND, 'AVISE'),
      shipment(SECOND, 'ZUSTELLTOUR', { delivered: true }), shipment(THIRD, 'ZUSTELLTOUR', { retoure: true }),
      shipment('../badpath'), shipment('undefined'), shipment(12345678), shipment(''), { barcode: SECOND }, null,
    ])], [FIRST]);
  });

  it('migrates the old branches and clears persisted live data while tracking is disabled', async () => {
    context = fixture({ hermesLiveTrackingActive: false });
    const { tracker, timer, objects, states, get } = context;
    const regular = `${ROOT}.${FIRST}.status.parcelStatus`;
    const live = `${ROOT}.${FIRST}.livetracking`;
    for (const channel of ['hermes.sendungen01', 'hermes.sendungen103', 'hermes.liveTracking', ROOT, `${ROOT}.${FIRST}`, live]) {
      objects.set(channel, { type: 'channel' });
    }
    objects.set(LIVE_JSON, { type: 'state' });
    states.set(LIVE_JSON, 'previous session');
    states.set(live + '.stopsRemaining', 2);
    states.set('hermes.sendungen01.id', 'obsolete');
    states.set('gls.sendungen01.id', 'unrelated');
    states.set('hermes.json', 'regular list');
    states.set(regular, 'AVISE');
    await tracker.initialize();
    await tracker.syncShipments([shipment(FIRST, 'UNTERWEGS'), shipment(SECOND, 'AVISE'), shipment('../badpath')]);
    await timer.tickAsync(MINUTE);
    assert.equal(get.callCount, 0);
    assert.equal(states.has(LIVE_JSON), false);
    assert.equal(states.has(live + '.stopsRemaining'), false);
    assert.equal(states.has('hermes.sendungen01.id'), false);
    assert.equal(objects.has('hermes.sendungen103'), false);
    assert.equal(objects.has('hermes.liveTracking'), false);
    assert.equal(states.get('hermes.json'), 'regular list');
    assert.equal(states.get('gls.sendungen01.id'), 'unrelated');
    assert.equal(states.get(regular), 'UNTERWEGS');
    assert.equal(states.get(`${ROOT}.${SECOND}.status.parcelStatus`), 'AVISE');
    assert.equal([...objects.keys()].some((key) => key.includes('badpath')), false);
    assert.equal(timer.countTimers(), 0);
  });

  for (const zip of ['', '1234', '123456', '12-34', 12345]) {
    it(`warns once and skips requests for invalid postal code ${JSON.stringify(zip)}`, async () => {
      context = fixture({ hermesLiveTrackingZipCode: zip });
      const { tracker, timer, get, warnings } = context;
      await tracker.initialize();
      tracker.setShipments([shipment(FIRST)]);
      tracker.setShipments([shipment(SECOND)]);
      await timer.tickAsync(MINUTE);
      assert.equal(get.callCount, 0);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /five-digit recipient postal code/);
    });
  }

  it('starts on demand, rechecks pending availability, and publishes 0 stops and both positions', async () => {
    context = fixture({ hermesLiveTrackingInterval: 1 }, { mockClient: false });
    const { tracker, timer, get, json, value, objects } = context;
    const makeClient = axios.create.bind(axios);
    const create = sinon.stub(axios, 'create').callsFake((options) => {
      const client = makeClient(options);
      client.get = get;
      return client;
    });
    const searchRequest = get.withArgs('/shipments/search/' + FIRST);
    searchRequest.onFirstCall().resolves(search(FIRST, { livetrackingAvailableLater: true, livetrackingLaterDate: '2026-01-01' }));
    searchRequest.resolves(search(FIRST));
    get.withArgs('/address/' + FIRST).resolves(address(0));
    await tracker.initialize();
    const clientOptions = create.firstCall.args[0];
    assert.ok(clientOptions);
    assert.equal(clientOptions.baseURL, 'https://api.my-deliveries.de/tnt/v2');
    assert.equal(clientOptions.httpsAgent.options.rejectUnauthorized, true);
    assert.equal(clientOptions.maxRedirects, 0);
    assert.equal(clientOptions.timeout, 10000);
    assert.deepEqual(clientOptions.headers, {
      Accept: 'application/json',
      'X-Language': 'de',
      Origin: 'https://www.myhermes.de',
      Referer: 'https://www.myhermes.de/',
    });
    tracker.setShipments([]);
    await timer.tickAsync(MINUTE);
    assert.equal(get.callCount, 0);

    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    assert.equal(get.callCount, 1);
    assert.equal(get.firstCall.args[1].headers, undefined);
    assert.equal(json()[FIRST].livetrackingOptions.livetrackingAvailableLater, true);
    assert.equal(json()[FIRST].livetrackingOptions.livetrackingLaterDate, '2026-01-01');
    assert.equal(value(FIRST, 'available'), false);

    await timer.tickAsync(29999);
    assert.equal(get.callCount, 1);
    await timer.tickAsync(1);
    assert.equal(get.callCount, 3);
    assert.deepEqual(get.lastCall.args[1].headers, { 'X-ZipCode': '01234' });
    assert.equal(value(FIRST, 'stopsRemaining'), 0);
    assert.equal(objects.get(`${ROOT}.${FIRST}.livetracking.stopsRemaining`).common.type, 'number');
    assert.equal(value(FIRST, 'currentLocation.lat'), 1);
    assert.equal(value(FIRST, 'destination.lng'), 4);
    assert.equal(json()[FIRST].livetracking.lastUpdate, Date.now());
    assert.equal(json()[FIRST].livetracking.available, true);
    assert.doesNotMatch(JSON.stringify(json()), /01234|Synthetic fixture/);

    await timer.tickAsync(30000);
    assert.equal(searchRequest.callCount, 2);
    assert.equal(get.callCount, 4);
  });

  it('clears live values when address data disappears and bypasses the address while temporarily unavailable', async () => {
    context = fixture();
    const { tracker, timer, get, json, value } = context;
    get.withArgs('/shipments/search/' + FIRST).onFirstCall().resolves(search(FIRST));
    get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST, { livetrackingCurrentlyUnavailable: true }));
    get.withArgs('/address/' + FIRST).onFirstCall().resolves(address());
    get.withArgs('/address/' + FIRST).resolves({ data: {} });
    await tracker.initialize();
    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    const lastUpdate = value(FIRST, 'lastUpdate');
    await timer.tickAsync(MINUTE);
    assert.equal(value(FIRST, 'available'), false);
    assert.equal(value(FIRST, 'stopsRemaining'), null);
    assert.equal(value(FIRST, 'currentLocation.lat'), null);
    assert.equal(value(FIRST, 'destination.lng'), null);
    assert.equal(value(FIRST, 'lastUpdate'), lastUpdate);
    await timer.tickAsync(MINUTE);
    assert.equal(get.withArgs('/address/' + FIRST).callCount, 2);
    assert.equal(json()[FIRST].livetrackingOptions.livetrackingCurrentlyUnavailable, true);
  });

  it('keeps independently valid values and rejects invalid stops, partial coordinates and out-of-range coordinates', async () => {
    context = fixture();
    const { tracker, timer, get, value } = context;
    get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST));
    const requests = get.withArgs('/address/' + FIRST);
    requests.onFirstCall().resolves({ data: { livetracking: { stopsRemaining: -3, currentLocation: { lat: 9 }, destination: { lat: 0, lng: 0 } } } });
    requests.resolves({ data: { livetracking: { stopsRemaining: 3, currentLocation: { lat: 91, lng: 181 } } } });
    await tracker.initialize();
    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    assert.equal(value(FIRST, 'available'), true);
    assert.equal(value(FIRST, 'stopsRemaining'), null);
    assert.equal(value(FIRST, 'currentLocation.lat'), null);
    assert.equal(value(FIRST, 'destination.lat'), 0);
    await timer.tickAsync(MINUTE);
    assert.equal(value(FIRST, 'stopsRemaining'), 3);
    assert.equal(value(FIRST, 'currentLocation.lng'), null);
    assert.equal(value(FIRST, 'destination.lat'), null);
  });

  it('keeps shipments aligned by barcode through reordering, additions, delivery and removal', async () => {
    context = fixture();
    const { tracker, timer, get, value, json, states, objects } = context;
    for (const [barcode, stops] of Object.entries({ [FIRST]: 1, [SECOND]: 2, [THIRD]: 3 })) {
      get.withArgs('/shipments/search/' + barcode).resolves(search(barcode));
      get.withArgs('/address/' + barcode).resolves(address(stops));
    }
    await tracker.initialize();
    await tracker.syncShipments([{ ...shipment(FIRST), forecast: { deliveryTimeFrom: '11:00' } }, shipment(SECOND)]);
    await timer.tickAsync(0);
    await tracker.syncShipments([shipment(SECOND), {
      ...shipment(FIRST),
      forecast: { deliveryTimeFrom: '12:00' },
      livetracking: { stopsRemaining: 99 },
    }]);
    await timer.tickAsync(0);
    assert.equal(get.callCount, 4);
    assert.equal(value(FIRST, 'stopsRemaining'), 1);
    assert.equal(states.get(`${ROOT}.${FIRST}.forecast.deliveryTimeFrom`), '12:00');
    assert.equal(value(SECOND, 'stopsRemaining'), 2);
    await tracker.syncShipments([shipment(SECOND), shipment(THIRD), shipment(FIRST, 'ZUGESTELLT')]);
    await timer.tickAsync(0);
    assert.equal(get.callCount, 6);
    assert.equal(value(FIRST, 'stopsRemaining'), undefined);
    assert.equal(states.get(`${ROOT}.${FIRST}.status.parcelStatus`), 'ZUGESTELLT');
    assert.equal(objects.has(`${ROOT}.${FIRST}`), true);
    assert.equal(value(THIRD, 'stopsRemaining'), 3);
    assert.deepEqual(Object.keys(json()).sort(), [SECOND, THIRD]);
    await tracker.syncShipments([]);
    await timer.tickAsync(5 * MINUTE);
    assert.equal(get.callCount, 6);
    assert.deepEqual(json(), {});
    assert.equal([...objects.keys()].some((key) => key.startsWith(ROOT + '.')), false);
    assert.equal(timer.countTimers(), 0);
  });

  it('stops polling when the public API confirms delivery before the app list changes', async () => {
    context = fixture();
    const { tracker, timer, get, value } = context;
    get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST, { livetrackingAvailableNow: true }, { delivered: true }));
    await tracker.initialize();
    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(5 * MINUTE);
    assert.equal(get.callCount, 1);
    assert.equal(value(FIRST, 'available'), false);
    assert.equal(value(FIRST, 'stopsRemaining'), null);
  });

  it('repairs both the individual states and JSON after a partial write fails', async () => {
    context = fixture();
    const { tracker, timer, adapter, get, json, value } = context;
    get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST));
    const requests = get.withArgs('/address/' + FIRST);
    requests.onFirstCall().resolves(address(1));
    requests.onSecondCall().resolves(address(2));
    requests.resolves(address(1));
    await tracker.initialize();
    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    const save = adapter.setStateAsync.bind(adapter);
    const write = sinon.stub(adapter, 'setStateAsync').callsFake(save);
    write.withArgs(`${ROOT}.${FIRST}.livetracking.lastUpdate`).onFirstCall().rejects();
    await timer.tickAsync(MINUTE);
    assert.equal(value(FIRST, 'stopsRemaining'), 2);
    assert.equal(json()[FIRST].livetracking.stopsRemaining, 1);
    await timer.tickAsync(MINUTE);
    assert.equal(value(FIRST, 'stopsRemaining'), 1);
    assert.equal(json()[FIRST].livetracking.stopsRemaining, 1);
    assert.equal(json()[FIRST].livetracking.lastUpdate, value(FIRST, 'lastUpdate'));
  });

  it('stops writing ioBroker states if unload begins during an in-flight write', async () => {
    context = fixture();
    const { tracker, timer, adapter, get, states } = context;
    get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST));
    get.withArgs('/address/' + FIRST).resolves(address());
    const write = sinon.promise();
    const setState = sinon.stub(adapter, 'setStateAsync').callsFake(async () => { await write; });
    await tracker.initialize();
    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    assert.equal(setState.callCount, 1);
    tracker.stop();
    write.resolve(undefined);
    await timer.tickAsync(MINUTE);
    assert.equal(setState.callCount, 1);
    assert.equal(states.size, 0);
    assert.equal(timer.countTimers(), 0);
  });

  it('treats an empty search as unavailable and backs off after malformed responses and timeouts', async () => {
    context = fixture();
    const { tracker, timer, get, value, warnings } = context;
    get.onCall(0).resolves({ data: [] });
    get.onCall(1).resolves({ data: {} });
    get.onCall(2).rejects(Object.assign(new Error('private request details'), { code: 'ECONNABORTED' }));
    get.onCall(3).resolves(search(FIRST));
    get.onCall(4).resolves(address());
    await tracker.initialize();
    tracker.setShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    assert.equal(value(FIRST, 'stale'), false);
    await timer.tickAsync(MINUTE);
    assert.equal(value(FIRST, 'stale'), true);
    await timer.tickAsync(2 * MINUTE - 1);
    assert.equal(get.callCount, 2);
    await timer.tickAsync(1);
    assert.equal(get.callCount, 3);
    await timer.tickAsync(4 * MINUTE);
    assert.equal(value(FIRST, 'stopsRemaining'), 2);
    assert.equal(value(FIRST, 'stale'), false);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /private request details/);
  });

  for (const status of [400, 401, 403, 404, 503]) {
    it(`handles HTTP ${status} without a tight retry loop`, async () => {
      context = fixture();
      const { tracker, timer, get, value, warnings } = context;
      get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST));
      const request = get.withArgs('/address/' + FIRST).rejects(httpError(status));
      await tracker.initialize();
      tracker.setShipments([shipment(FIRST)]);
      await timer.tickAsync(MINUTE);
      assert.equal(request.callCount, 1);
      assert.equal(value(FIRST, 'available'), false);
      assert.equal(value(FIRST, 'stale'), status !== 404);
      await timer.tickAsync(10 * MINUTE);
      assert.equal(request.callCount, status === 401 || status === 403 ? 1 : 3);
      assert.ok(warnings.length <= 1);
      if (status === 400) assert.match(warnings[0], /Check the configured recipient postal code/);
    });
  }

  for (const header of ['240', new Date(Date.UTC(2026, 0, 1) + 4 * MINUTE).toUTCString()]) {
    it(`applies HTTP 429 Retry-After ${header} to all shipments`, async () => {
      context = fixture();
      const { tracker, timer, get, value } = context;
      get.withArgs('/shipments/search/' + FIRST).onFirstCall().rejects(httpError(429, { 'retry-after': header }));
      get.withArgs('/shipments/search/' + FIRST).resolves(search(FIRST));
      get.withArgs('/shipments/search/' + SECOND).resolves(search(SECOND));
      get.withArgs('/address/' + FIRST).resolves(address());
      get.withArgs('/address/' + SECOND).resolves(address());
      await tracker.initialize();
      tracker.setShipments([shipment(FIRST), shipment(SECOND)]);
      await timer.tickAsync(4 * MINUTE - 1);
      assert.equal(get.callCount, 1);
      assert.equal(value(FIRST, 'stale'), true);
      await timer.tickAsync(1);
      assert.equal(get.callCount, 5);
      assert.equal(value(SECOND, 'available'), true);
    });
  }

  it('serializes polls, aborts removed shipments, and cancels in-flight requests on stop', async () => {
    context = fixture();
    const { tracker, timer, get, value, objects, states } = context;
    const firstRequest = sinon.promise();
    const secondRequest = sinon.promise();
    get.withArgs('/shipments/search/' + FIRST).returns(firstRequest);
    get.withArgs('/shipments/search/' + SECOND).returns(secondRequest);
    await tracker.initialize();
    await tracker.syncShipments([shipment(FIRST)]);
    await timer.tickAsync(0);
    await tracker.syncShipments([shipment(SECOND)]);
    await tracker.run();
    await timer.tickAsync(MINUTE);
    assert.equal(get.callCount, 1);
    assert.equal(get.firstCall.args[1].signal.aborted, true);
    firstRequest.resolve(search(FIRST));
    await timer.tickAsync(0);
    assert.equal(get.callCount, 2);
    assert.equal(value(FIRST, 'stopsRemaining'), undefined);
    assert.equal(objects.has(`${ROOT}.${FIRST}`), false);
    tracker.stop();
    assert.equal(get.lastCall.args[1].signal.aborted, true);
    secondRequest.resolve(search(SECOND));
    await timer.tickAsync(MINUTE);
    assert.equal(states.has(LIVE_JSON), false);
    assert.equal(value(SECOND, 'stopsRemaining'), undefined);
    assert.equal(timer.countTimers(), 0);
  });
});

describe('Hermes live tracking and the regular adapter refresh', () => {
  it('reconciles legal shipment lists and keeps previous live candidates after malformed or failed refreshes', async () => {
    const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    const sandbox = {
      require: (id) => id === 'crypto' ? require(id) : { Adapter: class {}, default: {} },
      module: { exports: {} },
    };
    vm.runInNewContext(source + '\nmodule.exports = Parcel.prototype;', sandbox);
    const adapter = Object.create(sandbox.module.exports);
    const syncShipments = sinon.stub().resolves();
    const requestClient = sinon.stub();
    requestClient.onCall(0).resolves({ data: JSON.stringify([{ ...shipment(FIRST), externalId: 'app-id' }]) });
    requestClient.onCall(1).resolves({ data: { incomplete: true } });
    requestClient.onCall(2).rejects({ code: 'ETIMEDOUT' });
    requestClient.onCall(3).resolves({ data: [] });
    Object.assign(adapter, {
      sessions: { hermes: {} },
      ignoredPath: [],
      requestClient,
      hermesLiveTracking: { syncShipments },
      log: { debug() {}, info() {}, warn() {} },
      json2iob: { parse() {} },
      cleanupProvider: sinon.stub().resolves(),
      mergeProviderJson() {},
      publishProviderStates() {},
      setState: sinon.spy(),
    });
    for (let count = 0; count < 4; count++) await adapter.refreshProviders();
    assert.equal(syncShipments.callCount, 2);
    assert.equal(syncShipments.firstCall.args[0][0].barcode, FIRST);
    assert.equal(syncShipments.firstCall.args[0][0].id, 'app-id');
    assert.equal(syncShipments.lastCall.args[0].length, 0);
    assert.equal(adapter.cleanupProvider.callCount, 0);
    assert.equal(adapter.setState.callCount, 2);
    assert.equal(adapter.setState.lastCall.args[0], 'hermes.json');
    assert.equal(adapter.setState.lastCall.args[1], '{"sendungen":[]}');
  });
});
