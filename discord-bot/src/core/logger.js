const DEBUG = /^(1|true|yes)$/i.test(process.env.DEBUG ?? '');

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function fmt(args) {
  return args.map((a) => (a instanceof Error ? a.stack ?? a.message : a));
}

/** Tiny console logger with timestamps. */
export const log = {
  info: (...args) => console.log(`[${stamp()}] INFO `, ...fmt(args)),
  warn: (...args) => console.warn(`[${stamp()}] WARN `, ...fmt(args)),
  error: (...args) => console.error(`[${stamp()}] ERROR`, ...fmt(args)),
  debug: (...args) => {
    if (DEBUG) console.log(`[${stamp()}] DEBUG`, ...fmt(args));
  },
};
