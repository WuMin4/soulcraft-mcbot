import { loadConfig } from "./config.js";
import { EventHub } from "./event-hub.js";
import { createBotLogger } from "./logger.js";
import { MinecraftBotController } from "./minecraft-bot.js";

const config = loadConfig();
const logger = createBotLogger(config);
const hub = new EventHub();
const bot = new MinecraftBotController(config, hub, logger);

logger.info("service_start", { mode: "bot", logFile: logger.file });

if (config.mcAutoConnect) {
  await bot.connect();
} else {
  logger.info("auto_connect_disabled", {
    host: config.mcHost,
    port: config.mcPort,
    username: config.mcUsername
  });
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("service_stop", { signal });
  bot.disconnect("service_stopped");
  setTimeout(() => process.exit(0), 100).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
