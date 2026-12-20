// @ts-nocheck
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Rewe, orderNumber, parseDelivery } = require('./lib/rewe');

const number = 'B-123-ABC-456';
const link = 'https://wannkommt.rewe.de/' + number;
const eta = '2026-01-20T13:10:00Z';
const sample = {
  shopOrderId: number, status: 'STARTED', customersBeforeMe: 0, etaRounded: eta,
  orderValue: 4321, address: { street: 'private' },
  mapDetails: { showDriver: true, driverLocation: { latitude: 51, longitude: 8 } },
  orderStatusList: [{ status: 'CREATED', timeStamp: eta, extra: 'private' }],
};

describe('REWE Lieferservice', () => {
  let a, states, requests, messages, response, objects;
  beforeEach(() => {
    const context = { module: {}, require: () => ({ Adapter: class {} }) };
    vm.runInNewContext(fs.readFileSync(require.resolve('./main'), 'utf8') + '\nmodule.exports = Parcel.prototype;', context);
    states = { 'rewe.trackingLink': link };
    requests = [];
    messages = [];
    objects = {};
    response = async () => ({ data: sample });
    a = Object.assign(Object.create(context.module.exports), {
      namespace: 'parcel.0', sessions: {}, alreadySentMessages: {}, log: { debug() {} },
      config: { reweZipCode: '01234', sendToActive: true, sendToInstance: 'telegram.0', sendToUser: 'test' },
      delivery_status: { OUT_FOR_DELIVERY: 40, DELIVERED: 1, ERROR: -1 },
      providerResults: { shipments: [], byId: {}, inDelivery: [], notDelivered: [] },
      setObjectNotExistsAsync: async (id, obj) => { objects[id] = obj.common; },
      getStateAsync: async id => ({ val: states[id], ts: 1, ack: true, from: 'system.adapter.parcel.0' }),
      setStateChangedAsync: async (id, val) => { states[id] = val; },
      setStateAsync: async (id, val) => { states[id] = val; },
      setState: (id, val) => { states[id] = val; },
      sendToAsync: async (id, message) => { messages.push(message.text); },
    });
    a.rewe = new Rewe(a, { post(...args) { requests.push(args); return response(); } });
  });
  afterEach(() => a.rewe.stop());

  it('accepts order numbers and only REWE HTTPS links', () => {
    assert.equal(orderNumber(' ' + number.toLowerCase()), number);
    assert.equal(orderNumber(link + '/'), number);
    for (const invalid of [link.replace('https:', 'http:'), link.replace('.de', '.de.example.org'), link + '?x', 'abc']) {
      assert.equal(orderNumber(invalid), '');
    }
    assert.throws(() => parseDelivery(sample, 'other'));
  });

  it('creates dedicated states, updates aggregates and deduplicates notifications', async () => {
    await a.rewe.initialize();
    assert.equal(Object.keys(objects).length, 17);
    assert.deepEqual(Object.keys(objects).filter(key => objects[key].write), ['rewe.trackingLink']);
    await a.onStateChange('parcel.0.rewe.trackingLink', { val: link, ack: false });
    assert.equal(a.rewe.timer._idleTimeout, 300000);
    assert.equal(requests[0][0], 'https://wannkommt.rewe.de/api/delivery/' + number);
    assert.deepEqual(requests[0][1], { zipCode: '01234' });
    assert.equal(requests[0][2].maxRedirects, 0);
    assert.equal(states['rewe.orderValue'], 43.21);
    assert.equal(states['rewe.driverLatitude'], 51);
    assert.equal(states['rewe.remainingStops'], 0);
    assert.equal(states.inDeliveryCount, 1);
    assert.equal(states.notDeliveredCount, 1);
    assert.ok(!states.allProviderJson.includes(number));
    assert.ok(!JSON.stringify(states).includes('private'));
    assert.match(messages[0], /Kunden vor dir: 0\nAnkunft ca. 14:10 Uhr/);
    response = async () => ({ data: { ...sample, mapDetails: { ...sample.mapDetails, showDriver: false } } });
    await a.rewe.refresh();
    assert.equal(states['rewe.driverLatitude'], null);
    assert.equal(messages.length, 1);
  });

  for (const status of ['CANCELLED', 'DELIVERED']) {
    it('stops polling and retains final status for ' + status, async () => {
      response = async () => ({ data: { ...sample, status } });
      await a.rewe.refresh();
      await a.rewe.refresh();
      assert.equal(requests.length, 1);
      assert.equal(states['rewe.trackingLink'], '');
      assert.equal(states['rewe.finishedOrder'], true);
      assert.equal(states['rewe.driverLongitude'], null);
      assert.equal(states.notDeliveredCount, 0);
      assert.equal(JSON.parse(states.allProviderJson).length, 1);
      assert.equal(a.rewe.timer, undefined);
    });
  }

  it('pauses on a missing or rejected PLZ and clears stale live data on temporary failures', async () => {
    a.config.reweZipCode = '';
    await a.rewe.refresh();
    assert.equal(requests.length, 0);
    a.config.reweZipCode = '01234';
    response = async () => { throw { response: { status: 401 } }; };
    await a.rewe.refresh();
    assert.match(states['rewe.status'], /PLZ/);
    assert.equal(a.rewe.timer, undefined);
    response = async () => ({ data: sample });
    await a.rewe.refresh();
    response = async () => { throw new Error('private'); };
    await a.rewe.refresh();
    assert.equal(states['rewe.driverLatitude'], null);
    assert.equal(states['rewe.remainingStops'], null);
    assert.equal(states.inDeliveryCount, 1);
    assert.equal(messages.length, 1);
  });

  it('discards a late response when the user replaces the order', async () => {
    const next = 'B-999-999-999';
    response = async () => {
      states['rewe.trackingLink'] = next;
      response = async () => ({ data: { ...sample, shopOrderId: next } });
      a.rewe.refresh();
      return { data: { ...sample, status: 'DELIVERED' } };
    };
    await a.rewe.refresh();
    assert.equal(states['rewe.trackingLink'], next);
    assert.equal(states['rewe.status'], 'In Zustellung');
    assert.equal(messages.length, 1);
  });
});
