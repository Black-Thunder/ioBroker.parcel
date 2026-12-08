const IDENTIFIERS = {
  dhl: (shipment) => [shipment.sendungsdetails?.sendungsnummern?.sendungsnummer, shipment.id],
  dpd: (shipment) => [shipment.id],
  gls: (shipment) => [shipment.parcelNumber, shipment.trackingReference, shipment.id],
  ups: (shipment) => [shipment.trackingNumber, shipment.id],
  '17t': (shipment) => [shipment.number],
  '17tuser': (shipment) => [shipment.FTrackNo],
};

function normalizeIdentifier(value) {
  if (typeof value === 'string') return value.trim();
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
}

function encodeIdentifier(value) {
  if (/^[A-Za-z0-9_-]+$/.test(value) && !/^(_x_|internal-)/.test(value)) return value;
  return '_x_' + Buffer.from(value).toString('hex');
}

function shipmentKey(provider, shipment) {
  const identifier = IDENTIFIERS[provider](shipment).map(normalizeIdentifier).find(Boolean);
  return identifier ? encodeIdentifier(identifier) : '';
}

function amazonShipmentKey(shipment, order) {
  const trackingNumber = normalizeIdentifier(shipment.detailedState?.trackingId) || normalizeIdentifier(shipment.id);
  if (trackingNumber) return encodeIdentifier(trackingNumber);

  const orderId = normalizeIdentifier(shipment.detailedState?.orderId) || order.get('orderId');
  const shipmentId = normalizeIdentifier(shipment.detailedState?.shipmentId) || order.get('shipmentId') || order.get('orderingShipmentId');
  const packageId = normalizeIdentifier(shipment.detailedState?.packageId) || order.get('packageId');
  const fallback = shipmentId || packageId ? JSON.stringify([orderId, shipmentId, packageId]) : orderId;
  return fallback ? 'internal-' + encodeIdentifier(fallback) : '';
}

/** @param {{keys?: string[], prune?: boolean}} [options] */
async function syncShipmentObjects(adapter, provider, shipments, options = {}) {
  if (!Array.isArray(shipments) || shipments.some((shipment) => !shipment || typeof shipment !== 'object' || Array.isArray(shipment))) return;
  const { keys, prune = true } = options;
  const root = provider + '.shipments';
  const prefix = adapter.namespace + '.' + provider + '.';
  const byKey = new Map();
  for (const [index, shipment] of shipments.entries()) {
    const key = keys ? keys[index] : shipmentKey(provider, shipment);
    if (key && !byKey.has(key)) byKey.set(key, shipment);
  }
  if (byKey.size) {
    await adapter.setObjectNotExistsAsync(root, { type: 'channel', common: { name: 'Shipments' }, native: {} });
    for (const [key, shipment] of byKey) {
      await adapter.json2iob.parse(root + '.' + key, shipment, { forceIndex: true, dontSaveCreatedObjects: true });
    }
  }
  if (!prune || (shipments.length && !byKey.size)) return;

  const { rows } = await adapter.getObjectViewAsync('system', 'channel', { startkey: prefix, endkey: prefix + '\u9999' });
  for (const { id } of rows) {
    if (!id.startsWith(prefix)) continue;
    const path = id.slice(prefix.length);
    const current = /^shipments\.([A-Za-z0-9_-]+)$/.exec(path);
    const legacy = /^sendungen\d+$/.test(path) ||
      ((provider === '17t' || provider === '17tuser') && /^trackinginfo\.(?:accepted|rejected)?\d+$/.test(path));
    if (legacy || (current && !byKey.has(current[1]))) {
      await adapter.delObjectAsync(provider + '.' + path, { recursive: true });
    }
  }
}

module.exports = { amazonShipmentKey, shipmentKey, syncShipmentObjects };
