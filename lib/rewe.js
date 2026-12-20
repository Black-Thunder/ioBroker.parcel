'use strict';

const axios = require('axios').default;
const { createHash } = require('crypto');

const LINK = 'rewe.trackingLink';
const fields = {
  trackingLink: ['Tracking link or order number', 'string', 'text'],
  status: ['Delivery status', 'string', 'text'],
  timeSlotStart: ['Booked delivery window start', 'string', 'date'],
  timeSlotEnd: ['Booked delivery window end', 'string', 'date'],
  expectedArrivalStart: ['Expected arrival window start', 'string', 'date'],
  expectedArrivalEnd: ['Expected arrival window end', 'string', 'date'],
  eta: ['Estimated arrival', 'string', 'date'],
  delayClass: ['Delay category', 'string', 'text'],
  remainingStops: ['Customers before this delivery', 'number', 'value'],
  showDriver: ['Driver position available', 'boolean', 'indicator'],
  driverLatitude: ['Driver latitude', 'number', 'value.gps.latitude'],
  driverLongitude: ['Driver longitude', 'number', 'value.gps.longitude'],
  finishedOrder: ['Order finished', 'boolean', 'indicator'],
  isBikeTour: ['Delivery by bike', 'boolean', 'indicator'],
  orderValue: ['Order value', 'number', 'value'],
  orderStatusList: ['Order status history', 'string', 'json'],
};

const phases = {
  CREATED: ['Bestellung eingegangen', 'REGISTERED'],
  NOT_FIXED: ['Bestellung noch nicht bestätigt', 'REGISTERED'],
  FIXED: ['Bestellung bestätigt', 'REGISTERED'],
  COMMISSION_STARTED: ['Kommissionierung begonnen', 'IN_PREPARATION'],
  COMMISSIONED: ['Kommissionierung abgeschlossen', 'IN_PREPARATION'],
  LOADED: ['Verladen', 'IN_TRANSIT'],
  STARTED: ['In Zustellung', 'OUT_FOR_DELIVERY'],
  POSTPONED: ['Zustellung verschoben', 'IN_TRANSIT'],
  APPROACHING: ['Fahrer in der Nähe', 'OUT_FOR_DELIVERY'],
  APPROACHING_POSTPONED: ['Fahrer in der Nähe, Zustellung verzögert', 'OUT_FOR_DELIVERY'],
  ARRIVED: ['Fahrer angekommen', 'OUT_FOR_DELIVERY'],
  DELIVERED: ['Zugestellt', 'DELIVERED'],
  CANCELLED: ['Storniert', 'ERROR'],
};

function orderNumber(input) {
  const match = /^(?:https:\/\/wannkommt\.rewe\.de\/)?(B(?:-[A-Z0-9]{3}){3})\/?$/i.exec(input.trim());
  return match ? match[1].toUpperCase() : '';
}

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function parseDelivery(data, number) {
  if (data?.shopOrderId !== number || typeof data.status !== 'string' || !data.status) {
    throw new Error('Invalid REWE response');
  }
  const [status, phase] = Object.prototype.hasOwnProperty.call(phases, data.status)
    ? phases[data.status] : ['Unbekannter Status', 'UNKNOWN'];
  const map = data.mapDetails || {};
  const finishedOrder = map.finishedOrder === true || ['DELIVERED', 'CANCELLED'].includes(data.status);
  const position = map.driverLocation;
  const showDriver = !finishedOrder && map.showDriver === true && map.displayType !== 'HIDDEN' &&
    Number.isFinite(position?.latitude) && Math.abs(position.latitude) <= 90 &&
    Number.isFinite(position.longitude) && Math.abs(position.longitude) <= 180;
  const history = Array.isArray(data.orderStatusList) ? data.orderStatusList
    .filter(entry => typeof entry?.status === 'string')
    .map(entry => ({ status: entry.status, timeStamp: timestamp(entry.timeStamp) })) : [];
  return {
    phase,
    values: {
      status,
      timeSlotStart: timestamp(data.timeSlotStart),
      timeSlotEnd: timestamp(data.timeSlotEnd),
      expectedArrivalStart: timestamp(data.expectedArrivalIntervalStart),
      expectedArrivalEnd: timestamp(data.expectedArrivalIntervalEnd),
      eta: timestamp(data.etaRounded),
      delayClass: data.delayClass == null ? null : String(data.delayClass),
      remainingStops: !finishedOrder && Number.isInteger(data.customersBeforeMe) && data.customersBeforeMe >= 0
        ? data.customersBeforeMe : null,
      showDriver,
      driverLatitude: showDriver ? position.latitude : null,
      driverLongitude: showDriver ? position.longitude : null,
      finishedOrder,
      isBikeTour: typeof map.isBikeTour === 'boolean' ? map.isBikeTour : null,
      orderValue: Number.isFinite(data.orderValue) ? data.orderValue / 100 : null,
      orderStatusList: JSON.stringify(history),
    },
  };
}

