'use strict';

const { JSDOM, VirtualConsole } = require('jsdom');

/**
 * @param {string} html
 * @param {string} scope
 * @param {Pick<ioBroker.Logger, 'debug' | 'warn' | 'error'>} [log]
 */
function createHtmlDom(html, scope, log) {
  if (!log) return new JSDOM(html);

  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => {
    const message = `${scope}: ${error.message}`;
    switch (error.type) {
      case 'css-parsing':
        log.debug(message);
        break;
      case 'not-implemented':
        log.warn(message);
        break;
      default:
        log.error(message);
    }
  });
  return new JSDOM(html, { virtualConsole });
}

module.exports = { createHtmlDom };
