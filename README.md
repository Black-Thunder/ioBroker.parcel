![Logo](admin/parcel.png)

# ioBroker.parcel

[![NPM version](https://img.shields.io/npm/v/iobroker.parcel.svg)](https://www.npmjs.com/package/iobroker.parcel)
[![Downloads](https://img.shields.io/npm/dm/iobroker.parcel.svg)](https://www.npmjs.com/package/iobroker.parcel)
![Number of Installations](https://iobroker.live/badges/parcel-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/parcel-stable.svg)
[![Dependency Status](https://img.shields.io/david/TA2k/iobroker.parcel.svg)](https://david-dm.org/TA2k/iobroker.parcel)

[![NPM](https://nodei.co/npm/iobroker.parcel.png?downloads=true)](https://nodei.co/npm/iobroker.parcel/)

**Tests:** ![Test and Release](https://github.com/TA2k/ioBroker.parcel/workflows/Test%20and%20Release/badge.svg)

## Parcel tracking adapter for ioBroker

Track parcels from Amazon, DHL, DPD, Hermes, UPS and GLS with your ioBroker smart home. Letter tracking of Deutsche Post is also supported. Notifications can be sent directly via Telegram, Pushover or Signal.

This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers. For more details and for information how to disable the error reporting see [Sentry-Plugin Documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry)! Sentry reporting is used starting with js-controller 3.0.

## Login flow

**DHL:**

- Enter DHL app login
- Receive SMS/email code
- Enter code in instance settings and save

**Amazon:**

- Enter login credentials
- If required, enter an OTP token from your 2FA app before first login

**DPD, GLS, UPS, 17Track User:**

Enter username and password

**17TRACK API:**

Write a tracking number as text to `parcel.0.17t.register` with **ack / acknowledged disabled**.
Keep leading zeros and use one number per write. The adapter logs the request and the API's
acceptance or rejection (including its error code and message). Only an accepted request
is acknowledged by the adapter. API registrations use the account associated with the configured API key.

The read-only state `parcel.0.17t.quotaRemaining` shows the remaining shipment registration
quota returned by `getquota`. It is refreshed during each provider update and after a successful
registration or deletion. API errors preserve the last known value.

Enable **Telegram warning when fewer than 20 17TRACK shipments remain** in the notification
settings to receive a quota alert. This switch defaults to off and is independent of shipment
change notifications. It uses the configured Telegram instances and recipients; other notification
services are ignored. With no recipient specified, Telegram uses its default recipients.
The alert is sent once while the quota is below 20, including when first enabled with low quota.
The sent flag survives adapter restarts and resets once the quota returns to at least 20.

**Telegram notification for parcels and letters**

Enable in instance settings and enter e.g. `telegram.0`

### Shipment state paths

Parcel states use `parcel.0.<provider>.shipments.<shipmentKey>`. The provider is one of
`amazon`, `dhl`, `dpd`, `gls`, `hermes`, `ups`, `17t`, or `17tuser`. The shipment key
is derived from the tracking number and is independent of the order of the shipment list.
Providers can supply an internal identifier for shipments without a tracking number.
Amazon uses a package or shipment identifier when available and replaces that path if a
tracking number appears later. Identifiers containing special characters are encoded in paths.

Update scripts and VIS bindings that use the old numbered shipment paths. After a successful
list refresh, the adapter removes those paths and deletes shipments that are absent from the
new list. The legacy JSON states, including `17t.trackinginfo.json` and
`17tuser.trackinginfo.json`, retain their existing formats. DHL letter advices and the
manually tracked Abokiste delivery keep their own state paths because they have no parcel
tracking number.

### Hermes shipments and live tracking

The state path for a Hermes shipment is `parcel.0.hermes.shipments.<barcode>`, with
regular fields such as `status.parcelStatus` and `forecast.deliveryTimeFrom` directly
under that shipment. The barcode keeps the path stable when Hermes changes its list order.
The adapter removes the old `hermes.sendungenXX` and `hermes.liveTracking` branches on
startup. Update scripts and VIS bindings to use the barcode paths.
`parcel.0.hermes.json` still contains the original shipment list, including records
without a usable barcode.

Sign in with your Hermes app account, enable **Hermes live tracking** in the instance settings,
and enter the five-digit German recipient postal code, including any leading zero.
Live tracking defaults to off and supports one postal code per instance.

The adapter checks live tracking for shipments that Hermes marks as out for delivery.
The live polling interval is separate from the shipment list interval and defaults to
60 seconds, with a minimum of 30 seconds. Once live data is available, the adapter
checks the availability flags every five live polling intervals. It checks them again
on the next eligible poll if live data disappears.

The adapter adds read-only live tracking states to the same barcode channel.

| State | Value |
| --- | --- |
| `livetrackingOptions.livetrackingAvailableLater` | Hermes has announced live tracking |
| `livetrackingOptions.livetrackingAvailableNow` | Hermes currently advertises live tracking |
| `livetrackingOptions.livetrackingCurrentlyUnavailable` | Hermes reports temporary unavailability |
| `livetrackingOptions.livetrackingLaterDate` | Date supplied by Hermes, or `null` |
| `livetracking.available` | The adapter has received usable live data |
| `livetracking.stopsRemaining` | Remaining stops, including `0`, or `null` |
| `livetracking.currentLocation.lat` and `.lng` | Vehicle coordinates or `null` |
| `livetracking.destination.lat` and `.lng` | Destination coordinates or `null` |
| `livetracking.lastUpdate` | Time of the last usable live response in Unix milliseconds, or `null` |
| `livetracking.stale` | A request failed or polling was rate limited, so the latest live data could not be verified |

`parcel.0.hermes.liveTrackingJson` contains the same live values keyed by barcode.
The adapter clears stops and coordinates when live data becomes unavailable. It removes the
live states when the shipment leaves the list of deliveries in progress and retains the
regular states for as long as Hermes still lists the shipment. On restart it clears persisted
live states and rebuilds them from current responses.

Hermes offers live tracking for selected shipments through its undocumented website API.
Availability, response formats and rate limits can change. If address verification fails,
check the configured recipient postal code. Restart the instance after correcting it.

### REWE Lieferservice

Enter the five-digit delivery postal code under **REWE Lieferservice** in the instance
settings. The default is empty. Write the order number (e.g. `B-123-ABC-456`) or the full
`https://wannkommt.rewe.de/B-123-ABC-456` link to `parcel.0.rewe.trackingLink`.
Each instance tracks one order without a REWE login. Tracking starts immediately and
repeats every five minutes independently of the general interval. An empty link or
missing postal code disables requests. After a rejected postal code, unknown order or
rate limit, correct the settings or order and use `refresh` to retry.

The following read-only states are available under `parcel.0.rewe`. Times use ISO 8601
in UTC. Missing measurements are `null`.

- `status` shows the German delivery status or an error. `orderStatusList` contains
  status codes and timestamps as JSON. `finishedOrder` indicates completion.
- `timeSlotStart` and `timeSlotEnd` are the booked window. `expectedArrivalStart`,
  `expectedArrivalEnd` and `eta` show the current forecast. `delayClass` is REWE's delay category.
- `remainingStops` counts customers ahead of you, including a possible value of zero.
- `isBikeTour` indicates bicycle delivery. `showDriver` indicates whether REWE has
  shared a position. Only then are `driverLatitude` and `driverLongitude` populated.
- `orderValue` is the order total in euros. Restrict access to sensitive states,
  including the tracking link and coordinates. The adapter does not store the delivery address.

REWE appears in the shared shipment lists. Status change notifications include the
customer count and estimated arrival in Berlin time when available. A temporary fetch
error clears the detail states and keeps the last shipment in the lists without live data.
Delivery or cancellation stops polling and clears the link. The final result remains
visible until a new order, an explicit clear or an adapter restart.

### Abokiste (Biodeliver)

Paste the full `https://sendungsverfolgung.biodeliver.de/?s=…` link into
`parcel.0.abokiste.trackingLink` in ioBroker Objects. The adapter updates the shipment
immediately and then every five minutes, independently of the instance's polling interval.
Abokiste tracking works without an account on another provider.

- `parcel.0.abokiste.status` shows the delivery status or a fetch error.
- `parcel.0.abokiste.remainingStops` shows the approximate number of stops if Biodeliver
  reports it, or `null` if the count is unavailable.
- The shipment appears in `allProviderJson` and in `inDelivery` while it is out for
  delivery. During a fetch error the lists retain the last known shipment until the next
  successful refresh, with the stop count cleared.

After delivery the adapter clears the link and stops polling. The running instance keeps
the final status visible until another delivery is entered or the link state is explicitly
cleared by the user. Each instance tracks one Abokiste link at a time.

## Vis

**Show parcels in a Vis table**

Datapoint for all parcels:
`parcel.0.allProviderJson`

Datapoint for parcels in delivery:
`parcel.0.inDelivery`

**Widget: json table**

Instructions:
https://www.smarthome-tricks.de/software-iobroker/iobroker-vis-json-table-widget-teil-1-basics/

**Display DHL letter tracking in Vis**

Assign the datapoint `parcel.0.dhl.briefe....image` to a "String img src" element as object ID.

## Discussion and questions

<https://forum.iobroker.net/topic/51795/test-adapter-parcel-paketverfolgung-dhl-v0-0-1>

## Changelog
### 0.3.4 (2026-12-23)
- DHL: Login guide updated, the dhllogin URL is now copied from the Network tab
- 17TRACK: Fix fetching all registered shipments and handle repeated pages
- 17TRACK: Report registration results and validate tracking input
- 17TRACK: Add remaining quota state and optional Telegram alert
- 17TRACK: Fix delivered status mapping and active shipment counts
- Dependencies updated

### 0.3.3 (2026-07-18)
- Fix GLS states

### 0.3.2 (2026-07-08)
- Fix for DPD
- Fix for GLS

### 0.3.1 (2026-07-07)

- DHL: New login via browser code (dhllogin://)
- Amazon: Login fix and captcha detection with note

### 0.3.0 (2026-04-05)

- DHL: New login via browser code (dhllogin://)
- Amazon: Login fix and captcha detection with note

### 0.2.10 (2025-01-15)

- add alternative way for dhl login
- move dhl connections error to info level

### 0.2.8 (2024-10-18)

- fix amazon login

### 0.0.30

- Fix hermes login

### 0.0.25

- Fix amazon UI parsing

### 0.0.19

- Fix GLS Parcel

### 0.0.18

- Fix UPS/GLS Login

### 0.0.1

- (TA2k) initial release

## License

MIT License

Copyright (c) 2022-2026 TA2k <tombox2020@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
