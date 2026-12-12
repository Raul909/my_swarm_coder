'use strict';

// True when a Playwright browser can be launched here. The two browser smoke tests call this
// first and exit 0 with a SKIP line when it is false, so CI machines without a browser stay green.
// Never downloads anything. CHROMIUM_PATH (used by the smoke scripts) counts as a browser.

const fs = require('fs');

/** @returns {boolean} */
function browserAvailable() {
  if (process.env.CHROMIUM_PATH) return fs.existsSync(process.env.CHROMIUM_PATH);
  try {
    const { chromium } = require('playwright');
    return fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

module.exports = browserAvailable;