class Rewe {
  constructor(adapter, client = axios) {
    this.adapter = adapter;
    this.client = client;
    this.connected = false;
    this.stopped = false;
  }

  async initialize() {
    await this.adapter.setObjectNotExistsAsync('rewe', { type: 'channel', common: { name: 'REWE Lieferservice' }, native: {} });
    for (const [key, [name, type, role]] of Object.entries(fields)) {
      const common = { name, type, role, read: true, write: key === 'trackingLink' };
      if (key === 'orderValue') common.unit = '€';
      await this.adapter.setObjectNotExistsAsync('rewe.' + key, { type: 'state', common, native: {} });
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
  }

  refresh(firstStart = false) {
    if (this.stopped) return Promise.resolve();
    this.pending = true;
    if (!this.running) {
      this.running = Promise.resolve().then(async () => {
        try {
          while (this.pending && !this.stopped) {
            clearTimeout(this.timer);
            this.pending = false;
            await this.update(firstStart);
            firstStart = false;
          }
        } finally {
          this.running = null;
        }
      });
    }
    return this.running;
  }

  async update(firstStart) {
    const a = this.adapter;
    const state = await a.getStateAsync(LINK);
    if (this.stopped) return;
    const input = String(state?.val ?? '').trim();
    if (!input && state?.ack && state.from === 'system.adapter.' + a.namespace && this.shipment?.finishedOrder) return;
    const number = orderNumber(input);
    const zipCode = String(a.config.reweZipCode || '').trim();
    const id = number && 'rewe-' + createHash('sha256').update(number).digest('hex');
    let status = input ? 'Ungültige REWE-Bestellnummer' : '';
    let result;
    let retry = false;
    if (number && !/^\d{5}$/.test(zipCode)) {
      status = 'Bitte fünfstellige Liefer-PLZ in den Einstellungen eintragen';
    } else if (number) {
      this.controller = new AbortController();
      try {
        const { data } = await this.client.post('https://wannkommt.rewe.de/api/delivery/' + number,
          { zipCode }, { timeout: 15000, maxRedirects: 0, signal: this.controller.signal });
        result = parseDelivery(data, number);
        retry = !result.values.finishedOrder;
      } catch (error) {
        const code = error.response?.status;
        if (error.response?.data?.message === 'INVALID_POSTAL_CODE') status = 'Falsche Liefer-PLZ';
        else if ([401, 403].includes(code)) status = 'Verifizierung fehlgeschlagen, Liefer-PLZ prüfen';
        else if (code === 404) status = 'Bestellung nicht gefunden';
        else if (code === 429) status = 'Zu viele Anfragen, später manuell aktualisieren';
        else {
          status = 'Abruf fehlgeschlagen';
          retry = !code || code >= 500 || code === 408;
        }
      }
    }

    const current = async () => {
      const latest = await a.getStateAsync(LINK);
      return !this.stopped && latest?.val === state?.val && latest?.ts === state?.ts;
    };
    if (!await current()) return;
    if (retry) {
      this.timer = setTimeout(() => this.refresh().catch(() => a.log.warn('REWE: Aktualisierung fehlgeschlagen')), 300000);
    }
    this.connected = Boolean(result);
    for (const key of Object.keys(fields)) {
      if (key !== 'trackingLink' && key !== 'status') {
        await a.setStateChangedAsync('rewe.' + key, result?.values[key] ?? null, true);
      }
    }
    if (!await current()) return;
    await a.setStateChangedAsync('rewe.status', result?.values.status ?? status, true);
    if (!await current()) return;
    if (result) {
      const { values } = result;
      this.shipment = {
        id, source: 'REWE', name: 'Lieferung', status: values.status,
        delivery_status: a.delivery_status[result.phase],
        inDelivery: !values.finishedOrder && result.phase === 'OUT_FOR_DELIVERY',
        finishedOrder: values.finishedOrder, remainingStops: values.remainingStops, eta: values.eta,
      };
      if (values.finishedOrder) await a.setStateAsync(LINK, '', true);
    } else if (retry && this.shipment?.id === id) {
      this.shipment = { ...this.shipment, remainingStops: null, eta: null };
    } else {
      this.shipment = null;
    }
    if (this.stopped) return;
    if (!Object.keys(a.sessions).length) {
      a.setState('info.connection', Boolean(this.connected || a.abokisteConnected), true);
    }
    a.publishProviderStates();
    if (result) await a.sendProviderNotifications({ [id]: this.shipment }, firstStart);
  }
}

module.exports = { Rewe, orderNumber, parseDelivery };
