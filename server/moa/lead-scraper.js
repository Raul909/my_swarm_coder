const https = require('https');
const http = require('http');
const zlib = require('zlib');
const dns = require('dns');
const net = require('net');
const logger = require('../logger');

const CACHE_TTL = 5 * 60 * 1000;
const BROWSER_IDLE_MS = 3 * 60 * 1000;
const MAX_REDIRECTS = 5;

// ── Where the scraper may go (V-31) ──────────────────────────────────────────
// The address comes from a model or a search result, and a page can redirect anywhere, so every
// hop is checked: only http(s), and never this computer, a private network or a link-local
// address (cloud metadata lives at 169.254.169.254). Names are checked again when they are
// resolved, so a name that points inside is refused before any connection is made.
const PRIVATE = new net.BlockList();
for (const [net4, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) PRIVATE.addSubnet(net4, bits, 'ipv4');
for (const [net6, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) PRIVATE.addSubnet(net6, bits, 'ipv6');

/** @param {string} address an IP address, as text */
function isPrivateAddress(address) {
  const a = String(address).replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(a);
  if (!family) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a); // an IPv4 address written as IPv6
  if (mapped) return PRIVATE.check(mapped[1], 'ipv4');
  return PRIVATE.check(a, family === 4 ? 'ipv4' : 'ipv6');
}

/** @param {string} hostname as URL.hostname gives it (IPv6 in brackets) */
function isPrivateHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  return isPrivateAddress(h);
}

/** dns.lookup that refuses an answer inside a private range, for http(s).get({ lookup }). */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const answers = Array.isArray(address) ? address : [{ address, family }];
    if (answers.some((x) => isPrivateAddress(x.address))) {
      return callback(Object.assign(new Error(`blocked: ${hostname} points to a private address`), { code: 'EBLOCKED' }));
    }
    return callback(null, address, family);
  });
}

const STEALTH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Sec-Ch-Ua': '"Not_A Brand";v="8", "Chromium";v="120"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"macOS"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};

class LeadScraper {
  // The browser used to launch in this constructor — at server boot, whether or not any
  // research ever ran — holding ~156MB RSS across three Chromium processes for the life
  // of the server (measured on an M5/16GB). It now launches on first use and closes after
  // BROWSER_IDLE_MS without one.
  constructor() {
    this._pwReady = false;
    this._browser = null;
    this._cache = new Map();
    this._initPromise = null;
    this._idleTimer = null;
  }

