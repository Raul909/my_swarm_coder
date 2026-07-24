const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const currentLevel = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

function log(level, msg, data = {}) {
  if (LEVELS[level] > currentLevel) return;
  const entry = { timestamp: new Date().toISOString(), level, msg, ...data };
  const output = JSON.stringify(entry);
  if (level === 'error') console.error(output);
  else console.log(output);
}

module.exports = {
  error: (msg, d) => log('error', msg, d),
  warn: (msg, d) => log('warn', msg, d),
  info: (msg, d) => log('info', msg, d),
  debug: (msg, d) => log('debug', msg, d),
};
