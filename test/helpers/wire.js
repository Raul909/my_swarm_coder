'use strict';

const net = require('node:net');

/**
 * A way to a test server that can be cut and mended, as Wi-Fi is.
 * @param {number} port
 * @returns {Promise<{ base: string, cut: () => void, mend: () => void }>}
 */
async function wire(port) {
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  let down = false;
  const server = net.createServer((near) => {
    if (down) { near.destroy(); return; }
    const far = net.connect(port, '127.0.0.1');
    for (const s of [near, far]) {
      sockets.add(s);
      s.on('error', () => {});
      s.on('close', () => { sockets.delete(s); near.destroy(); far.destroy(); });
    }
    near.pipe(far).pipe(near);
  });
  server.unref();   // the test does not wait for it
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const { port: own } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    base: `http://127.0.0.1:${own}/`,
    cut() { down = true; for (const s of sockets) s.destroy(); },
    mend() { down = false; },
  };
}

module.exports = { wire };
