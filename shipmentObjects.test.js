const assert = require('node:assert/strict');
const Json2iob = require('json2iob');
const { describe, it } = require('mocha');
const { amazonShipmentKey, shipmentKey, syncShipmentObjects } = require('./lib/shipmentObjects');

describe('Barcode-keyed parcel states', () => {
  it('uses the tracking number from each provider and preserves leading zeroes', () => {
    const fixtures = {
      dhl: { id: 'alternate', sendungsdetails: { sendungsnummern: { sendungsnummer: '00123' } } },
      dpd: { id: '00123' },
      gls: { parcelNumber: '00123', trackingReference: 'alternate', id: 'internal' },
      ups: { trackingNumber: '00123', id: 'alternate' },
      '17t': { number: '00123' },
      '17tuser': { FTrackNo: '00123' },
    };
    for (const [provider, shipment] of Object.entries(fixtures)) assert.equal(shipmentKey(provider, shipment), '00123');
    assert.equal(shipmentKey('gls', { trackingReference: 'reference' }), 'reference');
    assert.equal(shipmentKey('17tuser', { FTrackNo: Number.MAX_SAFE_INTEGER + 2 }), '');
    assert.notEqual(shipmentKey('17t', { number: 'TEST.123' }), shipmentKey('17t', { number: 'TEST_123' }));
    assert.notEqual(shipmentKey('17t', { number: '_x_2e' }), shipmentKey('17t', { number: '.' }));
  });

  it('keeps split Amazon shipments separate when they have only internal IDs', () => {
    const first = new URLSearchParams('orderId=order&shipmentId=shipment&packageId=1');
    const second = new URLSearchParams('orderId=order&shipmentId=shipment&packageId=2');
    assert.notEqual(amazonShipmentKey({}, first), amazonShipmentKey({}, second));
    assert.equal(amazonShipmentKey({}, new URLSearchParams('shipmentId=shipment&ref=test&packageId=1&orderId=order')), amazonShipmentKey({}, first));
    assert.equal(amazonShipmentKey({ id: '00123' }, first), '00123');
    assert.equal(amazonShipmentKey({ detailedState: { trackingId: 'DE1234' } }, first), 'DE1234');
  });

  it('migrates only shipment branches, retains paths on reorder and prunes missing shipments', async () => {
    const objects = new Map([
      ['17t.trackinginfo.json', { type: 'state' }],
      ['17t.trackinginfo.accepted01', { type: 'channel' }],
      ['17t.trackinginfo.rejected01', { type: 'channel' }],
      ['17t.trackList', { type: 'state' }],
      ['dhl.briefe.advices01', { type: 'channel' }],
    ]);
    const states = new Map();
    const adapter = {
      namespace: 'parcel.0',
      log: { debug() {}, error(error) { throw error; } },
      getObjectViewAsync: async (_design, type, range) => ({
        rows: [...objects.entries()].filter(([, object]) => object.type === type).map(([id]) => ({ id: 'parcel.0.' + id }))
          .filter(({ id }) => id >= range.startkey && id <= range.endkey),
      }),
      setObjectNotExistsAsync: async (id, object) => { if (!objects.has(id)) objects.set(id, object); },
      extendObjectAsync: async (id, object) => { objects.set(id, object); },
      setStateAsync: async (id, value) => { states.set(id, value); },
      delObjectAsync: async (root) => {
        for (const map of [objects, states]) {
          for (const id of map.keys()) if (id === root || id.startsWith(root + '.')) map.delete(id);
        }
      },
    };
    Object.assign(adapter, { json2iob: new Json2iob(adapter) });
    const first = { number: '00123', track: { z0: { z: 'First' } } };
    const second = { number: '00456', track: { z0: { z: 'Second' } } };
    await syncShipmentObjects(adapter, '17t', [first, second]);
    assert.equal(objects.has('17t.trackinginfo.accepted01'), false);
    assert.equal(objects.has('17t.trackinginfo.rejected01'), false);
    assert.equal(objects.has('17t.trackinginfo.json'), true);
    assert.equal(objects.has('17t.trackList'), true);
    assert.equal(objects.has('dhl.briefe.advices01'), true);
    await syncShipmentObjects(adapter, '17t', [second, first]);
    assert.equal(states.get('17t.shipments.00123.track.z0.z'), 'First');
    assert.equal(states.get('17t.shipments.00456.track.z0.z'), 'Second');
    await syncShipmentObjects(adapter, '17t', [second], { prune: false });
    await syncShipmentObjects(adapter, '17t', [null]);
    assert.equal(objects.has('17t.shipments.00123'), true);
    await syncShipmentObjects(adapter, '17t', [second]);
    assert.equal(states.has('17t.shipments.00123.track.z0.z'), false);
    assert.equal(states.get('17t.shipments.00456.track.z0.z'), 'Second');
  });
});
