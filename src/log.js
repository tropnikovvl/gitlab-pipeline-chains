// One text line per event: `<ISO time> <LEVEL> <message> key=value ...`, written to stdout.
export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];

const rank = (level) => LOG_LEVELS.indexOf(level);

function formatValue(value) {
  const text = value instanceof Error ? value.message : String(value);
  return /[\s="]/.test(text) ? JSON.stringify(text) : text;
}

// secrets: texts that never reach a line (the token). Each one becomes ***.
export function createLogger({ level = 'info', write = (line) => process.stdout.write(line), now = Date.now, secrets = [] } = {}) {
  const max = rank(level);
  const hidden = secrets.filter((s) => typeof s === 'string' && s !== '');
  const enabled = (l) => rank(l) <= max;
  const emit = (l, message, fields = {}) => {
    if (!enabled(l)) return;
    let line = `${new Date(now()).toISOString()} ${l.toUpperCase().padEnd(5)} ${message}`;
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      line += ` ${key}=${formatValue(value)}`;
    }
    for (const s of hidden) line = line.split(s).join('***');
    write(line + '\n');
  };
  return {
    enabled,
    error: (m, f) => emit('error', m, f),
    warn: (m, f) => emit('warn', m, f),
    info: (m, f) => emit('info', m, f),
    debug: (m, f) => emit('debug', m, f),
  };
}

// The default of createApp, createGitlabClient and checkAccess, so tests print nothing.
const noop = () => {};
export const silentLogger = { enabled: () => false, error: noop, warn: noop, info: noop, debug: noop };
