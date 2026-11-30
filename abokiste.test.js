// @ts-nocheck
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getTrackingUrl, parseTrackingPage } = require('./lib/abokiste');

const link = 'https://sendungsverfolgung.biodeliver.de/?s=example%3D';
const card = (heading, progress, stops = '') => `
  <div data-controller="tracking-card">
    <div class="card-body">
      <h4 class="card-title">${heading}</h4>
      <p class="text-muted">${stops}</p>
      ${progress.map(([label, value]) => `
        <div role="progressbar" aria-valuenow="${value}">
          <div class="progress-bar">${label}</div>
        </div>`).join('')}
    </div>
  </div>`;
const inDelivery = card('Deine Lieferung ist im Auslieferungsprozess', [
  ['Bearbeitet', 100], ['In Zustellung', 25],
], 'Wir haben noch zirka <b>0 Stopp(s)</b> bis wir bei Dir sind.');
const delivered = `
  <div data-controller="tracking-overview" data-tracking-overview-show-success-animation-value="true">
    ${card('Die Lieferung wurde zugestellt', [['Bearbeitet', 100], ['Zugestellt', 100]])}
  </div>`;

describe('Abokiste tracking', () => {
  it('accepts only Biodeliver tracking links with one token', () => {
    assert.equal(getTrackingUrl(link + '&extra=value#map').href, link);
    assert.equal(getTrackingUrl('https://sendungsverfolgung.biodeliver.de/?s=example=').href, link);
    for (const invalid of [
      'http://sendungsverfolgung.biodeliver.de/?s=example',
      'https://sendungsverfolgung.biodeliver.de.example.com/?s=example',
      'https://user@sendungsverfolgung.biodeliver.de/?s=example',
      'https://sendungsverfolgung.biodeliver.de/other?s=example',
      'https://sendungsverfolgung.biodeliver.de/?s=',
      link + '&s=duplicate',
    ]) {
      assert.equal(getTrackingUrl(invalid), null);
    }
  });

  it('reads active progress and distinguishes zero stops from an unavailable count', () => {
    assert.deepEqual(parseTrackingPage(inDelivery), {
      status: 'In Zustellung', phase: 'outForDelivery', remainingStops: 0,
    });
    assert.deepEqual(parseTrackingPage(card('Deine Lieferung wird bearbeitet', [
      ['Bearbeitet', 100], ['In Zustellung', 0],
    ])), { status: 'Bearbeitet', phase: 'prepared', remainingStops: null });
    assert.deepEqual(parseTrackingPage(delivered), {
      status: 'Zugestellt', phase: 'delivered', remainingStops: null,
    });
    assert.equal(parseTrackingPage(card('Deine Lieferung wurde ausgeliefert', [])).phase, 'delivered');
    assert.equal(parseTrackingPage('<h1>Internal Server Error</h1>'), null);
  });

  it('logs stylesheet parsing failures at debug without losing the tracking status', () => {
    const messages = [];
    const log = {
      debug: (message) => messages.push(['debug', message]),
      warn: (message) => messages.push(['warn', message]),
      error: (message) => messages.push(['error', message]),
    };
    const html = '<style>div { invalid; color: red; }</style>' + inDelivery;

    assert.deepEqual(parseTrackingPage(html, log), {
      status: 'In Zustellung', phase: 'outForDelivery', remainingStops: 0,
    });
    assert.deepEqual(messages, [['debug', 'Abokiste: Could not parse CSS stylesheet']]);
  });

  it('polls every five minutes independently, clears delivered links and protects replacements', async () => {
    const states = { 'abokiste.trackingLink': link };
    const requests = [];
    const polls = new Map();
    const clearedLinks = [];
    let linkState = { val: link, ack: false, ts: 1 };
    let html = inDelivery;
    let beforeResponse = async () => {};
    const context = {
      module: { exports: {} },
      setInterval(callback, interval) {
        assert.equal(interval, 300000);
        const timer = {};
        polls.set(timer, callback);
        return timer;
      },
      clearInterval: (timer) => polls.delete(timer),
      require(id) {
        if (id === './lib/abokiste' || id === 'crypto') return require(id);
        return {
          Adapter: class {},
          default: { async get(url, options) {
            requests.push({ url, options });
            const data = html;
            await beforeResponse();
            if (data === null) throw new Error('Request failed for ' + url);
            return { data };
          } },
        };
      },
    };
    const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    vm.runInNewContext(source + '\nmodule.exports = Parcel.prototype;', context);
    const adapter = Object.assign(Object.create(context.module.exports), {
      abokisteStatesReady: true,
      namespace: 'parcel.0',
      config: { interval: 30 },
      sessions: {},
      delivery_status: { UNKNOWN: 5, IN_PREPARATION: 20, OUT_FOR_DELIVERY: 40, DELIVERED: 1 },
      log: { debug: (message) => assert.ok(!message.includes(link)) },
      getStateAsync: async (id) => id === 'abokiste.trackingLink' ? linkState : { val: states[id] },
      setStateAsync: async (id, value, ack) => {
        states[id] = value;
        if (id === 'abokiste.trackingLink') {
          clearedLinks.push(linkState.val);
          linkState = { val: value, ack, ts: linkState.ts + 1, from: 'system.adapter.parcel.0' };
          await adapter.onStateChange('parcel.0.abokiste.trackingLink', linkState);
        }
      },
      setState: (id, value) => { states[id] = value; },
    });
    const updateLink = async (value) => {
      states['abokiste.trackingLink'] = value;
      linkState = { val: value, ack: false, ts: linkState.ts + 1 };
      await adapter.onStateChange('parcel.0.abokiste.trackingLink', linkState);
    };
    const poll = () => {
      assert.equal(polls.size, 1);
      return polls.values().next().value();
    };

    await Promise.all([adapter.updateProvider(), adapter.refreshAbokiste()]);
    const shipment = JSON.parse(states.allProviderJson)[0];
    assert.equal(shipment.status, 'In Zustellung');
    assert.equal(shipment.source, 'Abokiste');
    assert.equal(shipment.remainingStops, 0);
    assert.equal(JSON.parse(states.inDelivery)[0].id, shipment.id);
    assert.equal(states['abokiste.remainingStops'], 0);
    assert.equal(states['info.connection'], true);
    assert.equal(requests[0].options.maxRedirects, 0);
    assert.ok(!states.allProviderJson.includes('example'));

    html = null;
    await adapter.updateProvider();
    assert.equal(requests.length, 1);
    await poll();
    assert.equal(states['abokiste.status'], 'Abruf fehlgeschlagen');
    assert.equal(states['abokiste.remainingStops'], null);
    assert.equal(JSON.parse(states.allProviderJson)[0].id, shipment.id);

    const generalRefresh = Promise.withResolvers();
    const refreshProviders = adapter.refreshProviders.bind(adapter);
    adapter.refreshProviders = async () => {
      await generalRefresh.promise;
      await refreshProviders();
    };
    const pendingGeneralRefresh = adapter.updateProvider();

    html = delivered;
    await poll();
    assert.equal(states['abokiste.trackingLink'], '');
    assert.equal(polls.size, 0);
    assert.equal(JSON.parse(states.allProviderJson)[0].delivery_status, 1);
    assert.equal(states['abokiste.status'], 'Zugestellt');
    assert.equal(states.inDeliveryCount, 0);
    assert.equal(states.notDeliveredCount, 0);
    generalRefresh.resolve();
    await pendingGeneralRefresh;
    assert.equal(JSON.parse(states.allProviderJson)[0].delivery_status, 1);
    await adapter.refreshAbokiste();
    assert.equal(requests.length, 3);
    assert.equal(states['abokiste.status'], 'Zugestellt');

    html = null;
    await updateLink(link + 'next');
    assert.equal(states.allProviderJson, '[]');
    const calls = requests.length;
    await updateLink('');
    assert.equal(states['abokiste.status'], '');
    assert.equal(states['info.connection'], false);
    assert.equal(polls.size, 0);
    assert.equal(requests.length, calls);

    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    beforeResponse = async () => {
      started.resolve();
      await release.promise;
    };
    html = delivered;
    const oldUpdate = updateLink(link);
    await started.promise;
    html = inDelivery;
    const newUpdate = updateLink(link + 'replacement');
    assert.equal(requests.length, calls + 1);
    release.resolve();
    await Promise.all([oldUpdate, newUpdate]);
    const replacement = JSON.parse(states.allProviderJson)[0];
    assert.notEqual(replacement.id, shipment.id);
    assert.equal(replacement.status, 'In Zustellung');
    assert.equal(states['abokiste.trackingLink'], link + 'replacement');
    assert.deepEqual(clearedLinks, [link]);
    assert.equal(requests.length, calls + 2);
    await adapter.onUnload(() => {});
    assert.equal(polls.size, 0);
  });
});
