'use strict';

const { createHtmlDom } = require('./htmlDom');

const trackingOrigin = 'https://sendungsverfolgung.biodeliver.de';

/**
 * @param {string} link
 * @returns {URL | null}
 */
function getTrackingUrl(link) {
  try {
    const url = new URL(link);
    const tokens = url.searchParams.getAll('s');
    if (url.origin !== trackingOrigin || url.pathname !== '/' || url.username || url.password ||
        tokens.length !== 1 || !tokens[0].trim()) {
      return null;
    }

    const trackingUrl = new URL(trackingOrigin);
    trackingUrl.searchParams.set('s', tokens[0]);
    return trackingUrl;
  } catch {
    return null;
  }
}

/**
 * @param {string} html
 * @param {Pick<ioBroker.Logger, 'debug' | 'warn' | 'error'>} [log]
 * @returns {{status: string, phase: 'prepared' | 'outForDelivery' | 'delivered' | 'unknown', remainingStops: number | null} | null}
 */
function parseTrackingPage(html, log) {
  const { window } = createHtmlDom(html, 'Abokiste', log);
  try {
    const { document } = window;
    const detailCard = document.querySelector('[data-controller~="tracking-card"]');
    const deliveredHeading = Array.from(detailCard?.querySelectorAll('.card-title') ?? []).some((title) =>
      /\b(?:wurde|ist) (?:erfolgreich )?(?:zugestellt|ausgeliefert)\b/i.test(title.textContent ?? ''),
    );
    if (deliveredHeading || document.querySelector('[data-tracking-overview-show-success-animation-value="true"]')) {
      return { status: 'Zugestellt', phase: 'delivered', remainingStops: null };
    }

    const card = detailCard?.querySelector('[role="progressbar"]')?.closest('.card-body');
    const heading = card?.querySelector('.card-title')?.textContent?.trim();
    if (!card || !heading) return null;

    const progress = Array.from(card.querySelectorAll('[role="progressbar"]'))
      .filter((bar) => Number(bar.getAttribute('aria-valuenow')) > 0);
    const lastStep = progress[progress.length - 1]?.querySelector('.progress-bar')?.textContent?.trim();
    const status = lastStep || heading;
    if (/^(?:zugestellt|geliefert|ausgeliefert)$/i.test(status)) {
      return { status: 'Zugestellt', phase: 'delivered', remainingStops: null };
    }
    if (status === 'In Zustellung' || /\bim Auslieferungsprozess\b/i.test(heading)) {
      const stops = card.querySelector('p.text-muted')?.textContent?.match(/\b(\d+)\s+Stopp/i);
      return { status: 'In Zustellung', phase: 'outForDelivery', remainingStops: stops ? Number(stops[1]) : null };
    }
    return { status, phase: status === 'Bearbeitet' ? 'prepared' : 'unknown', remainingStops: null };
  } finally {
    window.close();
  }
}

module.exports = { getTrackingUrl, parseTrackingPage };
