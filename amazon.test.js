const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const htmlDom = require('./lib/htmlDom');
const { it } = require('mocha');

it('skips Amazon reviews and returns while keeping regular and fallback tracking links', async () => {
  const sandbox = {
    require: (id) => id === './lib/htmlDom' ? htmlDom : id === 'crypto' ? require(id) : { Adapter: class {}, default: {} },
    module: { exports: {} },
    URL,
  };
  const source = fs.readFileSync(require.resolve('./main.js'), 'utf8');
  vm.runInNewContext(source + '\nmodule.exports = Parcel.prototype;', sandbox);
  const adapter = Object.create(sandbox.module.exports);
  adapter.requestClient = async () => ({
    data: `
      <div class="order-card js-order-card">
        <div class="yohtmlc-shipment-level-connections">
          <span class="a-button-inner"><a href="/spr/returns/prep?orderId=1">Retoure</a></span>
          <span class="a-button-inner"><a href="https://www.amazon.de/review/review-your-purchases?asins=ABC">Bewerten</a></span>
          <span class="a-button-inner"><a href="/progress-tracker/package?orderId=2">Paket verfolgen</a></span>
        </div>
      </div>
      <div class="order-card js-order-card">
        <div class="track-package-button"><a href="/progress-tracker/package?orderId=3">Lieferung verfolgen</a></div>
      </div>`,
  });
  const orders = await adapter.getAmazonOrders();
  assert.deepEqual(Array.from(orders, order => order.url), ['/progress-tracker/package?orderId=2', '/progress-tracker/package?orderId=3']);
});