  async _init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doInit();
    return this._initPromise;
  }

  _touch() {
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => this.destroy(), BROWSER_IDLE_MS);
    this._idleTimer.unref();
  }

  async _doInit() {
    try {
      const pw = require('playwright');
      this._browser = await pw.chromium.launch({
        headless: true,
        args: [
          '--no-sandbox', '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
        ],
      });
      this._pwReady = true;
      logger.info('Lead scraper: Playwright browser launched');
    } catch (e) {
      logger.warn('Lead scraper: Playwright unavailable, HTTP-only', { error: e.message });
    }
  }

  _cacheKey(url) { return url; }
  _getCached(url) {
    const entry = this._cache.get(this._cacheKey(url));
    if (entry && Date.now() - entry.timestamp < CACHE_TTL) return entry.data;
    return null;
  }
  _setCache(url, data) {
    while (this._cache.size > 200) this._cache.delete(this._cache.keys().next().value);
    this._cache.set(this._cacheKey(url), { data, timestamp: Date.now() });
  }

  async scrape(url, options = {}) {
    // trustedOrigins ('host:port') may be private: for tests that serve pages from 127.0.0.1. No caller passes it.
    const { timeout = 15000, forceHttp = false, trustedOrigins = [] } = options;
    const problem = this._hopProblem(url, trustedOrigins);
    if (problem) return { success: false, error: problem, url };
    const cached = this._getCached(url);
    if (cached) return cached;

    let result;
    if (!forceHttp) await this._init();
    if (this._pwReady && !forceHttp) {
      this._touch();
      result = await this._scrapeWithPlaywright(url, timeout, trustedOrigins);
    } else {
      result = await this._scrapeWithHttp(url, timeout, { trustedOrigins });
    }

    if (result.success) this._setCache(url, result);
    return result;
  }

  /** Why this address may not be fetched, or null. @param {string | URL} url @param {string[]} trusted */
  _hopProblem(url, trusted = []) {
    let u;
    try { u = url instanceof URL ? url : new URL(url); } catch (e) { return 'invalid address'; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return `blocked: ${u.protocol} addresses are not fetched`;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    if (trusted.includes(`${u.hostname}:${port}`)) return null;
    if (isPrivateHost(u.hostname)) return `blocked: ${u.hostname} is a private or local address`;
    return null;
  }

  async _scrapeWithPlaywright(url, timeout, trusted = []) {
    const context = await this._browser.newContext({
      userAgent: STEALTH_HEADERS['User-Agent'],
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'America/New_York',
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    });

    // Chromium follows redirects by itself: check each request it makes, and refuse private ones.
    const resolved = new Map();
    await context.route('**/*', async (route) => {
      const target = route.request().url();
      let blocked = !!this._hopProblem(target, trusted);
      if (!blocked) {
        try {
          const u = new URL(target);
          if (!net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && !trusted.includes(`${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`)) {
            if (!resolved.has(u.hostname)) resolved.set(u.hostname, dns.promises.lookup(u.hostname, { all: true }).then((a) => a.some((x) => isPrivateAddress(x.address)), () => false));
            blocked = await resolved.get(u.hostname);
          }
        } catch (e) { blocked = true; }
      }
      if (blocked) return route.abort('blockedbyclient');
      return route.continue();
    });

    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});

      const result = await page.evaluate(() => ({
        title: document.title,
        text: document.body.innerText,
        html: document.documentElement.outerHTML,
        meta: {
          description: (document.querySelector('meta[name="description"], meta[property="og:description"]') || {}).content || '',
          ogTitle: (document.querySelector('meta[property="og:title"]') || {}).content || '',
        },
        headings: Array.from(document.querySelectorAll('h1, h2, h3')).map(h => ({ level: h.tagName, text: h.textContent.trim() })),
        links: Array.from(document.querySelectorAll('a[href]'))
          .map(a => ({ href: a.href, text: a.textContent.trim().substring(0, 100) }))
          .filter(l => l.href.startsWith('http')),
      }));

      await context.close();
      return {
        success: true, title: result.title,
        text: result.text.substring(0, 50000),
        html: result.html.substring(0, 100000),
        meta: result.meta, headings: result.headings, links: result.links.slice(0, 50),
        url, jsRendered: true,
      };
    } catch (e) {
      await context.close();
      logger.warn('Playwright scrape failed, HTTP fallback', { url, error: e.message });
      return this._scrapeWithHttp(url, timeout, { trustedOrigins: trusted });
    }
  }

  _scrapeWithHttp(url, timeout, { hops = 0, trustedOrigins = [] } = {}) {
    return new Promise(resolve => {
      const problem = this._hopProblem(url, trustedOrigins);
      if (problem) return resolve({ success: false, error: problem, url });
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const trusted = trustedOrigins.includes(`${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`);
      const req = mod.get(u, { timeout, headers: STEALTH_HEADERS, ...(trusted ? {} : { lookup: guardedLookup }) }, res => {
        const redirect = res.headers['location'];
        if (redirect && [301, 302, 303, 307, 308].includes(res.statusCode)) {
          res.resume();
          if (hops >= MAX_REDIRECTS) return resolve({ success: false, error: `too many redirects (more than ${MAX_REDIRECTS})`, url });
          let next;
          try { next = new URL(redirect, u).href; } catch (e) { return resolve({ success: false, error: 'invalid redirect address', url }); }
          resolve(this._scrapeWithHttp(next, timeout, { hops: hops + 1, trustedOrigins }));
          return;
        }

        const chunks = [];
        const stream = res;
        const contentEncoding = res.headers['content-encoding'] || '';

        stream.on('data', c => chunks.push(c));
        stream.on('end', () => {
          const raw = Buffer.concat(chunks);
          let decoded;
          try {
            if (contentEncoding.includes('gzip')) decoded = zlib.gunzipSync(raw).toString('utf8');
            else if (contentEncoding.includes('br')) decoded = zlib.brotliDecompressSync(raw).toString('utf8');
            else if (contentEncoding.includes('deflate')) decoded = zlib.inflateSync(raw).toString('utf8');
            else decoded = raw.toString('utf8');
          } catch (e) {
            decoded = raw.toString('utf8');
          }

          const text = decoded
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
            .substring(0, 50000);

          const titleMatch = decoded.match(/<title[^>]*>([^<]+)<\/title>/i);
          resolve({
            success: true, title: titleMatch ? titleMatch[1] : '', text,
            html: decoded.substring(0, 100000), meta: {}, headings: [], links: [], url, jsRendered: false,
          });
        });
      });
      req.on('error', e => resolve({ success: false, error: e.message, url }));
      req.on('timeout', () => { req.destroy(); resolve({ success: false, error: 'timeout', url }); });
      req.end();
    });
  }

  async search(query, sources = ['web', 'knowledge'], scope = {}) {
    const results = [];

    if (sources.includes('web')) {
      const ddg = await this._searchDuckDuckGo(query);
      if (ddg.success && ddg.searchResults && ddg.searchResults.length > 0) {
        results.push({ source: 'duckduckgo', ...ddg });
      } else {
        const google = await this._searchGooglePlaywright(query);
        if (google.success) results.push({ source: 'google', ...google });
      }
    }

    if (sources.includes('knowledge')) {
      try {
        const kb = require('./knowledge-retrieval');
        const kbResults = await kb.search(query, 5, scope);
        if (kbResults.length > 0) results.push({ source: 'knowledge_base', results: kbResults });
      } catch (e) {}
    }

    return results;
  }

  async _searchDuckDuckGo(query) {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const scraped = await this._scrapeWithHttp(url, 10000);
    if (!scraped.success) return scraped;

    const results = [];
    const linkRegex = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRegex.exec(scraped.html)) !== null && results.length < 10) {
      const raw = m[1];
      const href = raw.includes('uddg=') ? decodeURIComponent(raw.replace(/.*uddg=([^&]+).*/, '$1')) : raw;
      results.push({ url: href, snippet: m[2].replace(/<[^>]+>/g, '').trim() });
    }

    const snippetRegex = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    let si = 0;
    while ((m = snippetRegex.exec(scraped.html)) !== null && si < results.length) {
      results[si].snippet = m[1].replace(/<[^>]+>/g, '').trim();
      si++;
    }

    return { ...scraped, searchResults: results.length > 0 ? results : [] };
  }

  async _searchGooglePlaywright(query) {
    await this._init();
    if (!this._pwReady) return { success: false, error: 'Playwright not ready' };
    this._touch();
    const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&num=10`;
    const scraped = await this.scrape(url, { timeout: 12000 });
    if (!scraped.success) return scraped;

    const results = [];
    const linkRegex = /<a[^>]*href="\/(?:url\?q=|search\?q=)([^"&]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRegex.exec(scraped.html)) !== null && results.length < 8) {
      const href = decodeURIComponent(m[1]);
      if (href.startsWith('http') && !href.includes('google.com')) {
        const snippet = m[2].replace(/<[^>]+>/g, '').trim();
        if (!results.some(r => r.url === href)) {
          results.push({ url: href, snippet });
        }
      }
    }

    return { ...scraped, searchResults: results };
  }

  async scrapeMultiple(urls, options = {}) {
    return Promise.all(urls.map(url => this.scrape(url, options)));
  }

  async destroy() {
    clearTimeout(this._idleTimer);
    this._pwReady = false;
    this._initPromise = null;
    if (this._browser) {
      try { await this._browser.close(); } catch (e) {}
      this._browser = null;
    }
  }
}

module.exports = new LeadScraper();
module.exports.isPrivateAddress = isPrivateAddress;
module.exports.isPrivateHost = isPrivateHost;
module.exports._guardedLookup = guardedLookup;
