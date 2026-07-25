import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createBotLogger(config = {}) {
  const minimum = LEVELS[config.botLogLevel] ?? LEVELS.info;
  const file = path.resolve(config.botLogFile || "logs/bot.log");
  const consoleEnabled = config.botLogConsole !== false;
  let fileReady = false;

  const write = (level, event, detail = {}) => {
    if ((LEVELS[level] ?? LEVELS.info) < minimum) return;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      ...sanitize(detail)
    };
    const line = JSON.stringify(entry);
    if (consoleEnabled) {
      const method = level === "error" ? "error" : level === "warn" ? "warn" : "log";
      console[method](`[SoulCraft:${level}] ${event}`, detail);
    }
    try {
      if (!fileReady) {
        mkdirSync(path.dirname(file), { recursive: true });
        fileReady = true;
      }
      appendFileSync(file, `${line}\n`, "utf8");
    } catch (error) {
      if (consoleEnabled) console.error("[SoulCraft:error] log_write_failed", error.message);
    }
  };

  return {
    file,
    debug: (event, detail) => write("debug", event, detail),
    info: (event, detail) => write("info", event, detail),
    warn: (event, detail) => write("warn", event, detail),
    error: (event, detail) => write("error", event, detail)
  };
}

function sanitize(value) {
  try {
    return JSON.parse(JSON.stringify(value, (_key, item) => {
      if (typeof item === "bigint") return String(item);
      if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack };
      return item;
    }));
  } catch {
    return { detail: String(value) };
  }
}

export const silentLogger = Object.freeze({
  file: null,
  debug() {},
  info() {},
  warn() {},
  error() {}
});
