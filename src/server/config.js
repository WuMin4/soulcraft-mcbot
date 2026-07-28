import "dotenv/config";

const boolean = (value, fallback = false) => value == null ? fallback : /^(1|true|yes|on)$/i.test(value);
const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const ranged = (value, fallback, min, max) => Math.min(max, Math.max(min, number(value, fallback)));

export function loadConfig(env = process.env) {
  return {
    mcHost: env.MC_HOST || "localhost",
    mcPort: number(env.MC_PORT, 25565),
    mcUsername: env.MC_USERNAME || "SoulCraftBot",
    mcAuth: env.MC_AUTH || "offline",
    mcVersion: env.MC_VERSION || undefined,
    mcAutoConnect: boolean(env.MC_AUTO_CONNECT, true),
    mcAutonomy: boolean(env.MC_AUTONOMY, true),
    mcReactionRadius: ranged(env.MC_REACTION_RADIUS, 5, 1, 16),
    mcFollowRadius: ranged(env.MC_FOLLOW_RADIUS, 32, 4, 128),
    mcInteractionFrequency: ranged(env.MC_INTERACTION_FREQUENCY, 1, 0, 3),
    mcRoamFrequency: ranged(env.MC_ROAM_FREQUENCY, 1, 0, 3),
    mcAmbientLookFrequency: ranged(env.MC_AMBIENT_LOOK_FREQUENCY, 1, 0, 3),
    mcAllowTeleport: boolean(env.MC_ALLOW_TELEPORT, true),
    mcTeleportCooldown: number(env.MC_TELEPORT_COOLDOWN, 30),
    mcWorldActions: boolean(env.MC_WORLD_ACTIONS, true),
    mcWorkRadius: ranged(env.MC_WORK_RADIUS, 24, 4, 128),
    mcActionIntervalMin: number(env.MC_ACTION_INTERVAL_MIN, 2.5),
    mcActionIntervalMax: number(env.MC_ACTION_INTERVAL_MAX, 6.5),
    mcMiningFrequency: ranged(env.MC_MINING_FREQUENCY, 1, 0, 3),
    mcPlacementFrequency: ranged(env.MC_PLACEMENT_FREQUENCY, 1, 0, 3),
    mcCombatAggression: ranged(env.MC_COMBAT_AGGRESSION, 1, 0, 2),
    mcInventoryReliefSlots: ranged(env.MC_INVENTORY_RELIEF_SLOTS, 2, 0, 10),
    mcLookSpeedMin: number(env.MC_LOOK_SPEED_MIN, 90),
    mcLookSpeedMax: number(env.MC_LOOK_SPEED_MAX, 170),
    mcBoldness: number(env.MC_BOLDNESS, 0.72),
    mcContainerActions: boolean(env.MC_CONTAINER_ACTIONS, true),
    mcPlayerSensing: boolean(env.MC_PLAYER_SENSING, true),
    botDebugMode: boolean(env.BOT_DEBUG_MODE, false),
    botDebugPrefix: env.BOT_DEBUG_PREFIX || "!bot",
    botLogLevel: (env.BOT_LOG_LEVEL || "info").toLowerCase(),
    botLogFile: env.BOT_LOG_FILE || "logs/bot.log",
    botLogConsole: boolean(env.BOT_LOG_CONSOLE, true)
  };
}
