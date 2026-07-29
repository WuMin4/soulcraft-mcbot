import { Behavior, behaviorLabel, chooseAutonomousDecision, chooseGestureResponse } from "./autonomy.js";
import { chooseOpenWorldAction, chooseWorldAction, summarizeInventory } from "./world-action-planner.js";
import { classifyBlockChange, gazeDotToTarget, choosePlayerReaction, interactionWeight } from "./player-behavior.js";
import {
  armorSlotForItem,
  chooseArmorUpgrades,
  chooseBestWeapon,
  combatNeedsPathfinder,
  combatProgressExpired,
  combatRetryCooldown,
  isHostileMobName
} from "./combat.js";
import { silentLogger } from "./logger.js";
import { HumanPathfinder } from "./human-pathfinder.js";
import { DEBUG_ACTION_NAMES, parseDebugCommand } from "./debug-commands.js";
import { Vec3 } from "vec3";

export class MinecraftBotController {
  constructor(config, hub, logger = silentLogger) {
    this.config = config;
    this.hub = hub;
    this.logger = logger;
    this.bot = null;
    this.pathfinderApi = null;
    this.humanPathfinder = null;
    this.connecting = false;
    this.lowHealthNotified = false;
    this.lastRainState = null;
    this.lastSenseAt = 0;
    this.lastPlayerPresenceAt = Date.now();
    this.decisionLockedUntil = 0;
    this.observations = new Map();
    this.gestureCooldowns = new Map();
    this.eating = false;
    this.busy = false;
    this.homePosition = null;
    this.nextWorldActionAt = Date.now();
    this.nextEquipmentCheckAt = 0;
    this.combatActive = false;
    this.combatAbortRequested = false;
    this.nextCombatAt = 0;
    this.debugActionActive = false;
    this.debugSequenceGeneration = 0;
    this.debugDelayTimer = null;
    this.debugDelayResolve = null;
    this.nextAmbientActionAt = Date.now() + 900;
    this.pendingPlayerReaction = null;
    this.ownedCraftingTablePosition = null;
    this.nextPickupAt = 0;
    this.nextInventoryReliefAt = 0;
    this.nextTeleportAt = 0;
    this.lastMovementPosition = null;
    this.lastMovementProgressAt = Date.now();
    this.lastStallRecoveryAt = 0;
    this.nextRoamAt = Date.now() + 2200;
    this.evaluating = false;
    this.pendingEvaluationForce = false;
    this.lastEvaluationSummary = "";
    this.lastEvaluationSummaryAt = 0;
    this.nextEatAttemptAt = 0;
    this.lookSequence = 0;
    this.dismounting = false;
    this.nextDismountAt = 0;
    this.vehicleMounting = false;
    this.lastVehicleId = null;
    this.lastVehicleName = null;
    this.nextVehicleMountAt = 0;
    this.nextVehicleRecoveryAt = 0;
    this.lastVehicleEventAt = 0;
    this.lastVehicleEventId = null;
    this.invalidVehicleIds = new Set();
    this.nextSleepAttemptAt = 0;
    this.nextFishingAt = 0;
    this.fishingWithPlayer = null;
    this.lastFishingBiteAt = 0;
    this.nextBucketActionAt = 0;
    this.nextAnimalCareAt = 0;
    this.nextCakeAttemptAt = 0;
    this.nextPlayfulInteractionAt = 0;
    this.nextExtinguishAttemptAt = 0;
    this.fireSuppressedUntil = 0;
    this.dead = false;
    this.navigationPassageLocks = new Map();
    this.lastAnimatedControlState = { jump: false, sneak: false };
    this.lastBotJumpAnimationAt = 0;
    this.recentOwnBlockActions = new Map();
    this.playerSignalCooldowns = new Map();
    this.behavior = { name: Behavior.OFFLINE, label: behaviorLabel(Behavior.OFFLINE), reason: "not_connected", since: Date.now() };
    this.focus = null;
  }

  snapshot() {
    return {
      phase: this.connecting ? "connecting" : this.bot?.entity ? "online" : "offline",
      username: this.bot?.username || this.config.mcUsername,
      server: `${this.config.mcHost}:${this.config.mcPort}`,
      health: this.bot?.health ?? null,
      food: this.bot?.food ?? null,
      position: this.bot?.entity ? roundPosition(this.bot.entity.position) : null,
      behavior: this.behavior,
      focus: this.focus,
      autonomy: true
    };
  }

  emitStatus() {
    this.hub.publish({ type: "status", status: this.snapshot() });
  }

  emitEvent(kind, detail = {}) {
    this.hub.publish({
      type: "event",
      event: {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind,
        timestamp: Date.now(),
        ...detail
      }
    });
  }

  async connect() {
    if (this.bot || this.connecting) return;
    this.connecting = true;
    this.logger.info("connect_start", {
      host: this.config.mcHost,
      port: this.config.mcPort,
      username: this.config.mcUsername,
      autonomy: this.config.mcAutonomy,
      worldActions: this.config.mcWorldActions
    });
    this.setBehavior(Behavior.IDLE, "connecting");
    this.emitEvent("bot_connected", { text: `正在自主连接 ${this.config.mcHost}…` });

    try {
      const [mineflayerModule, pathfinderModule] = await Promise.all([
        import("mineflayer"),
        import("mineflayer-pathfinder")
      ]);
      const createBot = mineflayerModule.createBot || mineflayerModule.default?.createBot;
      if (!createBot) throw new Error("无法载入 mineflayer.createBot");
      this.pathfinderApi = pathfinderModule.default || pathfinderModule;
      const options = {
        host: this.config.mcHost,
        port: this.config.mcPort,
        username: this.config.mcUsername,
        auth: this.config.mcAuth
      };
      if (this.config.mcVersion) options.version = this.config.mcVersion;
      const bot = createBot(options);
      this.bot = bot;
      bot.loadPlugin(this.pathfinderApi.pathfinder);
      this.humanPathfinder = new HumanPathfinder(bot, this.pathfinderApi, this.logger, {
        openBlockedPassage: (position, distance) => this.tryOpenPassageForNavigation(position, distance)
      });
      this.bindEvents(bot);
    } catch (error) {
      this.logger.error("connect_failed", { error });
      this.connecting = false;
      this.bot = null;
      this.setBehavior(Behavior.OFFLINE, "connection_failed");
      this.emitEvent("command_error", { text: `连接失败：${error.message}` });
    }
  }

  disconnect(reason = "进程退出") {
    if (!this.bot) return;
    this.stopMovement();
    this.bot.quit(reason);
  }

  bindEvents(bot) {
    bot.once("login", () => {
      this.connecting = false;
      this.emitEvent("bot_connected", { text: `已登录 ${this.config.mcHost}` });
      this.emitStatus();
    });

    bot.once("spawn", () => {
      this.homePosition = bot.entity.position.clone();
      this.scheduleNextWorldAction(.5);
      this.configureMovements();
      this.setBehavior(Behavior.IDLE, "spawned");
      this.emitEvent("bot_spawned", { text: "我进入世界了，开始自行观察环境。" });
      this.nextEquipmentCheckAt = 0;
      this.lastMovementPosition = clonePosition(bot.entity.position);
      this.lastMovementProgressAt = Date.now();
      this.nextRoamAt = Date.now() + randomBetween(1800, 4200);
      this.logger.info("bot_spawned", {
        position: roundPosition(bot.entity.position),
        nextRoamInMs: this.nextRoamAt - Date.now(),
        nextWorldActionInMs: this.nextWorldActionAt - Date.now()
      });
      this.requestEvaluation(true);
    });

    bot.on("playerJoined", (player) => {
      if (!player?.username || player.username === bot.username) return;
      this.emitEvent("player_joined", { player: player.username, text: `${player.username} 加入了游戏` });
    });

    bot.on("playerLeft", (player) => {
      if (!player?.username || player.username === bot.username) return;
      this.observations.delete(player.username);
      if (this.focus === player.username) this.focus = null;
      this.emitEvent("player_left", { player: player.username, text: `${player.username} 离开了游戏` });
      this.requestEvaluation(true);
    });

    // Normal mode never listens to chat. Debug chat control is registered
    // only when explicitly enabled in the local configuration.
    if (this.config.botDebugMode) {
      this.logger.warn("debug_mode_enabled", { prefix: this.config.botDebugPrefix || "!bot" });
      bot.on("chat", (username, message) => {
        if (!username || username === bot.username) return;
        void this.handleDebugChat(username, message);
      });
    }

    bot.on("physicsTick", () => {
      this.syncMovementAnimation();
      this.reconcileVehicleState();
      if (!this.config.mcAutonomy || Date.now() - this.lastSenseAt < 400) return;
      this.lastSenseAt = Date.now();
      this.requestEvaluation();
    });

    bot.on("entitySwingArm", (entity) => {
      if (!this.isRelevantPlayer(entity) || !this.cooldown(`wave:${entity.username}`, this.interactionCooldown(5200))) return;
      void this.reactToPlayerBehavior("player_wave", {
        name: entity.username,
        entity,
        distance: bot.entity.position.distanceTo(entity.position)
      });
    });

    bot.on("entityCrouch", (entity) => {
      if (!this.isRelevantPlayer(entity) || !this.cooldown(`crouch:${entity.username}`, this.interactionCooldown(5200))) return;
      void this.reactToPlayerBehavior("player_crouch", {
        name: entity.username,
        entity,
        distance: bot.entity.position.distanceTo(entity.position)
      });
    });

    bot.on("playerCollect", (collector, collected) => {
      const itemName = collected?.displayName || collected?.name || "物品";
      if (collector?.id === bot.entity?.id) {
        this.nextEquipmentCheckAt = 0;
        this.emitEvent("item_collected", { text: `自主探索时捡到了 ${itemName}` });
      } else if (collector?.type === "player" && this.config.mcPlayerSensing && this.isRelevantPlayer(collector)) {
        void this.reactToPlayerBehavior("player_collect_item", {
          name: collector.username,
          entity: collector,
          distance: bot.entity.position.distanceTo(collector.position)
        }, { position: collected?.position || collector.position });
      }
    });

    bot.on("itemDrop", (entity) => {
      if (!this.config.mcPlayerSensing || !entity?.position) return;
      const player = this.nearestPlayerTo(entity.position, 4);
      if (player && this.cooldown(`drop:${player.name}`, this.interactionCooldown(4200))) {
        const offeredToBot = bot.entity.position.distanceTo(entity.position) <= 4.5 && player.distance <= 5.5;
        void this.reactToPlayerBehavior(offeredToBot ? "player_gift_item" : "player_drop_item", player, {
          position: entity.position,
          itemEntity: entity
        });
      }
    });

    bot.on("blockUpdate", (oldBlock, newBlock) => {
      if (!this.config.mcPlayerSensing || !newBlock?.position || this.isOwnBlockUpdate(newBlock.position)) return;
      const signal = classifyBlockChange(oldBlock, newBlock);
      if (!signal) return;
      const player = this.nearestPlayerTo(newBlock.position, 5.5);
      if (player && this.cooldown(`${signal}:${player.name}`, this.interactionCooldown(3200))) {
        void this.reactToPlayerBehavior(signal, player, { position: newBlock.position, oldBlock, newBlock });
      }
    });

    bot.on("health", () => {
      if (bot.health <= 8 && !this.lowHealthNotified) {
        this.lowHealthNotified = true;
        this.emitEvent("low_health", { text: `生命值只剩 ${Math.ceil(bot.health)}，生存需求接管决策。` });
      } else if (bot.health >= 16 && this.lowHealthNotified) {
        this.lowHealthNotified = false;
        this.emitEvent("bot_recovered", { text: "状态已经恢复，我重新评估周围环境。" });
      }
      this.emitStatus();
      this.requestEvaluation(true);
    });

    bot.on("entityHurt", (entity, source) => {
      const attacker = source?.type === "player" ? {
        name: source.username,
        entity: source,
        distance: bot.entity.position.distanceTo(source.position)
      } : null;
      if (entity?.id === bot.entity?.id) {
        this.emitEvent("bot_hurt", { text: "我受到攻击，正在自主避险。" });
        const threat = attacker || this.closestPlayer();
        if (threat) void this.reactToPlayerBehavior("player_attack", threat, { source });
      } else if (attacker && attacker.distance <= 12 && this.cooldown(`attack-other:${attacker.name}`, 1400)) {
        void this.reactToPlayerBehavior("player_attack_other", attacker, { source, target: entity });
      }
    });

    bot.on("death", () => {
      this.dead = true;
      this.fireSuppressedUntil = Date.now() + 15000;
      this.nextExtinguishAttemptAt = Date.now() + 15000;
      this.busy = false;
      this.combatActive = false;
      this.stopMovement();
      this.focus = null;
      this.setBehavior(Behavior.IDLE, "dead");
      this.emitEvent("bot_death", { text: "我倒下了，等待重生后会重新开始判断。" });
    });

    bot.on("respawn", () => {
      this.dead = false;
      this.fireSuppressedUntil = Date.now() + 2500;
      this.nextExtinguishAttemptAt = Date.now() + 2500;
      this.busy = false;
      this.combatActive = false;
      this.dismounting = false;
      this.vehicleMounting = false;
      this.stopMovement();
      this.setBehavior(Behavior.IDLE, "respawned");
      this.logger.info("bot_respawned", { position: bot.entity ? roundPosition(bot.entity.position) : null });
      setTimeout(() => this.requestEvaluation(true), 2600);
    });

    bot.on("rain", () => {
      if (bot.isRaining === this.lastRainState) return;
      this.lastRainState = bot.isRaining;
      this.emitEvent(bot.isRaining ? "rain_started" : "rain_stopped", {
        text: bot.isRaining ? "开始下雨，继续当前自主活动。" : "雨停了，继续探索。"
      });
      this.requestEvaluation(true);
    });

    bot.on("soundEffectHeard", (soundName, position, volume, pitch) => {
      const normalized = String(soundName || "").toLowerCase();
      if (!/(?:fishing_bobber|fishing_hook).*splash/.test(normalized) || !position) return;
      const bobber = Object.values(bot.entities || {}).find((entity) =>
        entity?.name === "fishing_bobber" || entity?.displayName === "Fishing Bobber"
      );
      if (bobber?.position && bobber.position.distanceTo(position) > 4.5) return;
      this.lastFishingBiteAt = Date.now();
      this.logger.info("fishing_bite_sound", {
        sound: soundName,
        position: roundPosition(position),
        volume,
        pitch,
        player: this.fishingWithPlayer
      });
    });

    bot.on("goal_reached", () => {
      if ([Behavior.WANDERING, Behavior.CAUTIOUS, Behavior.EVADING].includes(this.behavior.name)) {
        this.setBehavior(Behavior.IDLE, "goal_reached");
      }
    });

    bot.on("mount", () => {
      const vehicle = bot.vehicle;
      const duplicate = vehicle?.id != null && vehicle.id === this.lastVehicleEventId &&
        Date.now() - this.lastVehicleEventAt < 1200;
      this.stopMovement();
      this.vehicleMounting = false;
      this.lastVehicleId = vehicle?.id ?? null;
      this.lastVehicleName = vehicle?.name || vehicle?.displayName || null;
      if (vehicle?.id != null) this.invalidVehicleIds.delete(vehicle.id);
      this.lastVehicleEventAt = Date.now();
      this.lastVehicleEventId = vehicle?.id ?? null;
      this.nextDismountAt = 0;
      this.logger.info(duplicate ? "vehicle_mounted_duplicate" : "vehicle_mounted", {
        ...this.vehicleStateDetail(vehicle),
        duplicate
      });
      if (duplicate) return;
      this.setBehavior(Behavior.IDLE, "vehicle_mounted");
      this.requestEvaluation(true);
    });

    bot.on("dismount", (vehicle) => {
      this.dismounting = false;
      this.vehicleMounting = false;
      this.nextDismountAt = 0;
      if (!bot.vehicle) {
        this.lastVehicleId = null;
        this.lastVehicleName = null;
      }
      this.logger.info("vehicle_dismounted", {
        ...this.vehicleStateDetail(vehicle),
        botVehicleAfter: bot.vehicle?.id ?? null
      });
      this.stopMovement();
      this.nextWorldActionAt = Math.min(this.nextWorldActionAt, Date.now() + 600);
      this.setBehavior(Behavior.IDLE, "vehicle_dismounted");
      this.requestEvaluation(true);
    });

    bot.on("entityGone", (entity) => {
      const mountedVehicle = bot.vehicle;
      const matchesMountedVehicle = entity && mountedVehicle && entity.id === mountedVehicle.id;
      const matchesCachedVehicle = entity && this.lastVehicleId != null && entity.id === this.lastVehicleId;
      if (!entity || (!matchesMountedVehicle && !matchesCachedVehicle)) return;
      // A boat can be destroyed without a reliable dismount event. Clear the
      // cached mount state immediately so the next autonomy tick can resume
      // normal navigation instead of waiting on a phantom vehicle.
      this.logger.info("vehicle_lost", {
        ...this.vehicleStateDetail(entity),
        reason: "entity_gone",
        matchesMountedVehicle,
        matchesCachedVehicle,
        botVehicleBefore: mountedVehicle?.id ?? null
      });
      this.invalidVehicleIds.add(entity.id);
      this.lastVehicleId = null;
      this.lastVehicleName = null;
      this.vehicleMounting = false;
      this.dismounting = false;
      this.nextDismountAt = 0;
      this.nextVehicleRecoveryAt = Date.now() + 1200;
      this.stopMovement();
      try {
        bot.dismount?.();
        this.logger.info("vehicle_dismount_after_entity_gone", {
          vehicleId: entity.id,
          botVehicleAfterRequest: bot.vehicle?.id ?? null
        });
      } catch (error) {
        this.logger.warn("vehicle_dismount_after_entity_gone_failed", { vehicleId: entity.id, error });
      }
      this.setBehavior(Behavior.IDLE, "vehicle_destroyed");
      // Mineflayer emits bot.entityGone before it marks the entity invalid and
      // removes it from bot.entities. Defer the final cleanup until that work
      // is complete, then retry once in case bot.vehicle still points at the
      // destroyed object.
      setTimeout(() => this.clearStaleVehicleReference(entity, "entity_gone_deferred"), 0);
      setTimeout(() => {
        this.clearStaleVehicleReference(entity, "entity_gone_retry");
        this.requestEvaluation(true);
      }, 180);
    });

    bot.on("kicked", (reason) => this.emitEvent("bot_disconnected", { text: `被服务器断开：${formatReason(reason)}` }));
    bot.on("error", (error) => this.emitEvent("command_error", { text: `Bot 错误：${error.message}` }));
    bot.once("end", (reason) => {
      this.bot = null;
      this.connecting = false;
      this.focus = null;
      this.setBehavior(Behavior.OFFLINE, "connection_ended");
      this.emitEvent("bot_disconnected", { text: `连接已结束${reason ? `：${reason}` : ""}` });
    });
  }

  async handleDebugChat(username, message) {
    if (!this.config.botDebugMode) return false;
    const command = parseDebugCommand(message, this.config.botDebugPrefix || "!bot");
    if (!command) return false;
    this.logger.info("debug_command", { username, command });

    if (command.type === "list") {
      this.sendDebugChat(`actions: ${DEBUG_ACTION_NAMES.join(", ")}`);
      return true;
    }
    if (command.type === "invalid") {
      this.sendDebugChat("invalid syntax. Example: !bot run 5s mine; 5s place");
      return true;
    }
    const steps = command.type === "sequence" ? command.steps : [{ action: command.action, delayMs: 0 }];
    const unknown = steps.find((step) => !DEBUG_ACTION_NAMES.includes(step.action));
    if (unknown) {
      this.sendDebugChat(`unknown action: ${unknown.action || "(empty)"}. Use ${(this.config.botDebugPrefix || "!bot")} actions`);
      return true;
    }
    const standaloneAction = steps.length === 1 && steps[0].delayMs === 0 ? steps[0].action : null;
    if (steps.some((step) => ["status", "stop"].includes(step.action)) && !["status", "stop"].includes(standaloneAction)) {
      this.sendDebugChat("status and stop must be used as standalone commands");
      return true;
    }
    if (this.debugActionActive && !["status", "stop"].includes(standaloneAction)) {
      this.sendDebugChat("another debug action is still running");
      return true;
    }

    if (standaloneAction === "stop") {
      this.cancelDebugSequence();
      const result = await this.executeDebugAction("stop", username);
      this.sendDebugChat(result);
      return true;
    }
    if (standaloneAction === "status") {
      const result = await this.executeDebugAction("status", username);
      this.sendDebugChat(typeof result === "string" ? result : "status unavailable");
      return true;
    }

    const generation = ++this.debugSequenceGeneration;
    this.debugActionActive = true;
    try {
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        if (step.delayMs > 0) {
          this.sendDebugChat(`step ${index + 1}/${steps.length}: ${step.action} in ${formatDebugDelay(step.delayMs)}`);
          if (!await this.waitForDebugDelay(step.delayMs, generation)) {
            this.sendDebugChat("sequence canceled");
            return true;
          }
        }
        const result = await this.executeDebugAction(step.action, username);
        if (typeof result === "string") this.sendDebugChat(result);
        else this.sendDebugChat(result ? `action completed: ${step.action}` : `action unavailable: ${step.action}`);
        if (generation !== this.debugSequenceGeneration) return true;
      }
    } catch (error) {
      this.logger.warn("debug_action_failed", { username, steps, error });
      this.sendDebugChat(`action failed: ${error.message}`);
    } finally {
      if (generation === this.debugSequenceGeneration) {
        this.debugActionActive = false;
        this.requestEvaluation(true);
      }
    }
    return true;
  }

  waitForDebugDelay(milliseconds, generation) {
    if (generation !== this.debugSequenceGeneration) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.debugDelayResolve = resolve;
      this.debugDelayTimer = setTimeout(() => {
        this.debugDelayTimer = null;
        this.debugDelayResolve = null;
        resolve(generation === this.debugSequenceGeneration);
      }, milliseconds);
    });
  }

  cancelDebugSequence() {
    this.debugSequenceGeneration += 1;
    if (this.debugDelayTimer) clearTimeout(this.debugDelayTimer);
    this.debugDelayTimer = null;
    const resolve = this.debugDelayResolve;
    this.debugDelayResolve = null;
    if (resolve) resolve(false);
    this.debugActionActive = false;
  }

  sendDebugChat(message) {
    const bot = this.bot;
    if (!this.config.botDebugMode || typeof bot?.chat !== "function") return;
    const text = String(message || "");
    for (let offset = 0; offset < text.length; offset += 220) {
      bot.chat(`[debug] ${text.slice(offset, offset + 220)}`);
    }
  }

  async executeDebugAction(action, username) {
    const bot = this.bot;
    if (!bot?.entity) return false;
    if (action === "status") {
      const position = roundPosition(bot.entity.position);
      return `behavior=${this.behavior.name} health=${bot.health} food=${bot.food} pos=${position.x},${position.y},${position.z} busy=${this.busy} combat=${this.combatActive}`;
    }
    if (action === "stop") {
      this.combatAbortRequested = true;
      this.decisionLockedUntil = Date.now();
      this.stopMovement();
      if (!this.combatActive) this.setBehavior(Behavior.IDLE, "debug_stop", username);
      return "stop requested";
    }
    if (this.busy || this.eating || this.combatActive) return false;

    if (action === "roam") return this.performAutonomousRoam(false, 3, 8, 3);
    if (action === "look") {
      await this.performAmbientAction();
      return true;
    }
    if (action === "sneak") {
      await this.performSneakBurst();
      return true;
    }
    if (action === "jump") {
      bot.setControlState("jump", true);
      await delay(randomBetween(280, 460));
      bot.setControlState("jump", false);
      return true;
    }
    if (action === "follow") {
      const player = this.closestPlayer();
      if (!player) return false;
      this.configureMovements();
      bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalFollow(player.entity, 2), true);
      this.setBehavior(Behavior.FOLLOWING, "debug_follow", player.name);
      return true;
    }
    if (action === "world") {
      this.nextWorldActionAt = 0;
      await this.performWorldAction();
      return true;
    }
    if (action === "mine") {
      const block = this.findRandomMineableBlock();
      if (!block) return false;
      await this.mineBlock(block, "debug_mine");
      return true;
    }
    if (action === "place") {
      const names = this.randomPlaceableNames();
      return names.length ? this.placeInventoryBlock(names, "debug_place") : false;
    }
    if (action === "craft") {
      const table = this.findNearestBlock(["crafting_table"], 8);
      return this.craftFirstAvailable(this.randomCraftCandidates(), table, "debug_craft");
    }
    if (action === "interact") return this.interactWithBlock(this.findNearestInteractiveBlock());
    if (action === "container") return this.useContainer(this.findNearestContainer(), "store");
    if (action === "pickup") {
      const item = this.findNearbyDroppedItem(7);
      return item ? this.collectDroppedItem(item) : false;
    }
    if (action === "eat") {
      if (!this.findBestFood(true)) return false;
      await this.eatAvailableFood();
      return true;
    }
    if (action === "armor") return this.equipBestArmor();
    if (action === "fight") {
      const hostile = this.findNearestHostile(18);
      return hostile ? this.engageHostile(hostile, { force: true }) : false;
    }
    if (action === "fish") {
      const player = this.closestPlayer(13);
      return player && this.isPlayerFishing(player.entity) ? this.fishAlongsidePlayer(player) : false;
    }
    if (action === "bucket") return this.useBucketAction();
    if (action === "animal") return this.performAnimalCare();
    if (action === "sleep") {
      const bed = !bot.time?.isDay ? this.findNearestBlock(this.bedBlockNames(), 12) : null;
      return bed ? this.sleepInBed(bed) : false;
    }
    return false;
  }

  requestEvaluation(force = false) {
    if (this.evaluating) {
      this.pendingEvaluationForce ||= force;
      return;
    }
    this.evaluating = true;
    Promise.resolve(this.evaluateWorld(force))
      .catch((error) => {
        this.logger.error("evaluation_failed", {
          error,
          behavior: this.behavior.name,
          busy: this.busy,
          position: this.bot?.entity ? roundPosition(this.bot.entity.position) : null
        });
        this.stopMovement();
        this.busy = false;
        if (this.bot?.entity) this.setBehavior(Behavior.IDLE, "evaluation_recovered");
      })
      .finally(() => {
        this.evaluating = false;
        if (this.pendingEvaluationForce) {
          const pendingForce = this.pendingEvaluationForce;
          this.pendingEvaluationForce = false;
          this.requestEvaluation(pendingForce);
        }
      });
  }

  logEvaluationSummary(summary, detail = {}, interval = 5000) {
    const now = Date.now();
    if (summary === this.lastEvaluationSummary && now - this.lastEvaluationSummaryAt < interval) return;
    this.lastEvaluationSummary = summary;
    this.lastEvaluationSummaryAt = now;
    this.logger.info("autonomy_state", { summary, ...detail });
  }

  async evaluateWorld(force = false) {
    const bot = this.bot;
    if (!bot?.entity) {
      this.logEvaluationSummary("skip_no_entity");
      return;
    }
    if (this.dead || bot.health <= 0) {
      this.logEvaluationSummary("skip_dead");
      return;
    }
    if (bot.isSleeping) {
      this.logEvaluationSummary("skip_sleeping");
      return;
    }
    if (bot.vehicle) {
      if (!this.isLiveVehicle(bot.vehicle)) {
        await this.recoverStaleVehicle(bot.vehicle);
        return;
      }
      const sharedPlayer = this.playerSharingVehicle(bot.vehicle);
      if (sharedPlayer) {
        this.stopMovement();
        this.logEvaluationSummary("skip_shared_player_boat", {
          vehicle: bot.vehicle.name || bot.vehicle.displayName || null,
          player: sharedPlayer.username || sharedPlayer.name || null
        });
        return;
      }
      this.logEvaluationSummary("skip_mounted_vehicle", {
        vehicle: bot.vehicle.name || bot.vehicle.displayName || null,
        dismounting: this.dismounting
      });
      await this.dismountVehicle();
      return;
    }
    if (this.eating) {
      this.logEvaluationSummary("skip_eating");
      return;
    }
    if (this.combatActive) {
      this.logEvaluationSummary("skip_combat_active");
      return;
    }
    if (this.debugActionActive) {
      this.logEvaluationSummary("skip_debug_action");
      return;
    }
    const now = Date.now();
    if (this.recoverStalledMovement(now)) return;
    if (this.busy) {
      this.logEvaluationSummary("skip_busy", { behavior: this.behavior.name });
      return;
    }
    if (this.isBotOnFire() && now >= this.nextExtinguishAttemptAt) {
      this.nextExtinguishAttemptAt = now + 1800;
      await this.extinguishFire();
      return;
    }
    if (this.isTrappedInWeb()) {
      if (await this.cutNearbyWeb()) return;
    }
    // Boarding player vehicles is intentionally disabled. The controller only
    // observes existing mounts so it can dismount safely when the player leaves
    // or when Mineflayer reports a destroyed vehicle.
    if (now >= this.nextEquipmentCheckAt) {
      this.nextEquipmentCheckAt = now + 5000;
      await this.equipBestArmor();
    }
    const combatAggression = configFrequency(this.config.mcCombatAggression, 1, 0, 2);
    const hostile = combatAggression > 0 && now >= this.nextCombatAt
      ? this.findNearestHostile(10 + combatAggression * 4)
      : null;
    if (hostile) {
      await this.engageHostile(hostile);
      return;
    }
    const cake = bot.food < 20 ? this.findNearestBlock(["cake"], 8) : null;
    if (cake && now >= this.nextCakeAttemptAt && Math.random() < .24) {
      this.nextCakeAttemptAt = now + 18000;
      if (await this.eatNearbyCake(cake)) return;
    }
    if (bot.time && bot.time.isDay === false && now >= this.nextSleepAttemptAt) {
      const nearbyBed = this.findNearestBlock(this.bedBlockNames(), 12);
      // Do not retry a blocked/occupied bed every physics tick. A failed
      // attempt gets another chance later in the same night.
      this.nextSleepAttemptAt = now + 45000;
      if (nearbyBed) {
        try {
          if (await this.sleepInBed(nearbyBed)) return;
        } catch (error) {
          this.logger.warn("sleep_attempt_failed", { error, bed: nearbyBed.name || null });
        }
      }
    } else if (bot.time?.isDay) {
      this.nextSleepAttemptAt = 0;
    }
    const reliefSlots = Math.round(configFrequency(this.config.mcInventoryReliefSlots, 2, 0, 10));
    if (now >= this.nextInventoryReliefAt && bot.inventory.emptySlotCount() <= reliefSlots) {
      const container = this.config.mcContainerActions ? this.findNearestContainer() : null;
      const recipient = this.closestPlayer(8);
      if (container || recipient) {
        this.nextInventoryReliefAt = now + 12000;
        if (await this.relieveInventoryPressure(container, recipient)) return;
      } else {
        this.nextInventoryReliefAt = now + 5000;
      }
    }
    if (now >= this.nextPickupAt && bot.inventory.emptySlotCount() > 0) {
    const droppedItem = this.findNearbyDroppedItem(7);
      if (droppedItem) {
        await this.collectDroppedItem(droppedItem);
        return;
      }
    }
    const closest = this.closestPlayer();
    if (!closest) {
      const missingPlayer = this.findKnownPlayerWithoutEntity();
      if (missingPlayer && now >= this.nextTeleportAt) {
        await this.tryTeleportToPlayer(missingPlayer);
        return;
      }
    }
    let observation = null;
    let approachingSpeed = 0;
    let playerMovementSpeed = 0;
    let newContact = false;

    if (closest) {
      observation = this.observations.get(closest.name) || createPlayerObservation(closest.entity, closest.distance, now);
      const elapsed = Math.max(.001, (now - observation.lastSampleAt) / 1000);
      approachingSpeed = (observation.lastDistance - closest.distance) / elapsed;
      observation.interactionScore = Math.max(0, (observation.interactionScore || 0) - elapsed * .38);
      const movedDistance = distanceBetweenPositions(observation.lastPosition, closest.entity.position);
      playerMovementSpeed = movedDistance / elapsed;
      observation.stationarySeconds = playerMovementSpeed < .09 && Math.abs(closest.entity.velocity?.y || 0) < .08
        ? (observation.stationarySeconds || 0) + Math.min(elapsed, 1)
        : 0;
      newContact = closest.distance <= this.config.mcReactionRadius && !observation.wasNear;
      if (closest.distance <= this.config.mcReactionRadius) {
        observation.bondSeconds += Math.min(elapsed, 1);
        this.lastPlayerPresenceAt = now;
      }
      observation.lastDistance = closest.distance;
      observation.lastSampleAt = now;
      observation.wasNear = closest.distance <= this.config.mcReactionRadius + 1;
      if (this.config.mcPlayerSensing) {
        const gaze = gazeDotToTarget(closest.entity, bot.entity.position.offset(0, bot.entity.eyeHeight * .75, 0));
        const looking = closest.distance <= 14 && gaze > .94;
        const yawChange = Math.abs(shortestAngle((closest.entity.yaw || 0) - (observation.lastYaw || 0)));
        const pitchChange = Math.abs((closest.entity.pitch || 0) - (observation.lastPitch || 0));
        observation.lookingSeconds = looking
          ? (observation.lookingSeconds || 0) + Math.min(elapsed, 1)
          : 0;
        if (looking && observation.lookingSeconds >= 1.6 && this.cooldown(`stare:${closest.name}`, this.interactionCooldown(7600))) {
          void this.reactToPlayerBehavior("player_staring", closest, { gaze, sustained: true });
        } else if (looking && Math.max(yawChange, pitchChange) > .32 && this.cooldown(`look-change:${closest.name}`, this.interactionCooldown(5200))) {
          void this.reactToPlayerBehavior("player_look_change", closest, { gaze });
        }
        if (!looking && observation.lastInteractionSignal === "player_staring") {
          observation.interactionScore = Math.max(0, observation.interactionScore - elapsed * 3);
        }
        observation.isLookingAtBot = looking;
        observation.wasLooking = looking;
        observation.lastYaw = closest.entity.yaw;
        observation.lastPitch = closest.entity.pitch;
      }
      observation.lastPosition = clonePosition(closest.entity.position);
      this.observations.set(closest.name, observation);

      if (this.isPlayerFishing(closest.entity) && closest.distance <= 12 &&
        this.findInventoryItem("fishing_rod") && now >= this.nextFishingAt && !this.busy) {
        await this.fishAlongsidePlayer(closest);
        return;
      }

      if (closest.entity.velocity?.y > .18 && this.cooldown(`jump:${closest.name}`, this.interactionCooldown(4200))) {
        await this.reactToPlayerBehavior("player_jump", closest, { observation });
        return;
      }
    }

    if (observation && this.shouldEndInteraction(observation, now, approachingSpeed, playerMovementSpeed)) {
      this.endInteractionSession(closest, observation, "player_attention_changed");
    }
    const interactionIntent = observation && now < (observation.interactionEndsAt || 0)
      ? observation.interactionScore
      : 0;

    const decision = chooseAutonomousDecision({
      health: bot.health,
      food: bot.food,
      hasFood: Boolean(this.findBestFood()),
      raining: bot.isRaining,
      playerDistance: closest?.distance ?? Infinity,
      approachingSpeed,
      bondSeconds: observation?.bondSeconds ?? 0,
      interactionIntent,
      playerStationarySeconds: observation?.stationarySeconds ?? 0,
      playerLookingAtBot: observation?.isLookingAtBot ?? false,
      playerMovingSpeed: playerMovementSpeed,
      newContact,
      idleSeconds: (now - this.lastPlayerPresenceAt) / 1000,
      reactionRadius: this.config.mcReactionRadius
      ,followRadius: this.config.mcFollowRadius
    });

    const survivalDecision = [Behavior.EVADING, Behavior.EATING].includes(decision.action);
    const activeInteraction = interactionIntent >= 1.2;
    this.logEvaluationSummary(`decision:${decision.action}:${decision.reason}`, {
      behavior: this.behavior.name,
      force,
      activeInteraction,
      playerDistance: closest ? Number(closest.distance.toFixed(2)) : null,
      nextWorldActionInMs: Math.max(0, this.nextWorldActionAt - now),
      nextRoamInMs: Math.max(0, this.nextRoamAt - now),
      hasFood: Boolean(this.findBestFood()),
      hasPathGoal: Boolean(bot.pathfinder.goal)
    });
    const interactionFrequency = this.interactionFrequency();
    const proactiveRange = this.config.mcReactionRadius + 3;
    const playerSeemsAvailable = closest && closest.distance <= proactiveRange &&
      (observation?.stationarySeconds >= 3.2 || observation?.lookingSeconds >= 1.4 ||
        (closest.distance <= this.config.mcReactionRadius + 1 && playerMovementSpeed < .08 && observation?.bondSeconds >= 2.5));
    if (!survivalDecision && interactionFrequency > 0 && playerSeemsAvailable && !activeInteraction &&
      now >= (observation.nextProactiveAt || 0) && now >= this.decisionLockedUntil &&
      Math.random() < Math.min(.48, .12 * interactionFrequency)) {
      observation.nextProactiveAt = now + scaleInterval(randomBetween(18000, 30000), interactionFrequency);
      await this.performProactiveInteraction(closest, observation);
      return;
    }
    const roamFrequency = configFrequency(this.config.mcRoamFrequency, 1, 0, 3);
    if (!survivalDecision && roamFrequency > 0 && !activeInteraction && now >= this.nextRoamAt &&
      now >= this.decisionLockedUntil && !bot.pathfinder.goal) {
      this.nextRoamAt = now + scaleInterval(randomBetween(6500, 14000), roamFrequency);
      await this.performAutonomousRoam(Boolean(closest && closest.distance <= this.config.mcReactionRadius));
      return;
    }
    const playerAllowsWork = !closest || !activeInteraction || closest.distance > this.config.mcReactionRadius + 2;
    if (this.config.mcWorldActions && !survivalDecision && playerAllowsWork && now >= this.nextWorldActionAt) {
      await this.performWorldAction();
      return;
    }
    if (!force && !survivalDecision && now < this.decisionLockedUntil) return;
    const ambientGazeAllowed = !activeInteraction && [Behavior.IDLE, Behavior.OBSERVING].includes(decision.action);
    const ambientLookFrequency = configFrequency(this.config.mcAmbientLookFrequency, 1, 0, 3);
    if (!survivalDecision && ambientLookFrequency > 0 && ambientGazeAllowed && now >= this.nextAmbientActionAt) {
      this.nextAmbientActionAt = now + scaleInterval(
        randomBetween(800, 2800),
        ambientLookFrequency
      );
      await this.performAmbientAction();
      if (decision.action === Behavior.OBSERVING && observation) {
        observation.ambientLookUntil = now + randomBetween(700, 1800);
        return;
      }
    }
    await this.executeDecision(decision, closest, observation);
  }

  async executeDecision(decision, target, observation) {
    const bot = this.bot;
    if (!bot?.entity) return;
    const sameTarget = this.focus === target?.name;
    if (this.behavior.name === decision.action && (sameTarget || !target)) {
      const activelySocial = decision.action === Behavior.INSPECTING || Date.now() < (observation?.interactionEndsAt || 0);
      const interactionFrequency = this.interactionFrequency();
      if (activelySocial && target && interactionFrequency > 0 &&
        Math.random() < Math.min(.85, .45 * interactionFrequency) &&
        this.cooldown(`companion:${target.name}`, scaleInterval(5200, interactionFrequency))) {
        await this.performCompanionAction(target, observation);
      } else if (decision.action === Behavior.OBSERVING && observation?.isLookingAtBot && target &&
        Date.now() >= (observation?.ambientLookUntil || 0) &&
        this.cooldown(`look:${target.name}`, 900)) {
        await this.lookAtPlayerView(target.entity, .2);
      }
      return;
    }

    switch (decision.action) {
      case Behavior.EVADING:
        this.moveAwayFrom(target?.entity, 8);
        this.lockDecision(3200);
        this.setBehavior(Behavior.EVADING, decision.reason, target?.name);
        break;
      case Behavior.EATING:
        await this.eatAvailableFood();
        break;
      case Behavior.CAUTIOUS:
        if (decision.reason === "fast_approach" || decision.reason === "curious_approach") {
          this.approachPlayer(target?.entity, 2);
        } else {
          this.moveAwayFrom(target?.entity, 4);
        }
        this.lockDecision(2200);
        this.setBehavior(Behavior.CAUTIOUS, decision.reason, target?.name);
        break;
      case Behavior.GREETING:
        this.stopMovement();
        if (target) await this.lookAtPlayerView(target.entity, .2);
        bot.swingArm("right");
        this.lockDecision(2000);
        this.setBehavior(Behavior.GREETING, decision.reason, target?.name);
        break;
      case Behavior.OBSERVING:
        if (target && Date.now() < (observation?.interactionEndsAt || 0) && target.distance > 2.4) {
          await this.ensurePlayerDistance(target.entity.position, 2);
        } else {
          this.stopMovement();
        }
        if (target) await this.lookAtPlayerView(target.entity, .2);
        this.setBehavior(Behavior.OBSERVING, decision.reason, target?.name);
        break;
      case Behavior.INSPECTING:
        if (target?.distance > 2.25) await this.ensurePlayerDistance(target.entity.position, 1.8);
        else this.stopMovement();
        if (target) {
          await this.lookAtPlayerView(target.entity, .25);
          await this.performCompanionAction(target, observation);
        }
        this.lockDecision(1200);
        this.setBehavior(Behavior.INSPECTING, decision.reason, target?.name);
        break;
      case Behavior.FOLLOWING:
        if (target) {
          this.configureMovements();
          bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalFollow(target.entity, 2), true);
          this.setBehavior(Behavior.FOLLOWING, decision.reason, target.name);
        }
        break;
      case Behavior.WANDERING:
        {
          const roamFrequency = configFrequency(this.config.mcRoamFrequency, 1, 0, 3);
          if (roamFrequency <= 0 || Date.now() < this.nextRoamAt) {
            this.stopMovement();
            this.setBehavior(Behavior.IDLE, "roaming_disabled_or_cooling_down");
            break;
          }
          this.nextRoamAt = Date.now() + scaleInterval(randomBetween(6500, 14000), roamFrequency);
          await this.performAutonomousRoam(false, 3, 8, 3);
        }
        break;
      default:
        this.stopMovement();
        this.setBehavior(Behavior.IDLE, decision.reason);
    }
  }

  async considerGesture(signal, entity, knownObservation) {
    const bot = this.bot;
    if (!bot?.entity || bot.vehicle || Date.now() < this.decisionLockedUntil && bot.health <= 10) return;
    const distance = bot.entity.position.distanceTo(entity.position);
    const observation = knownObservation || this.observations.get(entity.username) || { bondSeconds: 0 };
    const decision = chooseGestureResponse(signal, {
      health: bot.health,
      food: bot.food,
      bondSeconds: observation.bondSeconds,
      distance
    });

    await this.lookAt(entity);
    if (decision.action === Behavior.GREETING) {
      bot.swingArm("right");
      this.lockDecision(1600);
      this.setBehavior(Behavior.GREETING, decision.reason, entity.username);
    } else if (decision.action === Behavior.INSPECTING) {
      await this.performSneakBurst();
      this.lockDecision(1800);
      this.setBehavior(Behavior.INSPECTING, decision.reason, entity.username);
    } else if (decision.action === Behavior.PLAYING) {
      bot.setControlState("jump", true);
      setTimeout(() => bot.setControlState("jump", false), 420);
      this.lockDecision(1600);
      this.setBehavior(Behavior.PLAYING, decision.reason, entity.username);
    } else {
      this.setBehavior(Behavior.OBSERVING, decision.reason, entity.username);
    }
  }

  async reactToPlayerBehavior(signal, player, detail = {}) {
    const bot = this.bot;
    if (!bot?.entity || bot.vehicle || !player?.entity) return;
    if (signal !== "player_attack" && this.interactionFrequency() <= 0) return;
    if (this.busy && signal !== "player_attack") {
      if (!isDirectSocialSignal(signal)) {
        const existing = this.observations.get(player.name);
        if (existing) this.endInteractionSession(player, existing, "player_started_other_activity");
      }
      const observation = this.notePlayerInteraction(player, signal);
      if (isDirectSocialSignal(signal)) {
        this.pendingPlayerReaction = { signal, player, detail, expiresAt: Date.now() + 5000 };
      }
      return observation;
    }
    if (!isDirectSocialSignal(signal)) {
      const existing = this.observations.get(player.name);
      if (existing) this.endInteractionSession(player, existing, "player_started_other_activity");
    }
    const observation = this.notePlayerInteraction(player, signal);
    if (isDirectSocialSignal(signal) && signal !== "player_attack" &&
      player.distance >= 2 && player.distance <= 6 &&
      Date.now() >= this.nextPlayfulInteractionAt && Math.random() < .12 * this.interactionFrequency()) {
      this.nextPlayfulInteractionAt = Date.now() + scaleInterval(randomBetween(12000, 22000), this.interactionFrequency());
      if (await this.performPlayfulPlayerInteraction(player)) return observation;
    }
    const reaction = choosePlayerReaction(signal, {
      health: bot.health,
      distance: player.distance,
      hasFreeSlot: bot.inventory.emptySlotCount() > 0,
      interactionIntent: observation.interactionScore
    });
    if (isDirectSocialSignal(signal) && signal !== "player_attack" &&
      bot.entity.position.distanceTo(player.entity.position) > 3) {
      await this.ensurePlayerDistance(player.entity.position, 2.4);
    }
    const targetPoint = detail.position || player.entity.position.offset(0, player.entity.height ?? 1.6, 0);
    this.emitEvent(signal, {
      player: player.name,
      reaction,
      text: `${player.name}：${signal} · Bot 选择 ${reaction}`
    });

    if (reaction === "counter_attack") {
      this.stopMovement();
      await this.smoothLookAtPoint(targetPoint);
      bot.attack(player.entity);
      this.lockDecision(1800);
      this.setBehavior(Behavior.CAUTIOUS, "counter_attack", player.name);
      return;
    }
    if (reaction === "evade" || reaction === "step_back") {
      this.moveAwayFrom(player.entity, reaction === "evade" ? 8 : 3.5);
      this.lockDecision(2200);
      this.setBehavior(reaction === "evade" ? Behavior.EVADING : Behavior.CAUTIOUS, reaction, player.name);
      return;
    }
    if (reaction === "hold_ground") {
      this.stopMovement();
      await this.smoothLookAtPoint(targetPoint);
      if (Math.random() < .55) bot.swingArm("right");
      this.lockDecision(1500);
      this.setBehavior(Behavior.CAUTIOUS, reaction, player.name);
      return;
    }
    if (reaction === "circle_player" || reaction === "side_step") {
      await this.ensurePlayerDistance(this.playerSidePoint(player.entity, reaction === "circle_player" ? 2.1 : 2.6), 1);
      await this.smoothLookAtPoint(targetPoint);
      this.lockDecision(1700);
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      return;
    }
    if (reaction === "inspect_item") {
      this.configureMovements();
      bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalNear(targetPoint.x, targetPoint.y, targetPoint.z, 1));
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      return;
    }
    if (["inspect", "look_at_item", "look_back"].includes(reaction)) {
      await this.smoothLookAtPoint(targetPoint);
      this.setBehavior(Behavior.OBSERVING, reaction, player.name);
      return;
    }
    if (reaction === "follow_gaze") {
      await this.smoothLookAtPoint(this.pointAlongPlayerGaze(player.entity, 7));
      this.setBehavior(Behavior.OBSERVING, reaction, player.name);
      return;
    }
    if (reaction === "look_away") {
      const yaw = player.entity.yaw + (Math.random() < .5 ? -1 : 1) * randomBetween(.7, 1.4);
      await this.smoothLookAtPoint(player.entity.position.offset(-Math.sin(yaw) * 6, 1.2, -Math.cos(yaw) * 6));
      this.setBehavior(Behavior.CAUTIOUS, reaction, player.name);
      return;
    }
    if (reaction === "head_tilt") {
      await this.performHeadScan(player.entity);
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      this.lockDecision(1500);
      return;
    }
    if (reaction === "head_scan") {
      await this.performHeadScan(player.entity, true);
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      this.lockDecision(1700);
      return;
    }
    if (reaction === "step_closer") {
      this.configureMovements();
      bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalNear(player.entity.position.x, player.entity.position.y, player.entity.position.z, 2));
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      return;
    }
    if (reaction === "crouch") {
      await this.smoothLookAtPoint(targetPoint);
      if (signal === "player_crouch" && Math.random() < .62) {
        await this.performSustainedSneak(1050, 2350);
      } else {
        await this.performSneakBurst();
      }
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      return;
    }
    if (reaction === "crouch_stare" || reaction === "crouch_inspect") {
      await this.smoothLookAtPoint(targetPoint);
      await this.performSneakBurst(1);
      if (reaction === "crouch_inspect" && detail.position) await this.smoothLookAtPoint(detail.position);
      this.setBehavior(Behavior.INSPECTING, reaction, player.name);
      return;
    }
    if (reaction === "jump") {
      bot.setControlState("jump", true);
      setTimeout(() => bot.setControlState("jump", false), randomBetween(280, 460));
      this.setBehavior(Behavior.PLAYING, reaction, player.name);
      return;
    }
    if (["wave", "approve"].includes(reaction)) {
      await this.smoothLookAtPoint(targetPoint);
      bot.swingArm(Math.random() < .15 ? "left" : "right");
      this.setBehavior(Behavior.GREETING, reaction, player.name);
      return;
    }
    if (reaction === "thank") {
      await this.smoothLookAtPoint(targetPoint);
      if (Math.random() < .5) {
        bot.swingArm(Math.random() < .2 ? "left" : "right");
      } else {
        await this.performSneakBurst(1);
      }
      this.setBehavior(Behavior.GREETING, reaction, player.name);
      return;
    }
    if (["work_nearby", "place_nearby"].includes(reaction)) {
      this.nextWorldActionAt = 0;
      this.setBehavior(Behavior.WORKING, reaction, player.name);
      return;
    }
    this.setBehavior(Behavior.OBSERVING, "chose_to_ignore", player.name);
  }

  notePlayerInteraction(player, signal) {
    const now = Date.now();
    const actualDistance = this.bot?.entity?.position.distanceTo(player.entity.position) ?? player.distance;
    const observation = this.observations.get(player.name) ||
      createPlayerObservation(player.entity, actualDistance, now);
    if (isDirectSocialSignal(signal)) {
      observation.interactionScore = Math.min(8, (observation.interactionScore || 0) + interactionWeight(signal));
      observation.interactionEndsAt = now + interactionDuration(signal);
      // A direct player signal already produced a response. Give the player
      // a quiet window before the bot considers initiating another approach.
      observation.nextProactiveAt = Math.max(
        observation.nextProactiveAt || 0,
        now + randomBetween(12000, 20000)
      );
    } else {
      observation.interactionScore = 0;
      observation.interactionEndsAt = 0;
    }
    observation.lastInteractionSignal = signal;
    observation.lastInteractionAt = now;
    this.observations.set(player.name, observation);
    return observation;
  }

  shouldEndInteraction(observation, now, approachingSpeed, playerMovementSpeed) {
    if (!observation || now >= (observation.interactionEndsAt || 0)) return true;
    if (observation.lastInteractionSignal === "player_staring" && !observation.isLookingAtBot) return true;
    return !observation.isLookingAtBot && approachingSpeed < -.55 && playerMovementSpeed > .35;
  }

  endInteractionSession(player, observation, reason) {
    observation.interactionScore = 0;
    observation.interactionEndsAt = 0;
    observation.lastInteractionSignal = null;
    if (this.focus !== player?.name) return;
    if (![Behavior.GREETING, Behavior.OBSERVING, Behavior.INSPECTING, Behavior.FOLLOWING, Behavior.PLAYING].includes(this.behavior.name)) return;
    this.decisionLockedUntil = Date.now();
    this.stopMovement();
    this.setBehavior(Behavior.IDLE, reason);
  }

  async performAmbientAction() {
    const bot = this.bot;
    if (!bot?.entity) return;
    const roll = Math.random();
    if (roll < .42) {
      await this.smoothLookAtPoint(this.randomLookPoint(2, 10));
    } else if (roll < .72) {
      // A small scan is more lifelike than repeatedly picking one point.
      const scans = Math.random() < .35 ? 3 : 2;
      for (let index = 0; index < scans; index += 1) {
        await this.smoothLookAtPoint(this.randomLookPoint(2.2 + index, 5.5 + index * 2.5));
        if (index < scans - 1) await delay(randomBetween(100, 260));
      }
    } else if (roll < .84) {
      // Occasionally inspect the ground and then lift the view back toward
      // the horizon, while keeping both transitions smooth.
      await this.smoothLookAtPoint(this.randomLookPoint(2, 5, "down"));
      await delay(randomBetween(140, 320));
      await this.smoothLookAtPoint(this.randomLookPoint(4, 9, "up"));
    } else if (roll < .92) {
      bot.swingArm(Math.random() < .18 ? "left" : "right");
    } else {
      await this.performSneakBurst();
    }
  }

  async performSneakBurst(minBursts = 1) {
    const bot = this.bot;
    if (!bot?.entity) return;
    const bursts = Math.max(minBursts, Math.random() < .46 ? 2 + Math.floor(Math.random() * 2) : 1);
    try {
      for (let index = 0; index < bursts; index += 1) {
        bot.setControlState("sneak", true);
        await delay(randomBetween(300, 780));
        bot.setControlState("sneak", false);
        if (index < bursts - 1) await delay(randomBetween(90, 240));
      }
    } finally {
      bot.setControlState("sneak", false);
    }
  }

  async performSustainedSneak(minDurationMs = 1050, maxDurationMs = 2350) {
    const bot = this.bot;
    if (!bot?.entity) return;
    const min = Math.max(350, Number(minDurationMs) || 1050);
    const max = Math.max(min, Number(maxDurationMs) || min);
    const wasSneaking = typeof bot.getControlState === "function" && bot.getControlState("sneak");
    try {
      bot.setControlState("sneak", true);
      await delay(randomBetween(min, max));
    } finally {
      if (!wasSneaking) bot.setControlState("sneak", false);
    }
  }

  randomLookPoint(minDistance = 2, maxDistance = 9, verticalBias = "free") {
    const bot = this.bot;
    const yaw = (bot?.entity?.yaw || 0) + randomBetween(-2.5, 2.5);
    const distance = randomBetween(minDistance, maxDistance);
    const y = verticalBias === "down"
      ? randomBetween(-1.15, .15)
      : verticalBias === "up"
        ? randomBetween(2.8, 4.8)
        : randomBetween(-.7, 4.1);
    return bot.entity.position.offset(
      -Math.sin(yaw) * distance,
      y,
      -Math.cos(yaw) * distance
    );
  }

  async performProactiveInteraction(player, observation = {}) {
    const bot = this.bot;
    if (!bot?.entity || !player?.entity) return;
    const roll = Math.random();
    if (roll < .68) {
      const arrived = await this.moveIntoPlayerView(player.entity, randomBetween(2.2, 3.1));
      if (!arrived) await this.ensurePlayerDistance(player.entity, 2.2);
      await this.lookAtPlayerView(player.entity, .22);
      bot.swingArm(Math.random() < .2 ? "left" : "right");
      this.setBehavior(Behavior.GREETING, "moved_into_player_view", player.name);
    } else if (roll < .86) {
      await this.ensurePlayerDistance(player.entity, 2.1);
      await this.lookAtPlayerView(player.entity, .22);
      await this.performHeadScan(player.entity);
      bot.swingArm(Math.random() < .2 ? "left" : "right");
      this.setBehavior(Behavior.GREETING, "proactive_greeting", player.name);
    } else {
      await this.ensurePlayerDistance(this.playerSidePoint(player.entity, 2.2), 1);
      await this.lookAtPlayerView(player.entity, .22);
      await this.performSneakBurst(1);
      this.setBehavior(Behavior.INSPECTING, "proactive_curiosity", player.name);
    }
    observation.lastBotGesture = "proactive_approach";
    this.lockDecision(3200);
  }

  async performCompanionAction(player, observation = {}) {
    const bot = this.bot;
    if (!bot?.entity || !player?.entity) return;
    const signal = observation?.lastInteractionSignal;
    const candidates = {
      player_crouch: ["crouch", "head_scan", "step_closer", "wave", "side_step"],
      player_jump: ["jump", "head_scan", "wave", "side_step", "crouch"],
      player_attack: ["hold_ground", "head_scan", "circle", "crouch", "wave"],
      player_staring: ["head_scan", "crouch", "step_closer", "look_around", "wave"],
      player_gift_item: ["crouch", "wave", "head_scan", "step_closer", "look_around"],
      player_drop_item: ["crouch", "head_scan", "step_closer", "look_around", "wave"],
      player_mining: ["crouch", "head_scan", "side_step", "look_around", "wave"],
      player_placing: ["head_scan", "side_step", "wave", "crouch", "look_around"]
    }[signal] || ["head_scan", "crouch", "wave", "side_step", "look_around", "step_closer"];
    const available = candidates.filter((gesture) => gesture !== observation?.lastBotGesture);
    const gesture = randomItem(available.length ? available : candidates);
    observation.lastBotGesture = gesture;

    if (gesture === "crouch") {
      await this.lookAtPlayerView(player.entity, .22);
      if (signal === "player_crouch" && Math.random() < .68) {
        await this.performSustainedSneak(1100, 2350);
      } else {
        await this.performSneakBurst();
      }
    } else if (gesture === "jump") {
      bot.setControlState("jump", true);
      await delay(randomBetween(240, 390));
      bot.setControlState("jump", false);
    } else if (gesture === "wave") {
      await this.lookAtPlayerView(player.entity, .22);
      bot.swingArm(Math.random() < .18 ? "left" : "right");
    } else if (gesture === "head_scan") {
      await this.performHeadScan(player.entity, Math.random() < .42);
    } else if (gesture === "look_around") {
      const yaw = bot.entity.yaw + randomBetween(-.85, .85);
      const point = bot.entity.position.offset(-Math.sin(yaw) * 4, randomBetween(.5, 2), -Math.cos(yaw) * 4);
      await this.smoothLookAtPoint(point);
      await delay(randomBetween(140, 320));
      await this.lookAt(player.entity);
    } else if (gesture === "side_step" || gesture === "circle") {
      await this.ensurePlayerDistance(this.playerSidePoint(player.entity, gesture === "circle" ? 2 : 2.5), 1);
      await this.lookAtPlayerView(player.entity, .24);
    } else if (gesture === "step_closer") {
      await this.ensurePlayerDistance(player.entity.position, 1.8);
      await this.lookAtPlayerView(player.entity, .24);
    } else if (gesture === "hold_ground") {
      this.stopMovement();
      await this.lookAtPlayerView(player.entity, .25);
    }

    const gestureBehavior = gesture === "jump" ? "playing" : gesture === "wave" ? "greeting" : "inspecting";
    this.emitEvent("bot_social_gesture", {
      player: player.name,
      gesture,
      behavior: gestureBehavior,
      text: `Bot 对 ${player.name} 做出了自主社交动作 ${gesture}`
    });
  }

  async performHeadScan(entity, wide = false) {
    if (!this.bot?.entity || !entity?.position) return;
    const height = entity.height ?? 1.8;
    const center = entity.position.offset(0, height * .86, 0);
    const spread = wide ? .9 : .55;
    const sideX = Math.cos(entity.yaw || 0) * spread;
    const sideZ = -Math.sin(entity.yaw || 0) * spread;
    await this.smoothLookAtPoint(center.offset(sideX, wide ? .28 : .14, sideZ));
    await delay(randomBetween(110, 250));
    await this.smoothLookAtPoint(center.offset(-sideX, wide ? -.18 : 0, -sideZ));
    await delay(randomBetween(100, 220));
    await this.smoothLookAtPoint(center);
  }

  async ensurePlayerDistance(position, distance = 2) {
    if (!position || !this.bot?.entity) return false;
    if (this.bot.entity.position.distanceTo(position) <= distance + .35) return true;
    try {
      await this.gotoNear(position, distance, 5200);
      return true;
    } catch (error) {
      this.logger.warn("social_approach_failed", { error });
      return false;
    }
  }

  async positionForGift(entity, desiredDistance = 2) {
    const bot = this.bot;
    if (!bot?.entity || !entity?.position) return false;
    const currentDistance = bot.entity.position.distanceTo(entity.position);
    if (currentDistance >= desiredDistance - .3 && currentDistance <= desiredDistance + .35) return true;
    let dx = bot.entity.position.x - entity.position.x;
    let dz = bot.entity.position.z - entity.position.z;
    const length = Math.hypot(dx, dz);
    if (length < .05) {
      dx = Math.sin(entity.yaw || 0);
      dz = Math.cos(entity.yaw || 0);
    } else {
      dx /= length;
      dz /= length;
    }
    const target = entity.position.offset(dx * desiredDistance, 0, dz * desiredDistance);
    try {
      await this.gotoNear(target, .35, 5200);
    } catch (error) {
      this.logger.warn("gift_position_failed", { player: entity.username, error });
      return false;
    }
    const finalDistance = bot.entity.position.distanceTo(entity.position);
    return finalDistance >= desiredDistance - .45 && finalDistance <= desiredDistance + .55;
  }

  approachPlayer(entity, desiredDistance = 2) {
    const bot = this.bot;
    if (!bot?.entity || !entity?.position) return;
    if (bot.entity.position.distanceTo(entity.position) <= desiredDistance + .35) {
      bot.pathfinder.setGoal(null);
      return;
    }
    this.configureMovements();
    bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalNear(
      Math.floor(entity.position.x),
      Math.floor(entity.position.y),
      Math.floor(entity.position.z),
      desiredDistance
    ));
  }

  async moveIntoPlayerView(entity, distance = 2.6) {
    const bot = this.bot;
    if (!bot?.entity || !entity?.position) return false;
    const yaw = entity.yaw || 0;
    const target = entity.position.offset(-Math.sin(yaw) * distance, 0, -Math.cos(yaw) * distance);
    return this.ensurePlayerDistance(target, 1);
  }

  moveBesidePlayer(entity, desiredDistance = 2.3) {
    const bot = this.bot;
    if (!bot?.entity || !entity?.position) return;
    const target = this.playerSidePoint(entity, desiredDistance);
    this.configureMovements();
    bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalNear(
      Math.floor(target.x),
      Math.floor(entity.position.y),
      Math.floor(target.z),
      1
    ));
  }

  playerSidePoint(entity, desiredDistance = 2.3) {
    const bot = this.bot;
    const baseAngle = Math.atan2(bot.entity.position.z - entity.position.z, bot.entity.position.x - entity.position.x);
    const angle = baseAngle + (Math.random() < .5 ? -1 : 1) * randomBetween(.65, 1.05);
    return entity.position.offset(Math.cos(angle) * desiredDistance, 0, Math.sin(angle) * desiredDistance);
  }

  pointAlongPlayerGaze(entity, distance) {
    const pitch = entity.pitch || 0;
    const yaw = entity.yaw || 0;
    return entity.position.offset(
      -Math.sin(yaw) * Math.cos(pitch) * distance,
      (entity.height ?? 1.8) * .9 + Math.sin(pitch) * distance,
      -Math.cos(yaw) * Math.cos(pitch) * distance
    );
  }

  findBestFood(emergency = false) {
    const bot = this.bot;
    if (!bot?.inventory?.items || !bot.registry?.foodsByName) return null;
    const foods = bot.inventory.items().filter((item) => bot.registry.foodsByName[item.name]);
    if (!foods.length) return null;
    const safe = foods.filter((item) => !/(?:rotten_flesh|poisonous_potato|spider_eye|pufferfish)/.test(item.name));
    const candidates = emergency || !safe.length ? foods : safe;
    const deficit = Math.max(1, 20 - (Number(bot.food) || 0));
    return candidates
      .slice()
      .sort((a, b) => {
        const aPoints = bot.registry.foodsByName[a.name]?.foodPoints || 0;
        const bPoints = bot.registry.foodsByName[b.name]?.foodPoints || 0;
        const aWaste = Math.max(0, aPoints - deficit);
        const bWaste = Math.max(0, bPoints - deficit);
        if (emergency) return bPoints - aPoints;
        return aWaste - bWaste || aPoints - bPoints;
      })[0] || null;
  }

  async eatAvailableFood() {
    const bot = this.bot;
    if (!bot?.entity || this.eating) return;
    if (Date.now() < this.nextEatAttemptAt) return;
    this.nextEatAttemptAt = Date.now() + 3500;
    const food = this.findBestFood((bot.food ?? 20) <= 5 || (bot.health ?? 20) <= 8);
    if (!food) {
      this.logger.warn("hungry_without_food", { food: bot.food, inventoryItems: bot.inventory.items().length });
      this.setBehavior(Behavior.IDLE, "hungry_without_food");
      return;
    }
    this.eating = true;
    this.stopMovement();
    this.setBehavior(Behavior.EATING, "hungry");
    try {
      await bot.equip(food, "hand");
      await bot.consume();
      this.emitEvent("bot_eating", { text: `饥饿时自主吃了 ${food.displayName || food.name}` });
    } catch (error) {
      this.logger.warn("eat_failed", { error, item: food.name });
      this.emitEvent("command_error", { text: `自主进食失败：${error.message}` });
    } finally {
      this.eating = false;
      this.setBehavior(Behavior.IDLE, "finished_eating");
    }
  }

  isBotOnFire() {
    const entity = this.bot?.entity;
    if (!entity) return false;
    const metadataFlags = typeof entity.metadata?.[0] === "number"
      ? entity.metadata[0]
      : Number(entity.metadata?.[0]?.value);
    const metadataOnFire = Number.isFinite(metadataFlags) && (metadataFlags & 0x01) !== 0;
    const booleanOnFire = entity.onFire === true || entity.onFire === 1 || entity.isOnFire === true || entity.isOnFire === 1;
    const fireTicks = Number(entity.fireTicks);
    let fireBlock = null;
    try {
      const position = entity.position?.floored?.();
      if (position && this.bot?.blockAt) {
        const blocks = [position, position.offset(0, 1, 0), position.offset(0, -1, 0)]
          .map((point) => this.bot.blockAt(point));
        fireBlock = blocks.find((block) => /^(?:fire|soul_fire)$/.test(block?.name || "")) || null;
      }
    } catch {
      fireBlock = null;
    }
    const onFire = metadataOnFire || booleanOnFire || (Number.isFinite(fireTicks) && fireTicks > 0) || Boolean(fireBlock);
    if (onFire) {
      this.logger.debug("fire_detected", {
        metadataFlags: Number.isFinite(metadataFlags) ? metadataFlags : null,
        metadataOnFire,
        booleanOnFire,
        fireTicks: Number.isFinite(fireTicks) ? fireTicks : null,
        fireBlock: fireBlock?.name || null
      });
    }
    return onFire;
  }

  findInventoryItem(names) {
    const wanted = new Set(Array.isArray(names) ? names : [names]);
    return this.bot?.inventory?.items?.().find((item) => wanted.has(item.name)) || null;
  }

  findNearbyLiquid(names = ["water", "flowing_water", "lava", "flowing_lava"], maxDistance = 10) {
    const block = this.findNearestBlock(names, maxDistance);
    return block && !/(?:lava|flowing_lava)/.test(block.name || "") ? block : null;
  }

  async extinguishFire() {
    const bot = this.bot;
    if (!bot?.entity || this.busy) return false;
    this.busy = true;
    this.stopMovement();
    this.setBehavior(Behavior.CAUTIOUS, "on_fire_extinguishing");
    try {
      let waterBucket = this.findInventoryItem("water_bucket");
      const emptyBucket = this.findInventoryItem("bucket");
      const nearbyWater = this.findNearbyLiquid(["water"], 12);
      if (!waterBucket && emptyBucket && nearbyWater && typeof bot.activateBlock === "function") {
        await bot.equip(emptyBucket, "hand");
        await this.smoothLookAtPoint(nearbyWater.position.offset(.5, .5, .5));
        await bot.activateBlock(nearbyWater);
        await delay(220);
        waterBucket = this.findInventoryItem("water_bucket");
      }
      if (waterBucket && typeof bot.activateBlock === "function") {
        await bot.equip(waterBucket, "hand");
        const placement = this.findBucketPlacement();
        if (!placement) throw new Error("no_safe_water_placement");
        await this.smoothLookAtPoint(placement.target.offset(.5, .35, .5));
        await bot.activateBlock(placement.reference);
        await delay(420);
        await delay(420);
        // Pick the placed water back up once the fire is gone, preserving the
        // bucket instead of leaving a permanent puddle at the bot's feet.
        const reclaimed = this.findInventoryItem("bucket");
        const placedWater = this.findNearestBlock(["water", "flowing_water"], 4);
        if (!this.isBotOnFire() && reclaimed && placedWater && typeof bot.activateBlock === "function") {
          await bot.equip(reclaimed, "hand");
          await this.smoothLookAtPoint(placedWater.position.offset(.5, .5, .5));
          await bot.activateBlock(placedWater);
          await delay(220);
        }
        this.emitEvent("bot_extinguishing", { text: "着火后使用水桶灭火并回收了水" });
        return true;
      }
      if (nearbyWater) {
        await this.gotoNear(nearbyWater.position, 1, 4200);
        await delay(900);
        this.stopMovement();
        this.emitEvent("bot_extinguishing", { text: "着火后主动寻找水源灭火" });
        return true;
      }
      this.logger.warn("extinguish_failed", { reason: "no_water_or_bucket" });
      return false;
    } catch (error) {
      this.logger.warn("extinguish_failed", { error });
      return false;
    } finally {
      this.busy = false;
      if (this.behavior.name === Behavior.CAUTIOUS) this.setBehavior(Behavior.IDLE, "extinguish_finished");
    }
  }

  isTrappedInWeb() {
    const entity = this.bot?.entity;
    if (entity?.isInWeb || entity?.inWeb) return true;
    const position = entity?.position?.floored?.();
    if (!position || !this.bot?.blockAt) return false;
    try {
      return /(?:cobweb|web)$/.test(this.bot.blockAt(position)?.name || "");
    } catch {
      return false;
    }
  }

  async cutNearbyWeb() {
    const bot = this.bot;
    const sword = chooseBestWeapon(bot?.inventory?.items?.() || []);
    if (!bot?.entity || !sword || typeof bot.dig !== "function") return false;
    let web = null;
    try {
      const position = bot.entity.position.floored();
      const candidates = [position, position.offset(1, 0, 0), position.offset(-1, 0, 0), position.offset(0, 1, 0), position.offset(0, -1, 0), position.offset(0, 0, 1), position.offset(0, 0, -1)];
      web = candidates.map((point) => bot.blockAt(point)).find((block) => /(?:cobweb|web)$/.test(block?.name || ""));
    } catch {
      web = null;
    }
    if (!web) return false;
    this.busy = true;
    try {
      this.stopMovement();
      await bot.equip(sword, "hand");
      await this.smoothLookAtPoint(web.position.offset(.5, .5, .5));
      await bot.dig(web, true);
      this.emitEvent("bot_cut_web", { text: "被蜘蛛网困住后用剑清理了蜘蛛网" });
      return true;
    } catch (error) {
      this.logger.debug("cut_web_failed", { error });
      return false;
    } finally {
      this.busy = false;
    }
  }

  isPlayerFishing(entity) {
    return Boolean(entity?.heldItem?.name === "fishing_rod" || entity?.equipment?.some?.((item) => item?.name === "fishing_rod"));
  }

  findFishingWater(playerEntity, maxDistance = 10) {
    const bot = this.bot;
    if (!bot?.entity || !playerEntity?.position || typeof bot.findBlocks !== "function") return null;
    const ids = ["water", "flowing_water"]
      .map((name) => bot.registry?.blocksByName?.[name]?.id)
      .filter(Number.isFinite);
    if (!ids.length) return null;
    const positions = bot.findBlocks({ matching: ids, maxDistance: 14, count: 80 }) || [];
    return positions
      .map((position) => bot.blockAt(position))
      .filter((block) => block?.position && bot.entity.position.distanceTo(block.position) <= maxDistance &&
        playerEntity.position.distanceTo(block.position) <= 9 &&
        ["water", "flowing_water"].includes(block.name))
      .filter((block) => {
        const above = bot.blockAt(block.position.offset(0, 1, 0));
        return above && (above.name === "air" || above.boundingBox === "empty");
      })
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0] || null;
  }

  cancelFishingBobber() {
    const bot = this.bot;
    if (!bot?._client?.emit) return;
    const bobber = Object.values(bot.entities || {}).find((entity) =>
      entity?.name === "fishing_bobber" || entity?.displayName === "Fishing Bobber"
    );
    if (!bobber?.id) return;
    // Mineflayer's fishing plugin cancels its pending fish task when it sees
    // the bobber destruction packet. This keeps a departed player from
    // leaving a hidden fishing promise active until the next bite.
    bot._client.emit("entity_destroy", { entityIds: [bobber.id] });
    this.logger.debug("fishing_bobber_cancelled", { bobberId: bobber.id });
  }

  async fishAlongsidePlayer(player) {
    const bot = this.bot;
    const rod = this.findInventoryItem("fishing_rod");
    if (!bot?.entity || !rod || !player?.entity || this.busy || typeof bot.fish !== "function") return false;
    this.busy = true;
    this.fishingWithPlayer = player.name;
    this.nextFishingAt = Date.now() + 9000;
    this.setBehavior(Behavior.WORKING, "fishing_alongside_player", player.name);
    try {
      await bot.equip(rod, "hand");
      for (let cast = 0; cast < 3; cast += 1) {
        const current = bot.players?.[player.name]?.entity;
        if (!current || !this.isPlayerFishing(current) || bot.entity.position.distanceTo(current.position) > 13) break;
        const water = this.findFishingWater(current, 10);
        if (!water) {
          this.logger.debug("fishing_water_not_found", { player: player.name });
          break;
        }
        await this.smoothLookAtPoint(water.position.offset(.5, .12, .5));
        // Mineflayer's fishing task casts the bobber and only activates the
        // rod again after fishing particles confirm a bite. This avoids
        // retracting the line merely because a fixed timer elapsed.
        const fishing = bot.fish();
        const partnerCheck = (async () => {
          const deadline = Date.now() + 11000;
          while (Date.now() < deadline) {
            const partner = bot.players?.[player.name]?.entity;
            if (!partner || !this.isPlayerFishing(partner) || bot.entity.position.distanceTo(partner.position) > 13) return "left";
            await delay(250);
          }
          return "continue";
        })();
        const result = await Promise.race([
          fishing.then(() => "caught").catch(() => "cancelled"),
          partnerCheck
        ]);
        if (result === "left") break;
        if (result === "caught") {
          this.emitEvent("bot_fishing_catch", { text: `在水面钓到了一条鱼`, player: player.name });
        }
        // Calling fish() again cancels any timed-out fishing task before the
        // next cast, as supported by Mineflayer's fishing plugin.
      }
      this.emitEvent("bot_fishing", { text: `跟随 ${player.name} 一起钓鱼`, player: player.name });
      return true;
    } catch (error) {
      this.logger.debug("fishing_alongside_failed", { error });
      return false;
    } finally {
      this.cancelFishingBobber();
      bot.deactivateItem?.();
      this.fishingWithPlayer = null;
      this.busy = false;
      if (this.behavior.name === Behavior.WORKING) this.setBehavior(Behavior.IDLE, "fishing_finished");
    }
  }

  async eatNearbyCake(cake) {
    const bot = this.bot;
    if (!bot?.entity || !cake || bot.food >= 20 || typeof bot.activateBlock !== "function") return false;
    this.busy = true;
    try {
      this.setBehavior(Behavior.EATING, "nearby_cake");
      await this.gotoNear(cake.position, 2, 4200);
      const current = bot.blockAt(cake.position);
      if (!current || current.name !== "cake") return false;
      await this.smoothLookAtPoint(current.position.offset(.5, .45, .5));
      await bot.activateBlock(current);
      this.emitEvent("bot_eating", { text: "附近有蛋糕时自主食用了一口蛋糕", item: "cake" });
      return true;
    } catch (error) {
      this.logger.debug("cake_eat_failed", { error });
      return false;
    } finally {
      this.busy = false;
      if (this.behavior.name === Behavior.EATING) this.setBehavior(Behavior.IDLE, "cake_finished");
    }
  }

  async performPlayfulPlayerInteraction(player) {
    const bot = this.bot;
    if (!bot?.entity || !player?.entity || player.distance < 1.8 || player.distance > 7) return false;
    const rod = this.findInventoryItem("fishing_rod");
    const snowball = this.findInventoryItem("snowball");
    const modes = ["punch", ...(rod ? ["rod"] : []), ...(snowball ? ["snowball"] : [])];
    const mode = randomItem(modes);
    if (!mode) return false;
    try {
      await this.smoothLookAtPoint(player.entity.position.offset(0, .9, 0));
      if (mode === "punch") {
        const held = bot.heldItem;
        await bot.unequip?.("hand");
        bot.attack(player.entity);
        if (held && bot.inventory.items().some((item) => item.type === held.type)) await bot.equip(held, "hand");
      } else {
        const item = mode === "rod" ? rod : snowball;
        await bot.equip(item, "hand");
        bot.activateItem();
        if (mode === "rod") {
          const hookDeadline = Date.now() + 1500;
          let hooked = false;
          while (Date.now() < hookDeadline) {
            const bobber = Object.values(bot.entities || {}).find((entity) =>
              entity?.name === "fishing_bobber" || entity?.displayName === "Fishing Bobber"
            );
            const target = bot.entities?.[player.entity.id] || player.entity;
            if (bobber?.position && target?.position && bobber.position.distanceTo(target.position) <= 2.4) {
              hooked = true;
              break;
            }
            await delay(80);
          }
          this.logger.debug("playful_rod_hook", { player: player.name, hooked });
        } else {
          await delay(randomBetween(180, 420));
        }
        bot.deactivateItem?.();
      }
      this.setBehavior(Behavior.PLAYING, `playful_${mode}`, player.name);
      this.emitEvent("bot_playful_attack", { text: `和 ${player.name} 进行了一次小互动`, player: player.name, mode });
      return true;
    } catch (error) {
      this.logger.debug("playful_interaction_failed", { error });
      return false;
    }
  }

  findNearbyPassiveEntities(names, maxDistance = 8) {
    const bot = this.bot;
    const wanted = new Set(Array.isArray(names) ? names : [names]);
    return Object.values(bot?.entities || {})
      .filter((entity) => entity?.position && wanted.has(entity.name) && entity.id !== bot.entity?.id &&
        bot.entity.position.distanceTo(entity.position) <= maxDistance)
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  }

  async performAnimalCare() {
    const bot = this.bot;
    if (!bot?.entity || Date.now() < this.nextAnimalCareAt) return false;
    const shears = this.findInventoryItem("shears");
    const sheep = this.findNearbyPassiveEntities("sheep", 8)[0];
    if (shears && sheep && Math.random() < .45) {
      this.nextAnimalCareAt = Date.now() + 16000;
      try {
        this.busy = true;
        await this.gotoNear(sheep.position, 2, 4000);
        await bot.equip(shears, "hand");
        await this.smoothLookAtPoint(sheep.position.offset(0, .8, 0));
        await bot.useOn(sheep);
        this.emitEvent("bot_animal_care", { text: "自主帮羊剪了羊毛", animal: "sheep", action: "shear" });
        return true;
      } catch (error) {
        this.logger.debug("shear_failed", { error });
      } finally {
        this.busy = false;
      }
    }

    const foodMap = {
      cow: ["wheat"], sheep: ["wheat"], goat: ["wheat"],
      pig: ["carrot", "potato", "beetroot"],
      chicken: ["wheat_seeds", "beetroot_seeds", "melon_seeds", "pumpkin_seeds"]
    };
    for (const [animal, foods] of Object.entries(foodMap)) {
      const animals = this.findNearbyPassiveEntities(animal, 9);
      const feed = foods.map((name) => this.findInventoryItem(name)).find(Boolean);
      if (animals.length < 3 || !feed || Math.random() >= .22) continue;
      this.nextAnimalCareAt = Date.now() + 18000;
      try {
        this.busy = true;
        await this.gotoNear(animals[0].position, 2, 4200);
        await bot.equip(feed, "hand");
        for (const target of animals.slice(0, 2)) {
          const current = bot.entities[target.id] || target;
          if (!current?.position) continue;
          await this.smoothLookAtPoint(current.position.offset(0, .7, 0));
          await bot.useOn(current);
          await delay(160);
        }
        this.emitEvent("bot_animal_care", { text: `自主喂养了附近的${animal}`, animal, action: "breed" });
        return true;
      } catch (error) {
        this.logger.debug("breed_failed", { animal, error });
      } finally {
        this.busy = false;
      }
    }
    this.nextAnimalCareAt = Date.now() + 5000;
    return false;
  }

  findBucketPlacement() {
    const bot = this.bot;
    const origin = bot?.entity?.position?.floored?.();
    if (!origin || !bot?.blockAt) return null;
    const candidates = [origin.offset(1, 0, 0), origin.offset(-1, 0, 0), origin.offset(0, 0, 1), origin.offset(0, 0, -1), origin.offset(0, 1, 0)];
    for (const target of candidates) {
      const block = bot.blockAt(target);
      const below = bot.blockAt(target.offset(0, -1, 0));
      if (block?.name === "air" && below && below.boundingBox === "block") return { target, reference: below };
    }
    const current = bot.blockAt(origin);
    const below = bot.blockAt(origin.offset(0, -1, 0));
    if (current?.name === "air" && below?.boundingBox === "block") {
      return { target: origin, reference: below };
    }
    return null;
  }

  async useBucketAction() {
    const bot = this.bot;
    if (!bot?.entity || Date.now() < this.nextBucketActionAt) return false;
    const empty = this.findInventoryItem("bucket");
    const water = this.findInventoryItem("water_bucket");
    const lava = this.findInventoryItem("lava_bucket");
    if (!empty && !water && !lava) return false;
    this.nextBucketActionAt = Date.now() + 22000;
    try {
      this.busy = true;
      if (empty) {
        // Buckets can collect source blocks, not flowing liquid blocks.
        const liquid = this.findNearestBlock(["water", "lava"], 10);
        if (!liquid) return false;
        if (/(?:lava|flowing_lava)/.test(liquid.name || "") && this.closestPlayer(6)) return false;
        await this.gotoNear(liquid.position, 2, 4200);
        await bot.equip(empty, "hand");
        await this.smoothLookAtPoint(liquid.position.offset(.5, .5, .5));
        await bot.activateBlock(liquid);
        await delay(300);
        const filled = this.findInventoryItem(/(?:lava|flowing_lava)/.test(liquid.name || "") ? "lava_bucket" : "water_bucket");
        if (!filled) {
          this.logger.debug("bucket_collect_failed", { liquid: liquid.name, position: liquid.position });
          return false;
        }
        this.emitEvent("bot_bucket", { text: /lava/.test(liquid.name || "") ? "自主用桶取了一些岩浆" : "自主用桶取了一些水", action: /lava/.test(liquid.name || "") ? "fill_lava" : "fill_water" });
        return true;
      }
      const placement = this.findBucketPlacement();
      if (!placement) return false;
      // Water is safe for an occasional autonomous action; lava is only
      // placed when there is no player nearby and never at the bot's feet.
      if (lava && this.closestPlayer(5)) return false;
      const item = water || lava;
      await bot.equip(item, "hand");
      await this.smoothLookAtPoint(placement.target.offset(.5, .35, .5));
      await bot.activateBlock(placement.reference);
      this.emitEvent("bot_bucket", { text: water ? "自主倒出了一些水" : "自主倒出了一些岩浆", action: water ? "pour_water" : "pour_lava" });
      return true;
    } catch (error) {
      this.logger.debug("bucket_action_failed", { error });
      return false;
    } finally {
      this.busy = false;
    }
  }

  async performWorldAction() {
    const bot = this.bot;
    if (!bot?.entity || bot.vehicle || this.busy) return;
    this.busy = true;
    try {
      if (Math.random() < .24 && await this.performAnimalCare()) return;
      if (Math.random() < .18 && await this.useBucketAction()) return;
      const nearbyLog = this.findNearestAccessibleBlock(this.logBlockNames());
      const nearbyStone = this.findNearestAccessibleBlock(["stone", "cobblestone", "deepslate"]);
      const tableBlock = this.findNearestBlock(["crafting_table"], 8);
      const items = bot.inventory.items();
      const inventory = summarizeInventory(items);
      const interactiveBlock = this.findNearestInteractiveBlock();
      const containerBlock = this.config.mcContainerActions ? this.findNearestContainer() : null;
      const randomMineable = this.findRandomMineableBlock();
      const placeableNames = this.randomPlaceableNames();
      const nearbyBed = !bot.time.isDay ? this.findNearestBlock(this.bedBlockNames(), 12) : null;
      const nearbyEntity = this.findNearbyEntity();
      const giftTarget = this.closestPlayer(8);
      const armorItems = this.armorItems();
      const droppable = items.some((item) => item.count > 1);
      const usable = this.usableItems().length > 0;
      const openAction = chooseOpenWorldAction({
        hasInteractiveBlock: Boolean(interactiveBlock),
        hasContainer: Boolean(containerBlock),
        inventoryItems: items.length,
        freeSlots: bot.inventory.emptySlotCount(),
        hasDroppableItem: droppable,
        hasPlayerToGift: Boolean(giftTarget),
        hasUsableItem: usable,
        hasPlaceableItem: placeableNames.length > 0,
        hasMineableBlock: Boolean(randomMineable),
        hasCraftingTable: Boolean(tableBlock)
        ,hasBedAtNight: Boolean(nearbyBed)
        ,hasNearbyEntity: Boolean(nearbyEntity)
        ,hasArmor: armorItems.length > 0
        ,miningFrequency: this.config.mcMiningFrequency
        ,placementFrequency: this.config.mcPlacementFrequency
      });
      let plan = chooseWorldAction({
        ...inventory,
        hasPlacedTable: Boolean(tableBlock),
        nearbyLog: Boolean(nearbyLog),
        nearbyStone: Boolean(nearbyStone)
      });
      const planFrequency = /^mine_/.test(plan.action)
        ? configFrequency(this.config.mcMiningFrequency, 1, 0, 3)
        : /^(?:place_|build_)/.test(plan.action)
          ? configFrequency(this.config.mcPlacementFrequency, 1, 0, 3)
          : 1;
      if (planFrequency <= 0 || planFrequency < 1 && Math.random() > planFrequency) {
        plan = { action: "micro_action", reason: "configured_action_frequency" };
      }
      const structureBlueprint = chooseStructureBlueprint();
      const structureMaterials = this.structureMaterials(placeableNames);
      const structureSite = structureMaterials.total >= structureBlueprint.offsets.length
        ? this.findStructureSite(structureBlueprint)
        : null;
      const useOpenAction = Math.random() < this.config.mcBoldness && openAction !== "micro_action";
      this.logger.info("world_action_planned", {
        selected: useOpenAction ? openAction : plan.action,
        openAction,
        progressionAction: plan.action,
        reason: useOpenAction ? "bold_open_action" : plan.reason,
        nearbyLog: Boolean(nearbyLog),
        nearbyStone: Boolean(nearbyStone),
        nearbyEntity: nearbyEntity?.name || null,
        giftTarget: giftTarget?.name || null,
        structureReady: Boolean(structureSite),
        structureKind: structureBlueprint.kind
      });

      const structureAllowed = plan.action === "place_block" || plan.action === "micro_action";
      const placementFrequency = configFrequency(this.config.mcPlacementFrequency, 1, 0, 3);
      const structureChance = Math.min(.48, (.08 + Math.max(0, Number(this.config.mcBoldness) || 0) * .14) * placementFrequency);
      if (structureSite && structureAllowed && Math.random() < structureChance) {
        await this.buildRandomStructure(structureBlueprint, structureSite, structureMaterials, "random_structure");
        return;
      }

      if (useOpenAction) {
        if (openAction === "interact_block") await this.interactWithBlock(interactiveBlock);
        else if (openAction === "container_store") await this.useContainer(containerBlock, "store");
        else if (openAction === "container_withdraw") await this.useContainer(containerBlock, "withdraw");
        else if (openAction === "toss_item") await this.tossRandomItem(giftTarget);
        else if (openAction === "use_item") await this.useRandomItem();
        else if (openAction === "place_random") await this.placeInventoryBlock(placeableNames, "spontaneous_building");
        else if (openAction === "mine_random") await this.mineBlock(randomMineable, "curious_mining");
        else if (openAction === "craft_random") await this.craftFirstAvailable(this.randomCraftCandidates(), tableBlock, "creative_crafting");
        else if (openAction === "sleep") await this.sleepInBed(nearbyBed);
        else if (openAction === "interact_entity") await this.interactWithEntity(nearbyEntity);
        else if (openAction === "equip_armor") await this.equipRandomArmor(armorItems);
      } else if (plan.action === "mine_log") await this.mineBlock(nearbyLog, plan.reason);
      else if (plan.action === "mine_stone") await this.mineBlock(nearbyStone, plan.reason);
      else if (plan.action === "craft_planks") await this.craftFirstAvailable(this.plankItemNames(), null, plan.reason);
      else if (plan.action === "craft_table") await this.craftFirstAvailable(["crafting_table"], null, plan.reason);
      else if (plan.action === "place_table") await this.placeInventoryBlock(["crafting_table"], plan.reason);
      else if (plan.action === "craft_sticks") await this.craftFirstAvailable(["stick"], null, plan.reason);
      else if (plan.action === "craft_pickaxe") await this.craftFirstAvailable(
        ["wooden_pickaxe", "stone_pickaxe"],
        tableBlock,
        plan.reason
      );
      else if (plan.action === "place_block") await this.placeInventoryBlock(
        placeableNames,
        plan.reason
      );
      else await this.performMicroAction();
    } catch (error) {
      this.logger.warn("world_action_failed", { error, behavior: this.behavior.name });
      this.emitEvent("command_error", { text: `自主动作中断：${error.message}` });
      this.stopMovement();
    } finally {
      this.busy = false;
      this.scheduleNextWorldAction();
      if ([Behavior.MINING, Behavior.CRAFTING, Behavior.PLACING, Behavior.WORKING].includes(this.behavior.name)) {
        this.setBehavior(Behavior.IDLE, "work_cycle_finished");
      }
      const pending = this.pendingPlayerReaction;
      this.pendingPlayerReaction = null;
      if (pending && pending.expiresAt > Date.now()) {
        void this.reactToPlayerBehavior(pending.signal, pending.player, pending.detail);
      }
    }
  }

  async mineBlock(block, reason) {
    const bot = this.bot;
    if (!block || !this.isDigTargetCandidate(block)) return;
    this.configureMovements();
    await this.gotoNear(block.position, 2);
    const current = bot.blockAt(block.position);
    if (!current || current.name === "air" || !this.isDigTargetAccessible(current)) return;
    await this.equipToolFor(current);
    this.setBehavior(Behavior.MINING, reason);
    await this.smoothLookAtPoint(current.position.offset(.5, .5, .5));
    await delay(randomBetween(120, 360));
    this.markOwnBlockAction(current.position);
    await bot.dig(current, "ignore");
    let minedCount = 1;
    if (Math.random() < .38) {
      const extraTargets = this.findBatchMineTargets(current);
      for (const target of extraTargets.slice(0, 1 + Math.floor(Math.random() * 3))) {
        if (!bot?.entity || !this.isDigTargetCandidate(target)) break;
        this.configureMovements();
        await this.gotoNear(target.position, 2);
        const next = bot.blockAt(target.position);
        if (!next || next.name !== current.name || !this.isDigTargetAccessible(next)) continue;
        await this.equipToolFor(next);
        await this.smoothLookAtPoint(next.position.offset(.5, .5, .5));
        this.markOwnBlockAction(next.position);
        await delay(randomBetween(90, 260));
        await bot.dig(next, "ignore");
        minedCount += 1;
      }
    }
    this.emitEvent("bot_mining", {
      text: minedCount > 1 ? `自主连续挖掘 ${minedCount} 个 ${current.displayName || current.name}` : `自主挖掘 ${current.displayName || current.name}`,
      block: current.name,
      count: minedCount
    });
  }

  findBatchMineTargets(block) {
    const bot = this.bot;
    if (!bot?.findBlocks || !block?.position || !Number.isFinite(block.type)) return [];
    const positions = bot.findBlocks({ matching: block.type, maxDistance: 4, count: 8 });
    return positions
      .map((position) => bot.blockAt(position))
      .filter((candidate) => candidate && candidate.name === block.name &&
        this.isDigTargetAccessible(candidate))
      .sort((a, b) => a.position.distanceTo(block.position) - b.position.distanceTo(block.position));
  }

  async craftFirstAvailable(names, craftingTable, reason) {
    const bot = this.bot;
    let table = craftingTable;
    if (table && bot.entity.position.distanceTo(table.position) > 3) {
      this.configureMovements();
      await this.gotoNear(table.position, 2);
      table = bot.blockAt(table.position);
    }
    for (const name of names) {
      const item = bot.registry.itemsByName[name];
      if (!item) continue;
      const recipes = bot.recipesFor(item.id, null, 1, table || null);
      if (!recipes.length) continue;
      this.stopMovement();
      this.setBehavior(Behavior.CRAFTING, reason);
      await delay(randomBetween(220, 650));
      await bot.craft(recipes[0], 1, table || null);
      this.emitEvent("bot_crafting", { text: `自主制作 ${item.displayName || name}`, item: name });
      if (table && this.ownedCraftingTablePosition) {
        await this.reclaimCraftingTable(table);
      }
      return true;
    }
    return false;
  }

  async reclaimCraftingTable(table) {
    const bot = this.bot;
    if (!bot?.entity || !table?.position || !this.ownedCraftingTablePosition ||
      distanceBetweenPositions(table.position, this.ownedCraftingTablePosition) > .1) return false;
    const current = bot.blockAt(table.position);
    if (!current || current.name !== "crafting_table") return false;
    this.stopMovement();
    await this.equipToolFor(current);
    await this.smoothLookAtPoint(current.position.offset(.5, .5, .5));
    this.markOwnBlockAction(current.position);
    await delay(randomBetween(140, 360));
    await bot.dig(current, "ignore");
    this.ownedCraftingTablePosition = null;
    this.emitEvent("bot_mining", { text: "合成完成后回收了自有工作台", block: "crafting_table" });
    return true;
  }

  async placeInventoryBlock(names, reason) {
    const bot = this.bot;
    let item = names.map((name) => bot.inventory.items().find((entry) => entry.name === name)).find(Boolean);
    let placement = this.findPlacement();
    if (!item || !placement) return false;
    const itemName = item.name;
    const itemLabel = item.displayName || item.name;
    this.stopMovement();
    this.setBehavior(Behavior.PLACING, reason);
    const restrictedBatch = /(crafting_table|chest|barrel|furnace|hopper|dispenser|dropper|shulker)/.test(itemName);
    const batchCount = !restrictedBatch && Math.random() < .34 ? 2 + Math.floor(Math.random() * 3) : 1;
    let placedCount = 0;
    for (let index = 0; index < batchCount && placement; index += 1) {
      item = bot.inventory.items().find((entry) => entry.name === itemName && entry.count > 0);
      if (!item) break;
      await bot.equip(item, "hand");
      await this.smoothLookAtPoint(placement.reference.position.offset(.5, 1, .5));
      await delay(randomBetween(160, 440));
      const up = placement.reference.position.offset(0, 1, 0).minus(placement.reference.position);
      this.markOwnBlockAction(placement.target.position);
      await bot.placeBlock(placement.reference, up);
      if (item.name === "crafting_table") {
        this.ownedCraftingTablePosition = clonePosition(placement.target.position);
      }
      placedCount += 1;
      if (index + 1 < batchCount) {
        placement = this.findPlacement();
        await delay(randomBetween(90, 260));
      }
    }
    if (!placedCount) return false;
    this.emitEvent("bot_placing", {
      text: placedCount > 1 ? `自主连续放置 ${placedCount} 个 ${itemLabel}` : `自主放置 ${itemLabel}`,
      block: itemName,
      count: placedCount
    });
    return true;
  }

  structureMaterials(names = []) {
    const bot = this.bot;
    const allowed = new Set(names);
    const items = (bot?.inventory?.items?.() || [])
      .filter((item) => allowed.has(item.name) && item.count > 0)
      .filter((item) => this.isStructureMaterial(item.name));
    return {
      total: items.reduce((sum, item) => sum + item.count, 0),
      items: items.map((item) => ({ name: item.name, count: item.count }))
    };
  }

  isStructureMaterial(name) {
    const bot = this.bot;
    const block = bot?.registry?.blocksByName?.[name];
    if (!block || block.boundingBox !== "block") return false;
    return !/(?:air|water|lava|bedrock|portal|barrier|command_block|structure_block|jigsaw|spawner|chest|barrel|shulker|furnace|hopper|dispenser|dropper|sign|banner|torch|lantern|rail|button|lever|door|trapdoor|slab|stairs|fence|wall|glass_pane|chain|scaffolding|sand|gravel|concrete_powder|anvil|bed)$/.test(name);
  }

  toBlockVector(position) {
    const origin = this.bot?.entity?.position?.floored?.();
    if (!origin || !position) return null;
    return origin.offset(
      Math.floor(position.x) - origin.x,
      Math.floor(position.y) - origin.y,
      Math.floor(position.z) - origin.z
    );
  }

  findStructureSite(blueprint) {
    const bot = this.bot;
    const origin = bot?.entity?.position?.floored?.();
    if (!origin || !blueprint) return null;
    const candidates = [];
    for (let radius = 3; radius <= 6; radius += 1) {
      for (let index = 0; index < 10; index += 1) {
        const angle = (index / 10) * Math.PI * 2 + Math.random() * .28;
        candidates.push({
          x: Math.floor(origin.x + Math.cos(angle) * radius - blueprint.width / 2),
          y: origin.y,
          z: Math.floor(origin.z + Math.sin(angle) * radius - blueprint.depth / 2)
        });
      }
    }
    candidates.sort(() => Math.random() - .5);
    for (const site of candidates) {
      if (!this.withinWorkRadius({ x: site.x + blueprint.width / 2, y: site.y, z: site.z + blueprint.depth / 2 })) continue;
      if (this.isStructureSiteOpen(site, blueprint)) return site;
    }
    return null;
  }

  isStructureSiteOpen(site, blueprint) {
    const bot = this.bot;
    if (!bot?.blockAt || !site || !blueprint) return false;
    const center = {
      x: site.x + blueprint.width / 2,
      y: site.y,
      z: site.z + blueprint.depth / 2
    };
    if (distanceBetweenPositions(bot.entity.position, center) < 2.4) return false;
    const nearbyPlayer = Object.values(bot.entities || {}).some((entity) =>
      entity?.type === "player" && entity.id !== bot.entity.id && entity.position &&
      distanceBetweenPositions(entity.position, center) < Math.max(blueprint.width, blueprint.depth) / 2 + 1.5
    );
    if (nearbyPlayer) return false;

    for (let x = 0; x < blueprint.width; x += 1) {
      for (let z = 0; z < blueprint.depth; z += 1) {
        const floor = bot.blockAt(this.toBlockVector({ x: site.x + x, y: site.y - 1, z: site.z + z }));
        if (!floor || floor.boundingBox !== "block") return false;
        for (let y = 0; y < blueprint.height; y += 1) {
          const block = bot.blockAt(this.toBlockVector({ x: site.x + x, y: site.y + y, z: site.z + z }));
          if (block && block.boundingBox !== "empty" && block.name !== "air") return false;
        }
      }
    }
    return true;
  }

  async buildRandomStructure(blueprint, site, materials, reason) {
    const bot = this.bot;
    if (!bot?.entity || !blueprint || !site || !materials?.items?.length) return false;
    const remaining = new Map(materials.items.map((item) => [item.name, item.count]));
    this.stopMovement();
    this.setBehavior(Behavior.PLACING, reason);
    let placedCount = 0;
    let failedCount = 0;
    for (const offset of blueprint.offsets) {
      const targetPosition = this.toBlockVector({
        x: site.x + offset.x,
        y: site.y + offset.y,
        z: site.z + offset.z
      });
      if (!targetPosition || !this.withinWorkRadius(targetPosition)) continue;
      const current = bot.blockAt(targetPosition);
      if (current && current.boundingBox !== "empty" && current.name !== "air") continue;
      let material = this.pickRemainingStructureMaterial(remaining);
      if (!material) break;
      try {
        if (distanceBetweenPositions(bot.entity.position, targetPosition) > 4.4) {
          await this.gotoNear(targetPosition, 2.2, 4600);
        }
        const placement = this.findStructurePlacement(targetPosition);
        if (!placement) {
          failedCount += 1;
          if (failedCount >= 3) break;
          continue;
        }
        material = this.bot.inventory.items().find((item) => item.name === material && item.count > 0);
        if (!material) continue;
        await bot.equip(material, "hand");
        await this.smoothLookAtPoint(placement.reference.position.offset(.5, .5, .5));
        await delay(randomBetween(100, 260));
        const face = targetPosition.minus ? targetPosition.minus(placement.reference.position) : {
          x: targetPosition.x - placement.reference.position.x,
          y: targetPosition.y - placement.reference.position.y,
          z: targetPosition.z - placement.reference.position.z
        };
        this.markOwnBlockAction(targetPosition);
        await bot.placeBlock(placement.reference, face);
        remaining.set(material.name, Math.max(0, (remaining.get(material.name) || 1) - 1));
        placedCount += 1;
        failedCount = 0;
        await delay(randomBetween(80, 220));
      } catch (error) {
        failedCount += 1;
        this.logger.debug("structure_block_failed", { structure: blueprint.kind, target: targetPosition, error });
        if (failedCount >= 3) break;
      }
    }
    if (!placedCount) return false;
    this.emitEvent("bot_placing", {
      text: `自主搭建${blueprint.label}，放置了 ${placedCount} 个方块`,
      structure: blueprint.kind,
      structureLabel: blueprint.label,
      count: placedCount
    });
    return true;
  }

  pickRemainingStructureMaterial(remaining) {
    const available = [...remaining.entries()].filter(([, count]) => count > 0).map(([name]) => name);
    if (!available.length) return null;
    const processed = available.filter((name) => !isNaturallyObtainedBlock(name));
    return processed.length && Math.random() < .82 ? randomItem(processed) : randomItem(available);
  }

  findStructurePlacement(targetPosition) {
    const bot = this.bot;
    if (!targetPosition?.offset) return null;
    const directions = [
      [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]
    ].sort(() => Math.random() - .5);
    for (const [dx, dy, dz] of directions) {
      const referencePosition = targetPosition.offset(dx, dy, dz);
      const reference = bot.blockAt(referencePosition);
      if (reference?.boundingBox === "block") {
        return { reference, target: bot.blockAt(targetPosition) };
      }
    }
    return null;
  }

  async interactWithBlock(block) {
    const bot = this.bot;
    if (!block) return false;
    this.configureMovements();
    await this.gotoNear(block.position, 2);
    const current = bot.blockAt(block.position);
    if (!current) return false;
    this.setBehavior(Behavior.WORKING, "environment_interaction");
    await this.smoothLookAtPoint(current.position.offset(.5, .5, .5));
    await delay(randomBetween(140, 420));
    await bot.activateBlock(current);
    this.emitEvent("bot_interacting", { text: `与 ${current.displayName || current.name} 交互`, block: current.name });
    return true;
  }

  async useContainer(block, mode) {
    const bot = this.bot;
    if (!block) return false;
    this.configureMovements();
    await this.gotoNear(block.position, 2);
    const current = bot.blockAt(block.position);
    if (!current) return false;
    await this.smoothLookAtPoint(current.position.offset(.5, .5, .5));
    this.setBehavior(Behavior.WORKING, mode === "store" ? "storing_items" : "checking_container");
    const container = await bot.openContainer(current);
    try {
      if (mode === "store") {
        const candidates = bot.inventory.items().filter((item) => item.count > 1 && !item.name.endsWith("_pickaxe"));
        const item = randomItem(candidates);
        if (!item) return false;
        const count = Math.max(1, Math.floor(item.count * randomBetween(.25, .65)));
        await container.deposit(item.type, item.metadata, count, item.nbt);
        this.emitEvent("bot_container_store", { text: `向 ${current.name} 存入 ${count} 个 ${item.name}`, item: item.name, count });
      } else {
        const item = randomItem(container.containerItems());
        if (!item || bot.inventory.emptySlotCount() < 1) return false;
        const count = Math.max(1, Math.min(item.count, Math.ceil(randomBetween(1, Math.min(8, item.count)))));
        await container.withdraw(item.type, item.metadata, count, item.nbt);
        this.emitEvent("bot_container_withdraw", { text: `从 ${current.name} 取出 ${count} 个 ${item.name}`, item: item.name, count });
      }
      await delay(randomBetween(240, 720));
      return true;
    } finally {
      container.close();
    }
  }

  inventoryReliefCandidates() {
    const bot = this.bot;
    if (!bot?.inventory) return [];
    return bot.inventory.items()
      .filter((item) => isUnimportantInventoryItem(item, bot.registry?.foodsByName))
      .sort((a, b) => unimportantItemScore(b) - unimportantItemScore(a) || a.count - b.count);
  }

  async relieveInventoryPressure(containerBlock, player) {
    const bot = this.bot;
    const reliefSlots = Math.round(configFrequency(this.config.mcInventoryReliefSlots, 2, 0, 10));
    if (!bot?.entity || bot.inventory.emptySlotCount() > reliefSlots || this.busy) return false;
    const candidates = this.inventoryReliefCandidates();
    if (!candidates.length) {
      this.logger.debug("inventory_relief_skipped", { reason: "no_unimportant_items" });
      return false;
    }
    this.busy = true;
    try {
      // Containers are preferred because they preserve resources. A nearby
      // player is the fallback, and receives only low-value stacks.
      const preferContainer = Boolean(containerBlock && (!player || Math.random() < .72));
      if (preferContainer) {
        try {
          if (await this.storeReliefItems(containerBlock, candidates)) return true;
        } catch (error) {
          this.logger.debug("inventory_relief_container_failed", { error });
        }
      }
      if (player && await this.tossReliefItem(player, candidates)) return true;
      if (containerBlock && !preferContainer) return this.storeReliefItems(containerBlock, candidates);
      return false;
    } catch (error) {
      this.logger.warn("inventory_relief_failed", { error });
      return false;
    } finally {
      this.busy = false;
      if (this.behavior.name === Behavior.WORKING) this.setBehavior(Behavior.IDLE, "inventory_relief_finished");
    }
  }

  async storeReliefItems(block, candidates = this.inventoryReliefCandidates()) {
    const bot = this.bot;
    if (!block || !candidates.length) return false;
    await this.gotoNear(block.position, 2);
    const current = bot.blockAt(block.position);
    if (!current) return false;
    await this.smoothLookAtPoint(current.position.offset(.5, .5, .5));
    this.setBehavior(Behavior.WORKING, "relieving_inventory_to_container");
    const container = await bot.openContainer(current);
    let stored = 0;
    try {
      for (const item of candidates.slice(0, 2)) {
        const count = Math.max(1, item.count);
        await container.deposit(item.type, item.metadata, count, item.nbt);
        stored += count;
        if (bot.inventory.emptySlotCount() >= 4) break;
      }
    } finally {
      container.close();
    }
    if (!stored) return false;
    this.emitEvent("bot_container_store", {
      text: `背包接近装满，向 ${current.name} 存入了 ${stored} 个低价值物品`,
      count: stored,
      reason: "inventory_pressure"
    });
    return true;
  }

  async tossReliefItem(player, candidates = this.inventoryReliefCandidates()) {
    const bot = this.bot;
    const item = candidates[0];
    if (!player?.entity || !item || bot.entity.position.distanceTo(player.entity.position) > 8) return false;
    if (!await this.positionForGift(player.entity, 2)) return false;
    this.setBehavior(Behavior.WORKING, "relieving_inventory_to_player");
    await this.lookAtGiftTarget(player.entity);
    const count = Math.max(1, Math.min(item.count, 32));
    await bot.toss(item.type, item.metadata, count);
    this.emitEvent("bot_tossing", {
      text: `背包接近装满，向 ${player.name} 丢出了 ${count} 个 ${item.name}`,
      item: item.name,
      count,
      recipient: player.name,
      reason: "inventory_pressure"
    });
    return true;
  }

  async tossRandomItem(player) {
    const bot = this.bot;
    if (!player?.entity || bot.entity.position.distanceTo(player.entity.position) > 8) return false;
    const candidates = bot.inventory.items().filter((item) => item.count > 1 && !item.name.endsWith("_pickaxe"));
    const item = randomItem(candidates);
    if (!item) return false;
    const count = Math.max(1, Math.min(item.count - 1, Math.ceil(randomBetween(1, Math.min(4, item.count - 1)))));
    this.setBehavior(Behavior.WORKING, "tossing_item");
    if (!await this.positionForGift(player.entity, 2)) return false;
    // Aim at the player's lower torso/legs so the item drops in front of the
    // player instead of sailing over their head. The final target is still
    // smoothed through the normal camera pipeline.
    await this.lookAtGiftTarget(player.entity);
    await bot.toss(item.type, item.metadata, count);
    this.emitEvent("bot_tossing", {
      text: `向 ${player.name} 丢出了 ${count} 个 ${item.name}`,
      item: item.name,
      count,
      recipient: player.name
    });
    return true;
  }

  async useRandomItem() {
    const bot = this.bot;
    const item = randomItem(this.usableItems());
    if (!item) return false;
    this.setBehavior(Behavior.WORKING, "using_item");
    await bot.equip(item, "hand");
    if (bot.registry.foodsByName[item.name] && bot.food < 20) {
      await bot.consume();
    } else {
      await this.smoothLookAtPoint(bot.entity.position.offset(-Math.sin(bot.entity.yaw) * 6, randomBetween(1, 3), -Math.cos(bot.entity.yaw) * 6));
      bot.activateItem();
      await delay(randomBetween(180, 520));
      bot.deactivateItem();
    }
    this.emitEvent("bot_using_item", { text: `使用了 ${item.displayName || item.name}`, item: item.name });
    return true;
  }

  async sleepInBed(block) {
    const bot = this.bot;
    if (!block || bot.time.isDay) return false;
    this.configureMovements();
    await this.gotoNear(block.position, 2);
    await this.smoothLookAtPoint(block.position.offset(.5, .5, .5));
    this.setBehavior(Behavior.WORKING, "trying_to_sleep");
    try {
      await bot.sleep(bot.blockAt(block.position));
      this.emitEvent("bot_sleeping", { text: "夜晚自主选择睡觉" });
      return true;
    } catch (error) {
      if (this.behavior.name === Behavior.WORKING) this.setBehavior(Behavior.IDLE, "sleep_failed");
      throw error;
    }
  }

  async engageHostile(initialTarget, options = {}) {
    const bot = this.bot;
    const aggression = configFrequency(this.config.mcCombatAggression, 1, 0, 2);
    if (!bot?.entity || bot.vehicle || !initialTarget?.position || this.combatActive || aggression <= 0 ||
      !options.force && Date.now() < this.nextCombatAt) return false;
    this.combatActive = true;
    this.combatAbortRequested = false;
    const targetId = initialTarget.id;
    const combatStartedAt = Date.now();
    const combatEndsAt = combatStartedAt + 7500 + aggression * 1500;
    let attacked = false;
    let lastChaseAt = 0;
    let lastStrafeSide = "left";
    let shielding = false;
    let chasingWithPathfinder = false;
    let bestDistance = Infinity;
    let lastProgressAt = combatStartedAt;
    let exitReason = "time_slice_finished";

    try {
      await this.equipBestArmor();
      const weapon = chooseBestWeapon(bot.inventory.items());
      if (weapon) await bot.equip(weapon, "hand");
      this.configureMovements();
      this.setBehavior(Behavior.COMBAT, "hostile_detected");

      while (this.bot?.entity && !bot.vehicle && Date.now() < combatEndsAt && !this.combatAbortRequested) {
        const target = bot.entities[targetId];
        if (!target?.position || target.isValid === false || target.health <= 0 ||
          !isHostileMobName(target.name || target.displayName)) {
          exitReason = "target_gone";
          break;
        }
        const distance = bot.entity.position.distanceTo(target.position);
        const verticalGap = Math.abs(bot.entity.position.y - target.position.y);
        if (distance > 18) {
          exitReason = "target_too_far";
          break;
        }
        if (distance < bestDistance - .3) {
          bestDistance = distance;
          lastProgressAt = Date.now();
        }
        if (combatProgressExpired(Date.now(), lastProgressAt, distance, verticalGap)) {
          exitReason = "target_unreachable";
          break;
        }
        const targetName = String(target.name || target.displayName || "").toLowerCase();
        const criticalThreat = /(?:creeper|warden|ravager|wither|breeze)/.test(targetName);
        const panicDistance = distance <= 2.15;
        if (bot.health <= 4 && (criticalThreat || panicDistance)) {
          if (shielding) {
            bot.deactivateItem?.();
            shielding = false;
          }
          this.moveAwayFrom(target, 8);
          this.setBehavior(Behavior.COMBAT, "critical_health_repositioning");
          await delay(650);
          exitReason = "critical_health";
          break;
        }

        // Injured bots still fight when the situation is survivable. Keep a
        // little more separation, but do not end the combat loop solely on a
        // low-health threshold.
        const injured = bot.health <= 8;

        if (combatNeedsPathfinder(distance, verticalGap)) {
          // Let Pathfinder own all movement while closing distance. Manual
          // forward/jump controls fight Pathfinder and make the bot spin when
          // the target is above or below it.
          if (!chasingWithPathfinder) {
            bot.clearControlStates?.();
            chasingWithPathfinder = true;
          }
          if (Date.now() - lastChaseAt > 650 || !bot.pathfinder.goal) {
            const followRange = verticalGap > 1.25 ? .8 : 1.9 - aggression * .15;
            bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalFollow(target, followRange), true);
            lastChaseAt = Date.now();
          }
          if (this.hasShieldInOffhand() && (this.isRangedHostile(target) || bot.health <= 11) && !shielding &&
            typeof bot.activateItem === "function" && Math.random() < .72) {
            bot.activateItem(true);
            shielding = true;
          }
          await delay(scaleInterval(120, aggression));
          continue;
        }

        bot.pathfinder.setGoal(null);
        if (chasingWithPathfinder) {
          bot.clearControlStates?.();
          chasingWithPathfinder = false;
        }
        if (shielding) {
          bot.deactivateItem?.();
          shielding = false;
          await delay(90);
        }
        const lead = target.velocity
          ? target.position.offset((target.velocity.x || 0) * .12, (target.velocity.y || 0) * .06, (target.velocity.z || 0) * .12)
          : target.position;
        await this.smoothLookAtPoint(lead.offset(0, (target.height || 1) * .58, 0));

        // Do not stand still in melee range. Alternate a short strafe and
        // use an occasional jump while keeping enough room to swing.
        const now = Date.now();
        if (now - lastChaseAt > 700) {
          lastStrafeSide = lastStrafeSide === "left" ? "right" : "left";
          lastChaseAt = now;
        }
        bot.setControlState("forward", distance > (injured ? 2.35 : 2.15));
        bot.setControlState("back", distance < (injured ? 1.85 : 1.65));
        bot.setControlState(lastStrafeSide, true);
        bot.setControlState(lastStrafeSide === "left" ? "right" : "left", false);
        const hop = Boolean(bot.entity.onGround && Math.random() < (injured ? .08 : .16) + aggression * .12);
        bot.setControlState("jump", hop);
        bot.setControlState("sprint", false);
        bot.attack(target);
        attacked = true;
        await delay(Math.max(330, scaleInterval(randomBetween(420, 535), aggression)));
        bot.setControlState("jump", false);
      }
      if (this.combatAbortRequested) exitReason = "debug_stop";
      return attacked;
    } catch (error) {
      exitReason = "error";
      this.emitEvent("command_error", { text: `自动战斗中断：${error.message}` });
      return attacked;
    } finally {
      if (shielding) bot.deactivateItem?.();
      const remainingTarget = bot.entities?.[targetId];
      const targetAlive = Boolean(remainingTarget?.position && remainingTarget.isValid !== false && remainingTarget.health !== 0);
      const cooldownMs = combatRetryCooldown(targetAlive);
      this.nextCombatAt = Date.now() + cooldownMs;
      this.combatAbortRequested = false;
      this.combatActive = false;
      this.logger.info("combat_disengaged", {
        reason: exitReason,
        target: remainingTarget?.name || initialTarget.name || initialTarget.displayName || null,
        targetAlive,
        attacked,
        elapsedMs: Date.now() - combatStartedAt,
        retryInMs: Math.round(cooldownMs)
      });
      if (this.bot?.entity && this.behavior.name === Behavior.COMBAT) {
        this.stopMovement();
        this.setBehavior(Behavior.IDLE, `combat_${exitReason}`);
      }
    }
  }

  hasShieldInOffhand() {
    const bot = this.bot;
    if (!bot?.inventory || typeof bot.getEquipmentDestSlot !== "function") return false;
    const slot = bot.getEquipmentDestSlot("off-hand");
    return bot.inventory.slots?.[slot]?.name === "shield";
  }

  isRangedHostile(entity) {
    return /(?:skeleton|stray|bogged|pillager|ghast|blaze|witch|guardian|shulker)/.test(
      String(entity?.name || entity?.displayName || "").toLowerCase().replace(/\s+/g, "_")
    );
  }

  async interactWithEntity(entity) {
    const bot = this.bot;
    if (!entity?.position) return false;
    this.configureMovements();
    await this.gotoNear(entity.position, 2);
    await this.smoothLookAtPoint(entity.position.offset(0, entity.height ? entity.height * .7 : .8, 0));
    const hostile = isHostileMobName(entity.name || entity.displayName);
    if (hostile && bot.health > 12) {
      return this.engageHostile(entity);
    } else {
      bot.useOn(entity);
      this.setBehavior(Behavior.INSPECTING, "interacting_with_entity");
      this.emitEvent("bot_entity_interaction", { text: `接近并互动 ${entity.name || "生物"}`, entity: entity.name });
    }
    return true;
  }

  async equipRandomArmor(items = this.armorItems()) {
    return this.equipBestArmor(items);
  }

  async equipBestArmor(items = this.armorItems()) {
    const bot = this.bot;
    if (!bot?.entity) return false;
    const equipped = {};
    for (const destination of ["head", "torso", "legs", "feet"]) {
      equipped[destination] = bot.inventory.slots[bot.getEquipmentDestSlot(destination)] || null;
    }
    const upgrades = chooseArmorUpgrades(items, equipped);
    let changed = false;
    for (const { destination, item } of upgrades) {
      await bot.equip(item, destination);
      changed = true;
      this.emitEvent("bot_equipping", {
        text: `自动穿戴 ${item.displayName || item.name}`,
        item: item.name,
        slot: destination
      });
    }

    const shield = items.find((item) => item.name === "shield");
    if (shield && !bot.supportFeature?.("doesntHaveOffHandSlot")) {
      const offhand = bot.inventory.slots[bot.getEquipmentDestSlot("off-hand")];
      if (!offhand) {
        await bot.equip(shield, "off-hand");
        changed = true;
        this.emitEvent("bot_equipping", { text: "自动将盾牌装备到副手", item: "shield", slot: "off-hand" });
      }
    }
    if (changed) this.setBehavior(Behavior.WORKING, "equipping_best_armor");
    return changed;
  }

  findPlacement() {
    const bot = this.bot;
    const origin = bot?.entity?.position.floored();
    if (!origin) return null;
    const candidates = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]
      .sort(() => Math.random() - .5);
    for (const [dx, dz] of candidates) {
      const reference = bot.blockAt(origin.offset(dx, -1, dz));
      const target = reference ? bot.blockAt(reference.position.offset(0, 1, 0)) : null;
      if (reference?.boundingBox === "block" && target?.boundingBox === "empty" && this.withinWorkRadius(target.position)) {
        return { reference, target };
      }
    }
    return null;
  }

  async equipToolFor(block) {
    const bot = this.bot;
    const suffix = /(_log|_stem)$/.test(block.name) ? "_axe" : "_pickaxe";
    const rank = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
    const tools = bot.inventory.items().filter((item) => item.name.endsWith(suffix));
    tools.sort((a, b) => rank.indexOf(a.name.split(suffix)[0]) - rank.indexOf(b.name.split(suffix)[0]));
    if (tools[0]) await bot.equip(tools[0], "hand");
  }

  async performMicroAction() {
    const bot = this.bot;
    if (!bot?.entity) return;
    this.setBehavior(Behavior.WORKING, "humanlike_idle");
    const roll = Math.random();
    if (roll < .28) {
      const yaw = bot.entity.yaw + randomBetween(-1.1, 1.1);
      const distance = randomBetween(3, 7);
      const point = bot.entity.position.offset(-Math.sin(yaw) * distance, randomBetween(.3, 2.2), -Math.cos(yaw) * distance);
      await this.smoothLookAtPoint(point);
    } else if (roll < .46) {
      bot.swingArm(Math.random() < .15 ? "left" : "right");
      await delay(randomBetween(180, 450));
    } else if (roll < .6) {
      await this.performSneakBurst();
    } else if (roll < .72) {
      bot.setControlState("jump", true);
      await delay(randomBetween(250, 420));
      bot.setControlState("jump", false);
    } else {
      await this.performAutonomousRoam(false, 2, 5, 2);
    }
    this.emitEvent("bot_working", { text: "进行了一次自然的自主动作" });
  }

  findNearestInteractiveBlock() {
    const names = Object.keys(this.bot?.registry.blocksByName || {}).filter((name) =>
      /(button|lever|note_block|bell|repeater|comparator|daylight_detector)$/.test(name)
    );
    return this.findNearestBlock(names, Math.min(12, this.config.mcWorkRadius));
  }

  findNearestContainer() {
    const names = Object.keys(this.bot?.registry.blocksByName || {}).filter((name) =>
      name === "chest" || name === "trapped_chest" || name === "barrel" || name.endsWith("shulker_box")
    );
    return this.findNearestBlock(names, Math.min(12, this.config.mcWorkRadius));
  }

  findRandomMineableBlock() {
    const bot = this.bot;
    if (!bot?.entity) return null;
    const excluded = /(air|water|lava|bedrock|portal|chest|barrel|shulker|furnace|hopper|dispenser|dropper|spawner|command_block|structure_block|jigsaw|door|trapdoor|button|lever|bed$)/;
    const positions = bot.findBlocks({
      matching: (block) => block && block.boundingBox === "block" && block.hardness >= 0 && !excluded.test(block.name),
      maxDistance: Math.min(this.config.mcWorkRadius, 18),
      count: 36
    });
    const shuffled = positions.filter((position) => this.withinWorkRadius(position)).sort(() => Math.random() - .5);
    for (const position of shuffled) {
      const block = bot.blockAt(position);
      if (block && this.isDigTargetCandidate(block)) return block;
    }
    return null;
  }

  findNearestAccessibleBlock(names, maxDistance = this.config.mcWorkRadius) {
    const bot = this.bot;
    const ids = names.map((name) => bot?.registry.blocksByName[name]?.id).filter(Number.isFinite);
    if (!bot?.entity || !ids.length) return null;
    const positions = bot.findBlocks({ matching: ids, maxDistance, count: 36 });
    for (const position of positions) {
      const block = bot.blockAt(position);
      if (block && this.isDigTargetCandidate(block)) return block;
    }
    return null;
  }

  isDigTargetAccessible(block) {
    const bot = this.bot;
    if (!this.isDigTargetCandidate(block)) return false;
    return typeof bot.canSeeBlock !== "function" || bot.canSeeBlock(block);
  }

  isDigTargetCandidate(block) {
    const bot = this.bot;
    return Boolean(bot?.entity && block?.position && this.withinWorkRadius(block.position) &&
      bot.canDigBlock(block) && this.hasExposedFace(block));
  }

  hasExposedFace(block) {
    const bot = this.bot;
    if (!bot || !block?.position) return false;
    return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
      .some(([x, y, z]) => {
        const neighbor = bot.blockAt(block.position.offset(x, y, z));
        return neighbor && neighbor.boundingBox !== "block" && !/(lava)/.test(neighbor.name || "");
      });
  }

  randomPlaceableNames() {
    const bot = this.bot;
    if (!bot?.entity) return [];
    const excluded = /(air|water|lava|bedrock|portal|chest|barrel|shulker|furnace|hopper|dispenser|dropper|spawner|command_block|structure_block|jigsaw)/;
    return bot.inventory.items()
      .filter((item) => item.count > 0 && bot.registry.blocksByName[item.name] && !excluded.test(item.name))
      .map((item) => item.name)
      .sort((a, b) => placeableItemScore(b) - placeableItemScore(a) || Math.random() - .5);
  }

  usableItems() {
    const bot = this.bot;
    if (!bot?.entity) return [];
    return bot.inventory.items().filter((item) =>
      bot.registry.foodsByName[item.name] ||
      /(snowball|egg|ender_pearl|splash_potion|lingering_potion|firework_rocket|bow|crossbow|shield|spyglass|fishing_rod)$/.test(item.name)
    );
  }

  randomCraftCandidates() {
    const preferred = [
      "torch", "chest", "furnace", "ladder", "bread", "stick", "bucket",
      "oak_sign", "oak_door", "oak_fence", "stone_axe", "stone_shovel",
      "stone_sword", "wooden_axe", "wooden_shovel", "wooden_sword"
    ];
    return preferred.filter((name) => this.bot?.registry.itemsByName[name]).sort(() => Math.random() - .5);
  }

  bedBlockNames() {
    return Object.keys(this.bot?.registry.blocksByName || {}).filter((name) => name.endsWith("_bed"));
  }

  armorItems() {
    return this.bot?.inventory.items().filter((item) =>
      armorSlotForItem(item.name) || item.name === "shield"
    ) || [];
  }

  findNearestHostile(maxDistance = 14) {
    const bot = this.bot;
    if (!bot?.entity) return null;
    return Object.values(bot.entities)
      .filter((entity) => entity?.id !== bot.entity.id && entity?.position &&
        isHostileMobName(entity.name || entity.displayName) && entity.health !== 0)
      .map((entity) => ({ entity, distance: bot.entity.position.distanceTo(entity.position) }))
      .filter(({ distance }) => distance <= maxDistance)
      .sort((a, b) => a.distance - b.distance)[0]?.entity || null;
  }

  findNearbyDroppedItem(maxDistance = 7) {
    const bot = this.bot;
    if (!bot?.entity || bot.inventory.emptySlotCount() < 1) return null;
    return Object.values(bot.entities)
      .filter((entity) => {
        if (!entity?.position || entity.id === bot.entity.id) return false;
        const isItem = entity.name === "item" || entity.displayName === "Item";
        if (!isItem) return false;
        const distance = bot.entity.position.distanceTo(entity.position);
        if (distance > maxDistance || Math.abs(entity.position.y - bot.entity.position.y) > 2.25) return false;
        if (!this.withinWorkRadius(entity.position)) return false;
        const atItem = bot.blockAt(entity.position.floored());
        const below = bot.blockAt(entity.position.floored().offset(0, -1, 0));
        return !/(lava|fire|soul_fire|cactus|magma_block)/.test(`${atItem?.name || ""}|${below?.name || ""}`);
      })
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0] || null;
  }

  async collectDroppedItem(entity) {
    const bot = this.bot;
    if (!bot?.entity || !entity?.position || this.busy) return false;
    this.busy = true;
    this.nextPickupAt = Date.now() + 1800;
    const targetId = entity.id;
    try {
      this.configureMovements();
      this.setBehavior(Behavior.WORKING, "collecting_nearby_drop");
      await this.gotoNear(entity.position, 1, 6000);
      const current = bot.entities[targetId];
      if (current?.position) await this.smoothLookAtPoint(current.position.offset(0, .2, 0));
      await delay(550);
      return !bot.entities[targetId];
    } catch {
      this.nextPickupAt = Date.now() + 4500;
      return false;
    } finally {
      this.busy = false;
      if (this.behavior.name === Behavior.WORKING) this.setBehavior(Behavior.IDLE, "pickup_finished");
      const pending = this.pendingPlayerReaction;
      this.pendingPlayerReaction = null;
      if (pending && pending.expiresAt > Date.now()) {
        void this.reactToPlayerBehavior(pending.signal, pending.player, pending.detail);
      }
    }
  }

  findNearbyEntity() {
    const bot = this.bot;
    if (!bot?.entity) return null;
    const candidates = Object.values(bot.entities).filter((entity) =>
      entity && entity.id !== bot.entity.id && entity.type !== "player" && entity.name !== "item" &&
      entity.position && bot.entity.position.distanceTo(entity.position) <= 10
    );
    return randomItem(candidates);
  }

  markOwnBlockAction(position) {
    this.recentOwnBlockActions.set(positionKey(position), Date.now() + 10000);
  }

  isOwnBlockUpdate(position) {
    const now = Date.now();
    for (const [key, expires] of this.recentOwnBlockActions) {
      if (expires <= now) this.recentOwnBlockActions.delete(key);
    }
    return (this.recentOwnBlockActions.get(positionKey(position)) || 0) > now;
  }

  nearestPlayerTo(position, maxDistance = Infinity) {
    const bot = this.bot;
    if (!bot?.entity || !position) return null;
    let closest = null;
    for (const [name, player] of Object.entries(bot.players)) {
      if (name === bot.username || !player.entity) continue;
      const distance = player.entity.position.distanceTo(position);
      if (distance <= maxDistance && (!closest || distance < closest.distance)) {
        closest = { name, entity: player.entity, distance };
      }
    }
    return closest;
  }

  findNearestBlock(names, maxDistance = this.config.mcWorkRadius) {
    const bot = this.bot;
    const ids = names.map((name) => bot?.registry.blocksByName[name]?.id).filter(Number.isFinite);
    if (!bot?.entity || !ids.length) return null;
    const block = bot.findBlock({ matching: ids, maxDistance, count: 1 });
    return block && this.withinWorkRadius(block.position) ? block : null;
  }

  logBlockNames() {
    return Object.keys(this.bot?.registry.blocksByName || {}).filter((name) => /(_log|_stem)$/.test(name));
  }

  plankItemNames() {
    return Object.keys(this.bot?.registry.itemsByName || {}).filter((name) => name.endsWith("_planks"));
  }

  withinWorkRadius(position) {
    return !this.homePosition || this.homePosition.distanceTo(position) <= this.config.mcWorkRadius;
  }

  scheduleNextWorldAction(multiplier = 1) {
    const min = Math.max(.8, this.config.mcActionIntervalMin) * 1000;
    const max = Math.max(this.config.mcActionIntervalMax, this.config.mcActionIntervalMin) * 1000;
    this.nextWorldActionAt = Date.now() + randomBetween(min, max) * multiplier;
  }

  configureMovements() {
    const bot = this.bot;
    if (!bot?.entity || !this.pathfinderApi) return;
    if (this.humanPathfinder) {
      this.humanPathfinder.configure();
      return;
    }
    const movements = new this.pathfinderApi.Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.allowParkour = false;
    // Pathfinder only marks fence gates as openable by default. Add wooden
    // doors and trapdoors so generated paths include an activate step.
    movements.canOpenDoors = true;
    if (movements.openable?.add) {
      for (const [name, block] of Object.entries(bot.registry?.blocksByName || {})) {
        if (/(?:door|fence_gate|trapdoor)$/.test(name) &&
          !/(?:iron|copper)_door$/.test(name) && !/(?:iron|copper)_trapdoor$/.test(name)) {
          movements.openable.add(block.id);
        }
      }
    }
    bot.pathfinder.setMovements(movements);
  }

  async gotoNear(position, distance = 2, timeoutMs = 7500, recoveryAttempt = 0) {
    const bot = this.bot;
    if (!bot?.entity || !position) throw new Error("navigation_target_unavailable");
    if (bot.vehicle) throw new Error("navigation_blocked_while_mounted");
    if (this.humanPathfinder) return this.humanPathfinder.gotoNear(position, distance, timeoutMs);
    this.configureMovements();
    const goal = new this.pathfinderApi.goals.GoalNear(
      Math.floor(position.x),
      Math.floor(position.y),
      Math.floor(position.z),
      distance
    );
    let timeoutId;
    const startedAt = Date.now();
    this.logger.debug("navigation_start", { target: roundPosition(position), distance, timeoutMs });
    try {
      await Promise.race([
        bot.pathfinder.goto(goal),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error("navigation_timeout")), timeoutMs);
        })
      ]);
      await delay(0);
      if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
      this.logger.debug("navigation_completed", {
        target: roundPosition(position),
        elapsedMs: Date.now() - startedAt,
        position: roundPosition(bot.entity.position)
      });
    } catch (error) {
      bot.pathfinder.setGoal(null);
      bot.clearControlStates();
      if (recoveryAttempt < 1 && !/GoalChanged/.test(String(error?.message || "")) && await this.tryOpenPassageForNavigation(position, distance)) {
        this.logger.info("navigation_door_recovery", {
          target: roundPosition(position),
          elapsedMs: Date.now() - startedAt
        });
        await delay(220);
        return this.gotoNear(position, distance, Math.min(timeoutMs, 4200), recoveryAttempt + 1);
      }
      this.logger.warn("navigation_failed", {
        target: roundPosition(position),
        elapsedMs: Date.now() - startedAt,
        error
      });
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  recoverStalledMovement(now = Date.now()) {
    const bot = this.bot;
    if (!bot?.entity || !bot.pathfinder?.goal) {
      this.lastMovementPosition = clonePosition(bot?.entity?.position);
      this.lastMovementProgressAt = now;
      return false;
    }
    const moved = distanceBetweenPositions(this.lastMovementPosition, bot.entity.position);
    if (!this.lastMovementPosition || moved >= .12) {
      this.lastMovementPosition = clonePosition(bot.entity.position);
      this.lastMovementProgressAt = now;
      return false;
    }
    if (now - this.lastMovementProgressAt < 6500 || now - this.lastStallRecoveryAt < 2500) return false;
    this.lastStallRecoveryAt = now;
    this.lastMovementProgressAt = now;
    this.lastMovementPosition = clonePosition(bot.entity.position);
    const nudged = this.humanPathfinder?.nudgeStuck("movement_stall");
    if (!nudged) this.stopMovement();
    this.logger.warn("movement_stall_recovered", {
      behavior: this.behavior.name,
      busy: this.busy,
      position: roundPosition(bot.entity.position),
      stalledForMs: 6500
    });
    this.nextWorldActionAt = Math.min(this.nextWorldActionAt, now + 700);
    if ([Behavior.FOLLOWING, Behavior.WANDERING, Behavior.WORKING, Behavior.INSPECTING].includes(this.behavior.name)) {
      this.setBehavior(Behavior.IDLE, "movement_stall_recovered");
    }
    return true;
  }

  async performAutonomousRoam(nearPlayer = false, minDistance, maxDistance, attempts = 3) {
    const bot = this.bot;
    if (!bot?.entity) return false;
    const min = minDistance ?? (nearPlayer ? 1.8 : 3);
    const max = maxDistance ?? (nearPlayer ? 4.5 : 8);
    this.setBehavior(Behavior.WANDERING, nearPlayer ? "roaming_near_player" : "autonomous_roaming");
    this.lockDecision(randomBetween(2600, 4800));

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const angle = Math.random() * Math.PI * 2;
      const distance = randomBetween(min, max);
      const origin = bot.entity.position;
      const target = this.findWalkableRoamTarget(origin, angle, distance) ||
        origin.offset(Math.cos(angle) * distance, 0, Math.sin(angle) * distance);
      if (!this.withinWorkRadius(target)) continue;
      this.logger.info("roam_attempt", {
        attempt,
        target: roundPosition(target),
        distance: Number(distance.toFixed(2)),
        nearPlayer
      });
      try {
        await this.gotoNear(target, 1, 5200);
        this.logger.info("roam_completed", { attempt, position: roundPosition(bot.entity.position) });
        if (this.behavior.name === Behavior.WANDERING) this.setBehavior(Behavior.IDLE, "roam_completed");
        return true;
      } catch (error) {
        this.logger.warn("roam_attempt_failed", { attempt, error });
        if (this.focus || error?.name === "GoalChanged") return false;
      }
    }
    // A random point can legitimately be behind a wall, over a ravine, or on
    // a different Y level. Before giving up, make one short local attempt on
    // a confirmed walkable surface. This prevents the autonomous loop from
    // repeatedly entering wandering -> NoPath -> idle at the same coordinate.
    if (!this.focus) {
      const local = this.findNearestWalkableRoamTarget(bot.entity.position, 3);
      if (local) {
        try {
          await this.gotoNear(local, 1, 3200);
          if (this.behavior.name === Behavior.WANDERING) this.setBehavior(Behavior.IDLE, "roam_completed_local");
          this.nextRoamAt = Date.now() + randomBetween(5000, 9000);
          return true;
        } catch (error) {
          this.logger.warn("roam_local_recovery_failed", { error });
        }
      }
    }
    this.nextRoamAt = Date.now() + randomBetween(5000, 9000);
    if (this.behavior.name === Behavior.WANDERING) this.setBehavior(Behavior.IDLE, "roam_path_unavailable");
    return false;
  }

  findWalkableRoamTarget(origin, angle, distance) {
    const bot = this.bot;
    if (!bot?.blockAt || !origin) return null;
    const x = Math.floor(origin.x + Math.cos(angle) * distance);
    const z = Math.floor(origin.z + Math.sin(angle) * distance);
    for (let y = Math.floor(origin.y) + 2; y >= Math.floor(origin.y) - 3; y -= 1) {
      const candidate = { x, y, z };
      if (isWalkableSurface(bot, candidate)) return candidate;
    }
    return null;
  }

  findNearestWalkableRoamTarget(origin, radius = 3) {
    const bot = this.bot;
    if (!bot?.blockAt || !origin) return null;
    const base = { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) };
    const candidates = [];
    for (let r = 1; r <= radius; r += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (let dy = 2; dy >= -3; dy -= 1) {
            const candidate = { x: base.x + dx, y: base.y + dy, z: base.z + dz };
            if (isWalkableSurface(bot, candidate)) candidates.push(candidate);
          }
        }
      }
      if (candidates.length) return candidates[Math.floor(Math.random() * candidates.length)];
    }
    return null;
  }

  startWander(minDistance = 3, maxDistance = 8) {
    const bot = this.bot;
    if (!bot?.entity) return;
    this.configureMovements();
    const angle = Math.random() * Math.PI * 2;
    const distance = randomBetween(minDistance, maxDistance);
    const position = bot.entity.position;
    bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalNear(
      Math.floor(position.x + Math.cos(angle) * distance),
      Math.floor(position.y),
      Math.floor(position.z + Math.sin(angle) * distance),
      1
    ));
  }

  moveAwayFrom(entity, distance) {
    const bot = this.bot;
    if (!bot?.entity || !entity) {
      this.startWander();
      return;
    }
    this.configureMovements();
    const position = bot.entity.position;
    let dx = position.x - entity.position.x;
    let dz = position.z - entity.position.z;
    const length = Math.hypot(dx, dz) || 1;
    dx /= length;
    dz /= length;
    bot.pathfinder.setGoal(new this.pathfinderApi.goals.GoalNear(
      Math.floor(position.x + dx * distance),
      Math.floor(position.y),
      Math.floor(position.z + dz * distance),
      1
    ));
  }

  stopMovement() {
    this.bot?.pathfinder?.setGoal(null);
    this.bot?.clearControlStates();
  }

  vehicleStateDetail(vehicle) {
    const bot = this.bot;
    const passengers = Array.isArray(vehicle?.passengers)
      ? vehicle.passengers.map((passenger) => passenger?.id ?? null).filter((id) => id != null)
      : null;
    return {
      vehicleId: vehicle?.id ?? null,
      vehicle: vehicle?.name || vehicle?.displayName || null,
      vehicleValid: vehicle?.isValid ?? null,
      vehicleEntityPresent: vehicle?.id == null || !bot?.entities ? null : Boolean(bot.entities[vehicle.id]),
      passengers,
      botEntityId: bot?.entity?.id ?? null,
      botVehicleId: bot?.vehicle?.id ?? null
    };
  }

  isLiveVehicle(vehicle) {
    const bot = this.bot;
    if (!vehicle) return false;
    if (vehicle.isValid === false) return false;
    if (vehicle.id != null && this.invalidVehicleIds.has(vehicle.id)) return false;
    if (vehicle.id != null && bot?.entities && !bot.entities[vehicle.id]) return false;
    return true;
  }

  clearStaleVehicleReference(vehicle, reason = "stale_vehicle") {
    const bot = this.bot;
    if (!bot || !vehicle || bot.vehicle?.id !== vehicle.id) return false;
    const stale = bot.vehicle;
    bot.vehicle = null;
    if (bot.entity?.vehicle?.id === vehicle.id) bot.entity.vehicle = null;
    if (Array.isArray(stale.passengers)) {
      stale.passengers = stale.passengers.filter((passenger) => passenger?.id !== bot.entity?.id);
    }
    this.lastVehicleId = null;
    this.lastVehicleName = null;
    this.dismounting = false;
    this.vehicleMounting = false;
    this.stopMovement();
    this.logger.warn("vehicle_reference_force_cleared", {
      ...this.vehicleStateDetail(stale),
      reason,
      botVehicleAfter: bot.vehicle?.id ?? null
    });
    this.setBehavior(Behavior.IDLE, "vehicle_reference_cleared");
    return true;
  }

  async recoverStaleVehicle(vehicle) {
    const bot = this.bot;
    if (!bot?.entity || !vehicle) return false;
    if (Date.now() < this.nextVehicleRecoveryAt) {
      this.logEvaluationSummary("skip_stale_vehicle_recovery_cooldown", {
        ...this.vehicleStateDetail(vehicle),
        retryInMs: this.nextVehicleRecoveryAt - Date.now()
      });
      return false;
    }
    this.nextVehicleRecoveryAt = Date.now() + 1600;
    this.logger.warn("stale_vehicle_reference", {
      ...this.vehicleStateDetail(vehicle),
      reason: "vehicle_entity_missing_or_invalid"
    });
    this.stopMovement();
    this.vehicleMounting = false;
    this.dismounting = true;
    try {
      bot.dismount?.();
      await delay(160);
      this.clearStaleVehicleReference(vehicle, "stale_recovery_after_dismount");
      this.logger.info("stale_vehicle_recovery_result", {
        ...this.vehicleStateDetail(vehicle),
        botVehicleAfter: bot.vehicle?.id ?? null
      });
      return !bot.vehicle || !this.isLiveVehicle(bot.vehicle);
    } catch (error) {
      this.logger.warn("stale_vehicle_recovery_failed", { ...this.vehicleStateDetail(vehicle), error });
      return false;
    } finally {
      this.dismounting = false;
      if (!bot.vehicle || !this.isLiveVehicle(bot.vehicle)) {
        this.lastVehicleId = null;
        this.lastVehicleName = null;
        this.stopMovement();
        this.setBehavior(Behavior.IDLE, "stale_vehicle_recovered");
        setTimeout(() => this.requestEvaluation(true), 120);
      }
    }
  }

  reconcileVehicleState() {
    const bot = this.bot;
    if (!bot?.entity) return;
    const vehicle = bot.vehicle;
    if (vehicle) {
      this.lastVehicleId = vehicle.id ?? this.lastVehicleId;
      this.lastVehicleName = vehicle.name || vehicle.displayName || this.lastVehicleName;
      if (!this.isLiveVehicle(vehicle)) {
        this.logger.warn("vehicle_reference_invalid_on_tick", this.vehicleStateDetail(vehicle));
        if (Date.now() >= this.nextVehicleRecoveryAt) void this.recoverStaleVehicle(vehicle);
      }
      return;
    }
    if (this.lastVehicleId == null || this.vehicleMounting || this.dismounting) return;
    this.logger.info("vehicle_lost", { vehicle: this.lastVehicleName, reason: "mount_reference_missing" });
    this.lastVehicleId = null;
    this.lastVehicleName = null;
    this.nextDismountAt = 0;
    this.stopMovement();
    if (this.behavior.name !== Behavior.IDLE) this.setBehavior(Behavior.IDLE, "vehicle_destroyed");
    this.requestEvaluation(true);
  }

  async dismountVehicle() {
    const bot = this.bot;
    if (!bot?.vehicle) return true;
    if (this.playerSharingVehicle(bot.vehicle)) return false;
    if (this.dismounting || Date.now() < this.nextDismountAt) return false;
    this.dismounting = true;
    this.nextDismountAt = Date.now() + 1800;
    const vehicle = bot.vehicle;
    this.stopMovement();
    this.setBehavior(Behavior.IDLE, "dismounting_vehicle");
    this.logger.info("vehicle_dismount_attempt", {
      ...this.vehicleStateDetail(vehicle),
      sharedPlayer: this.playerSharingVehicle(vehicle)?.username || null
    });
    try {
      bot.dismount();
      for (let attempt = 0; attempt < 12 && bot.vehicle; attempt += 1) {
        await delay(75);
      }
      if (bot.vehicle) {
        bot.dismount();
        await delay(250);
      }
      const success = !bot.vehicle;
      this.logger.info("vehicle_dismount_result", {
        ...this.vehicleStateDetail(vehicle),
        success,
        botVehicleAfter: bot.vehicle?.id ?? null
      });
      if (success) {
        this.lastVehicleId = null;
        this.lastVehicleName = null;
      }
      if (!success) this.logger.warn("vehicle_dismount_failed", { vehicle: vehicle.name || vehicle.displayName || null });
      return success;
    } catch (error) {
      this.logger.warn("vehicle_dismount_failed", { vehicle: vehicle.name || vehicle.displayName || null, error });
      return false;
    } finally {
      this.dismounting = false;
    }
  }

  playerSharingVehicle(vehicle) {
    const bot = this.bot;
    if (!vehicle || !bot || !this.isLiveVehicle(vehicle)) return null;
    for (const player of Object.values(bot.players || {})) {
      const entity = player?.entity;
      if (!entity || entity.id === bot.entity?.id) continue;
      // Ignore stale player objects after a destroyed boat. When Mineflayer
      // still has the player record but the entity has already left the world,
      // treating it as a passenger would keep the bot mounted forever.
      if (bot.entities && !bot.entities[entity.id]) continue;
      const listedPassenger = Array.isArray(vehicle.passengers)
        ? vehicle.passengers.some((passenger) => passenger?.id === entity.id)
        : false;
      if (listedPassenger || (!Array.isArray(vehicle.passengers) && entity.vehicle?.id === vehicle.id)) {
        this.logger.debug("vehicle_shared_player_detected", {
          ...this.vehicleStateDetail(vehicle),
          playerId: entity.id ?? null,
          player: player.username || player.name || null,
          listedPassenger,
          playerVehicleId: entity.vehicle?.id ?? null
        });
        return entity;
      }
    }
    return null;
  }

  findJoinablePlayerBoat(maxDistance = 12) {
    const bot = this.bot;
    if (!bot?.entity || bot.vehicle || this.vehicleMounting) return null;
    let closest = null;
    for (const [username, player] of Object.entries(bot.players || {})) {
      const entity = player?.entity;
      const vehicle = entity?.vehicle;
      const name = `${vehicle?.name || ""} ${vehicle?.displayName || ""}`.toLowerCase();
      if (!vehicle?.position || !/(?:boat|raft)/.test(name) || /chest/.test(name)) continue;
      if (!this.isLiveVehicle(vehicle)) {
        this.logger.debug("vehicle_candidate_rejected", {
          ...this.vehicleStateDetail(vehicle),
          player: username,
          reason: "vehicle_invalid_or_removed"
        });
        continue;
      }
      // A boat with no player passenger is just a loose world object. The bot
      // only joins a vehicle when it can observe an actual player riding it.
      if (vehicle.passengers && !vehicle.passengers.some((passenger) => passenger?.id === entity.id)) continue;
      if ((vehicle.passengers?.length || 1) >= 2) continue;
      const distance = bot.entity.position.distanceTo(vehicle.position);
      if (distance > maxDistance || closest && distance >= closest.distance) continue;
      closest = { vehicle, player: entity, username, distance };
      this.logger.debug("vehicle_candidate", {
        ...this.vehicleStateDetail(vehicle),
        player: username,
        playerId: entity.id ?? null,
        playerVehicleId: entity.vehicle?.id ?? null,
        distance: Number(distance.toFixed(2))
      });
    }
    return closest;
  }

  async mountPlayerBoat(vehicle, player) {
    const bot = this.bot;
    if (!bot?.entity || bot.vehicle || !vehicle?.position || !player) return false;
    this.vehicleMounting = true;
    this.nextVehicleMountAt = Date.now() + 6000;
    this.stopMovement();
    this.logger.info("vehicle_mount_attempt", {
      ...this.vehicleStateDetail(vehicle),
      player: player.username || player.name || null,
      playerId: player.id ?? null,
      playerVehicleId: player.vehicle?.id ?? null,
      distance: bot.entity.position.distanceTo(vehicle.position)
    });
    try {
      if (bot.entity.position.distanceTo(vehicle.position) > 2.6) {
        await this.gotoNear(vehicle.position, 2, 4800);
      }
      if (player.vehicle?.id !== vehicle.id || (vehicle.passengers?.length || 1) >= 2) {
        this.logger.info("vehicle_mount_cancelled", {
          ...this.vehicleStateDetail(vehicle),
          player: player.username || player.name || null,
          playerVehicleId: player.vehicle?.id ?? null,
          reason: player.vehicle?.id !== vehicle.id ? "player_left_vehicle" : "vehicle_full"
        });
        return false;
      }
      await this.smoothLookAtPoint(vehicle.position.offset(0, .45, 0));
      bot.mount(vehicle);
      for (let attempt = 0; attempt < 12 && bot.vehicle?.id !== vehicle.id; attempt += 1) {
        await delay(75);
      }
      const mounted = bot.vehicle?.id === vehicle.id;
      this.logger.info("vehicle_mount_result", {
        ...this.vehicleStateDetail(vehicle),
        mounted,
        botVehicleAfter: bot.vehicle?.id ?? null,
        playerVehicleAfter: player.vehicle?.id ?? null,
        player: player.username || player.name || null
      });
      if (mounted) {
        this.logger.info("shared_boat_mounted", { player: player.username || player.name || null, vehicle: vehicle.name || vehicle.displayName || null });
        this.emitEvent("bot_entity_interaction", {
          text: `Bot 自主加入了 ${player.username || player.name || "玩家"} 所在的船`,
          entity: vehicle.name || "boat",
          player: player.username || player.name || undefined
        });
      } else {
        this.logger.debug("shared_boat_mount_failed", { player: player.username || player.name || null });
      }
      return mounted;
    } catch (error) {
      this.logger.debug("shared_boat_mount_failed", { player: player.username || player.name || null, error });
      return false;
    } finally {
      this.vehicleMounting = false;
    }
  }

  async lookAt(entity) {
    if (!this.bot?.entity || !entity) return;
    await this.smoothLookAtPoint(entity.position.offset(0, entity.height ?? 1.6, 0));
  }

  async lookAtPlayerView(entity, gain = .24) {
    if (!this.bot?.entity || !entity?.position) return;
    const yaw = Number(entity.yaw) || 0;
    const pitch = Number(entity.pitch) || 0;
    const horizontal = Math.cos(pitch);
    const forward = {
      x: -Math.sin(yaw) * horizontal,
      y: Math.sin(pitch),
      z: -Math.cos(yaw) * horizontal
    };
    const center = entity.position.offset(0, (entity.height ?? 1.8) * .86, 0);
    const phase = Date.now() / 1000;
    const micro = Math.sin(phase * 2.1 + yaw) * .06;
    await this.smoothLookAtPoint(center.offset(
      forward.x * gain + Math.cos(yaw) * micro,
      forward.y * gain + Math.sin(phase * 1.7) * .035,
      forward.z * gain - Math.sin(yaw) * micro
    ));
  }

  async lookAtGiftTarget(entity) {
    if (!entity?.position) return;
    const height = Math.max(.8, Number(entity.height) || 1.8);
    const lowerBody = Math.max(.35, Math.min(1.05, height * .42));
    const target = entity.position.offset(
      randomBetween(-.04, .04),
      lowerBody + randomBetween(-.04, .04),
      randomBetween(-.04, .04)
    );
    await this.smoothLookAtPoint(target);
  }

  async smoothLookAtPoint(point) {
    const bot = this.bot;
    if (!bot?.entity || !point) return;
    const token = ++this.lookSequence;
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0);
    const delta = point.minus(eye);
    const targetYaw = Math.atan2(-delta.x, -delta.z);
    const targetPitch = Math.atan2(delta.y, Math.hypot(delta.x, delta.z));
    const startYaw = bot.entity.yaw;
    const startPitch = bot.entity.pitch;
    const cameraYawDelta = shortestAngle(targetYaw - startYaw);
    const cameraPitchDelta = targetPitch - startPitch;
    const speed = randomBetween(this.config.mcLookSpeedMin, this.config.mcLookSpeedMax);
    const frames = buildSmoothLookFrames(startYaw, startPitch, targetYaw, targetPitch, speed);

    for (let index = 0; index < frames.length; index++) {
      if (token !== this.lookSequence || !this.bot?.entity) return;
      const frame = frames[index];
      const microJitter = index === frames.length - 1 ? 0 : randomBetween(-.0025, .0025);
      await bot.look(
        frame.yaw + microJitter,
        frame.pitch + microJitter * .6,
        true
      );
      if (index < frames.length - 1) await delay(randomBetween(38, 58));
    }
    const cameraIntensity = Math.min(1, Math.hypot(cameraYawDelta, cameraPitchDelta) / 1.2);
    if (cameraIntensity >= .025) {
      this.emitEvent("bot_look_motion", {
        cameraYawDelta,
        cameraPitchDelta,
        cameraTargetYaw: targetYaw,
        cameraTargetPitch: targetPitch,
        intensity: Math.max(.25, cameraIntensity),
        text: "Bot 平滑改变了观察方向"
      });
    }
  }

  closestPlayer(maxDistance = Infinity) {
    const bot = this.bot;
    if (!bot?.entity) return null;
    let closest = null;
    for (const [name, player] of Object.entries(bot.players)) {
      if (name === bot.username || !player.entity) continue;
      const distance = bot.entity.position.distanceTo(player.entity.position);
      if (distance > maxDistance) continue;
      if (!closest || distance < closest.distance) closest = { name, entity: player.entity, distance };
    }
    return closest;
  }

  findKnownPlayerWithoutEntity() {
    const bot = this.bot;
    if (!bot) return null;
    const names = [];
    if (this.focus && this.focus !== bot.username) names.push(this.focus);
    for (const name of this.observations.keys()) if (!names.includes(name)) names.push(name);
    for (const name of Object.keys(bot.players || {})) if (!names.includes(name)) names.push(name);
    return names.find((name) => name !== bot.username && bot.players?.[name] && !bot.players[name].entity) || null;
  }

  async tryTeleportToPlayer(playerName) {
    const bot = this.bot;
    const cooldown = Math.max(5, Number(this.config.mcTeleportCooldown) || 30) * 1000;
    this.nextTeleportAt = Date.now() + cooldown;
    if (!this.config.mcAllowTeleport) {
      this.logger.info("teleport_skipped_disabled", { player: playerName });
      return false;
    }
    if (typeof bot?.chat !== "function" || !/^[A-Za-z0-9_]{1,16}$/.test(playerName)) {
      this.logger.warn("teleport_unavailable", { player: playerName });
      return false;
    }
    try {
      this.setBehavior(Behavior.FOLLOWING, "player_entity_missing", playerName);
      bot.chat(`/tp ${bot.username} ${playerName}`);
      this.logger.info("teleport_attempt", { player: playerName, cooldownMs: cooldown });
      this.emitEvent("bot_teleport_attempt", { player: playerName, text: `尝试传送到玩家 ${playerName} 附近` });
      return true;
    } catch (error) {
      this.logger.warn("teleport_failed", { player: playerName, error });
      return false;
    }
  }

  isRelevantPlayer(entity) {
    return entity?.type === "player" && entity.username !== this.bot?.username &&
      this.bot?.entity?.position.distanceTo(entity.position) <= this.config.mcReactionRadius + 1;
  }

  async tryOpenPassageForNavigation(targetPosition, goalDistance = 2) {
    const bot = this.bot;
    if (!bot?.entity?.position || !targetPosition || typeof bot.findBlocks !== "function" ||
      typeof bot.activateBlock !== "function") return false;

    const targetDistance = bot.entity.position.distanceTo(targetPosition);
    if (targetDistance > goalDistance + 5) return false;
    const names = Object.keys(bot.registry?.blocksByName || {}).filter((name) =>
      /(?:door|fence_gate|trapdoor)$/.test(name) && !/(?:iron|copper)_door$/.test(name) &&
      !/(?:iron|copper)_trapdoor$/.test(name)
    );
    const ids = names.map((name) => bot.registry.blocksByName[name]?.id).filter(Number.isFinite);
    if (!ids.length) return false;

    let positions;
    try {
      positions = bot.findBlocks({ matching: ids, maxDistance: 4.2, count: 24 });
    } catch (error) {
      this.logger.debug("navigation_door_scan_failed", { error });
      return false;
    }
    const candidates = positions
      .map((position) => this.normalizePassageBlock(bot.blockAt(position)))
      .filter((block) => this.isClosedPassageBlock(block))
      .filter((block) => {
        const fromBot = bot.entity.position.distanceTo(block.position);
        const toTarget = block.position.distanceTo(targetPosition);
        return fromBot <= 4.2 && toTarget <= goalDistance + 4.2 &&
          fromBot + toTarget <= targetDistance + 6.2 &&
          this.isPassageInApproach(block, targetPosition);
      })
      .sort((a, b) => {
        const score = (block) => bot.entity.position.distanceTo(block.position) + block.position.distanceTo(targetPosition);
        return score(a) - score(b);
      });

    const passage = candidates[0];
    if (!passage) return false;
    const now = Date.now();
    for (const [key, expires] of this.navigationPassageLocks) {
      if (expires <= now) this.navigationPassageLocks.delete(key);
    }
    const passageKey = positionKey(passage.position);
    const lockUntil = this.navigationPassageLocks.get(passageKey) || 0;
    try {
      if (lockUntil > now) {
        const current = this.normalizePassageBlock(bot.blockAt(passage.position));
        if (this.isPassageOpen(current)) {
          await this.advanceThroughPassage(current, targetPosition);
          return true;
        }
        const opened = await this.waitForPassageState(passage.position, true, 850);
        if (opened) {
          await this.advanceThroughPassage(opened, targetPosition);
          return true;
        }
        return false;
      }
      // Lock before approaching/activating. A second navigation task arriving
      // during the server state update must never toggle the same door again.
      this.navigationPassageLocks.set(passageKey, now + 2600);
      if (!await this.approachPassageForActivation(passage.position)) return false;
      const current = this.normalizePassageBlock(bot.blockAt(passage.position));
      if (!this.isClosedPassageBlock(current)) return false;
      await this.smoothLookAtPoint(current.position.offset(.5, .5, .5));
      await bot.activateBlock(current);
      const opened = await this.waitForPassageState(current.position, true, 900);
      if (!opened) return false;
      const advanced = await this.advanceThroughPassage(opened, targetPosition);
      this.emitEvent("bot_interacting", {
        text: `自动打开了通往目标的 ${passage.displayName || passage.name}`,
        block: passage.name,
        navigationRecovery: true,
        passedThrough: advanced
      });
      return true;
    } catch (error) {
      this.logger.debug("navigation_door_open_failed", { block: passage.name, error });
      return false;
    }
  }

  async approachPassageForActivation(position) {
    const bot = this.bot;
    if (!bot?.entity?.position || !position) return false;
    if (bot.entity.position.distanceTo(position) <= 3.25) return true;
    const goal = this.pathfinderApi?.goals?.GoalNear
      ? new this.pathfinderApi.goals.GoalNear(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z), 1.5)
      : null;
    if (!goal || !bot.pathfinder?.goto) return false;
    this.configureMovements();
    let timeoutId;
    try {
      await Promise.race([
        bot.pathfinder.goto(goal),
        new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("passage_approach_timeout")), 2600); })
      ]);
      return bot.entity.position.distanceTo(position) <= 3.25;
    } catch (error) {
      this.logger.debug("navigation_passage_approach_failed", { error });
      return false;
    } finally {
      clearTimeout(timeoutId);
      if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
      bot.clearControlStates?.();
    }
  }

  async advanceThroughPassage(passage, targetPosition) {
    const bot = this.bot;
    if (!bot?.entity?.position || typeof bot.setControlState !== "function" || !passage?.position || !targetPosition) return false;
    const dx = Number(targetPosition.x) - passage.position.x;
    const dz = Number(targetPosition.z) - passage.position.z;
    if (Math.abs(dx) < .1 && Math.abs(dz) < .1) return false;
    const direction = Math.abs(dx) >= Math.abs(dz)
      ? { x: Math.sign(dx), z: 0 }
      : { x: 0, z: Math.sign(dz) };
    const beyond = passage.position.offset(direction.x * 1.35, .45, direction.z * 1.35);
    const before = bot.entity.position.distanceTo(beyond);
    try {
      await this.smoothLookAtPoint(beyond);
      bot.setControlState("forward", true);
      await delay(520);
    } finally {
      bot.setControlState("forward", false);
    }
    return bot.entity.position.distanceTo(beyond) < before - .25 ||
      bot.entity.position.distanceTo(passage.position) > 1.45;
  }

  isClosedPassageBlock(block) {
    if (!block?.position || !/(?:door|fence_gate|trapdoor)$/.test(block.name || "")) return false;
    if (/(?:iron|copper)_door$/.test(block.name) || /(?:iron|copper)_trapdoor$/.test(block.name)) return false;
    let properties = {};
    try {
      properties = typeof block.getProperties === "function" ? block.getProperties() : block.properties || {};
    } catch {
      properties = block.properties || {};
    }
    return properties.open !== true && properties.open !== 1 && properties.open !== "true";
  }

  isPassageOpen(block) {
    if (!block) return false;
    try {
      const properties = typeof block.getProperties === "function" ? block.getProperties() : block.properties || {};
      return properties.open === true || properties.open === 1 || properties.open === "true";
    } catch {
      return false;
    }
  }

  async waitForPassageState(position, open, timeoutMs = 900) {
    const bot = this.bot;
    const deadline = Date.now() + timeoutMs;
    while (bot?.entity && Date.now() < deadline) {
      const current = this.normalizePassageBlock(bot.blockAt(position));
      if (this.isPassageOpen(current) === open) return current;
      await delay(70);
    }
    return null;
  }

  isPassageInApproach(block, targetPosition) {
    const bot = this.bot;
    if (!bot?.entity?.position || !block?.position || !targetPosition) return false;
    const fromDoorX = bot.entity.position.x - block.position.x;
    const fromDoorZ = bot.entity.position.z - block.position.z;
    const toTargetX = targetPosition.x - block.position.x;
    const toTargetZ = targetPosition.z - block.position.z;
    const fromLength = Math.hypot(fromDoorX, fromDoorZ);
    const targetLength = Math.hypot(toTargetX, toTargetZ);
    if (fromLength < .1 || targetLength < .1) return false;
    // A recovery door should sit between Bot and target, not merely be a
    // nearby decorative door on the same side of the route.
    const alignment = (fromDoorX * toTargetX + fromDoorZ * toTargetZ) / (fromLength * targetLength);
    if (alignment > .55) return false;
    if (typeof bot.canSeeBlock === "function" && !bot.canSeeBlock(block)) return false;
    return true;
  }

  normalizePassageBlock(block) {
    if (!block?.position || typeof block.getProperties !== "function") return block;
    try {
      const properties = block.getProperties();
      if (properties.half === "upper") {
        return this.bot.blockAt(block.position.offset(0, -1, 0)) || block;
      }
    } catch {
      // Keep the original block when state metadata is unavailable.
    }
    return block;
  }

  syncMovementAnimation() {
    const bot = this.bot;
    if (!bot?.entity || typeof bot.getControlState !== "function") return;
    const now = Date.now();
    const jumpControl = Boolean(bot.getControlState("jump"));
    const sneakControl = Boolean(bot.getControlState("sneak"));
    const movingUp = Number(bot.entity.velocity?.y) > .16;
    const jumpActive = jumpControl || movingUp;

    if (jumpActive && !this.lastAnimatedControlState.jump && now - this.lastBotJumpAnimationAt > 420) {
      this.lastBotJumpAnimationAt = now;
      this.emitEvent("bot_jump", {
        phase: "start",
        intensity: Math.min(1, .7 + Math.max(0, Number(bot.entity.velocity?.y) || 0)),
        text: "Bot 跳了起来"
      });
    }
    if (sneakControl !== this.lastAnimatedControlState.sneak) {
      this.emitEvent(sneakControl ? "bot_crouch" : "bot_crouch_end", {
        phase: sneakControl ? "start" : "end",
        intensity: sneakControl ? .72 : .5,
        text: sneakControl ? "Bot 蹲了下来" : "Bot 结束蹲下"
      });
    }

    this.lastAnimatedControlState.jump = jumpActive;
    this.lastAnimatedControlState.sneak = sneakControl;
  }

  setBehavior(name, reason, focus = null) {
    if (this.bot?.vehicle && ![Behavior.IDLE, Behavior.WORKING].includes(name) && reason !== "vehicle_dismounted") {
      this.logger.debug("vehicle_behavior_suppressed", {
        requestedBehavior: name,
        reason,
        vehicle: this.bot.vehicle.name || this.bot.vehicle.displayName || null,
        vehicleId: this.bot.vehicle.id ?? null
      });
      return;
    }
    const changed = this.behavior.name !== name || this.focus !== (focus || null);
    this.focus = focus || null;
    if (!changed) return;
    this.behavior = { name, label: behaviorLabel(name), reason, since: Date.now() };
    this.logger.info("behavior_changed", {
      behavior: name,
      reason,
      focus: focus || null,
      position: this.bot?.entity ? roundPosition(this.bot.entity.position) : null
    });
    this.emitStatus();
    const eventKind = {
      greeting: "autonomous_greeting",
      observing: "autonomous_observing",
      cautious: "autonomous_cautious",
      following: "autonomous_follow",
      wandering: "bot_wandering",
      eating: "bot_eating",
      evading: "bot_evading",
      inspecting: "autonomous_inspecting",
      playing: "autonomous_playing"
      ,mining: "bot_mining"
      ,crafting: "bot_crafting"
      ,placing: "bot_placing"
      ,working: "bot_working"
      ,combat: "bot_combat"
    }[name];
    if (eventKind) this.emitEvent(eventKind, {
      player: this.focus || undefined,
      text: `${behaviorLabel(name)} · ${reason}`,
      behavior: name,
      reason
    });
  }

  lockDecision(duration) {
    this.decisionLockedUntil = Date.now() + duration;
  }

  interactionFrequency() {
    return configFrequency(this.config.mcInteractionFrequency, 1, 0, 3);
  }

  interactionCooldown(duration) {
    const frequency = this.interactionFrequency();
    return frequency <= 0 ? 86400000 : scaleInterval(duration, frequency);
  }

  cooldown(key, duration) {
    const now = Date.now();
    if ((this.gestureCooldowns.get(key) || 0) > now) return false;
    this.gestureCooldowns.set(key, now + duration);
    return true;
  }
}

function isWalkableSurface(bot, position) {
  if (!bot?.blockAt || !position) return false;
  try {
    const toVec = (x, y, z) => new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    const feet = bot.blockAt(toVec(position.x, position.y, position.z));
    const head = bot.blockAt(toVec(position.x, position.y + 1, position.z));
    const support = bot.blockAt(toVec(position.x, position.y - 1, position.z));
    const clear = (block) => block && (block.boundingBox === "empty" || /^(?:air|cave_air|void_air)$/.test(block.name || ""));
    const solid = support && support.boundingBox === "block";
    const hazard = (block) => /(?:lava|fire|cactus|magma|sweet_berry)/i.test(String(block?.name || "")) || block?.liquid;
    return Boolean(clear(feet) && clear(head) && solid && !hazard(feet) && !hazard(head) && !hazard(support));
  } catch {
    return false;
  }
}

function roundPosition(position) {
  return { x: Math.round(position.x), y: Math.round(position.y), z: Math.round(position.z) };
}

function createPlayerObservation(entity, distance, now = Date.now()) {
  return {
    bondSeconds: 0,
    interactionScore: 0,
    stationarySeconds: 0,
    lookingSeconds: 0,
    lastDistance: distance,
    lastSampleAt: now,
    lastPosition: clonePosition(entity?.position),
    wasNear: false,
    wasLooking: false,
    lastYaw: entity?.yaw,
    lastPitch: entity?.pitch,
    lastInteractionSignal: null,
    lastInteractionAt: 0,
    interactionEndsAt: 0,
    lastBotGesture: null,
    isLookingAtBot: false,
    nextProactiveAt: now + randomBetween(3000, 6000)
  };
}

function clonePosition(position) {
  if (!position) return null;
  return { x: Number(position.x) || 0, y: Number(position.y) || 0, z: Number(position.z) || 0 };
}

function distanceBetweenPositions(a, b) {
  if (!a || !b) return Infinity;
  return Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0));
}

function isDirectSocialSignal(signal) {
  return ["player_attack", "player_gift_item", "player_drop_item", "player_staring", "player_crouch", "player_wave", "player_jump"].includes(signal);
}

function interactionDuration(signal) {
  return ({
    player_attack: 1800,
    player_gift_item: 3200,
    player_drop_item: 2400,
    player_staring: 2200,
    player_crouch: 2200,
    player_wave: 1800,
    player_jump: 1600
  })[signal] || 0;
}

function formatReason(reason) {
  if (typeof reason === "string") return reason.slice(0, 180);
  try { return JSON.stringify(reason).slice(0, 180); } catch { return "未知原因"; }
}

export function shortestAngle(angle) {
  return ((angle + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
}

export function buildSmoothLookFrames(startYaw, startPitch, targetYaw, targetPitch, speedDegrees = 120) {
  const yawDelta = shortestAngle(targetYaw - startYaw);
  const pitchDelta = targetPitch - startPitch;
  const degrees = Math.max(Math.abs(yawDelta), Math.abs(pitchDelta)) * 180 / Math.PI;
  const duration = Math.min(1.25, Math.max(.12, degrees / Math.max(30, speedDegrees)));
  const steps = Math.max(3, Math.ceil(duration / .05));
  return Array.from({ length: steps }, (_, index) => {
    const progress = (index + 1) / steps;
    const eased = progress < .5 ? 4 * progress ** 3 : 1 - ((-2 * progress + 2) ** 3) / 2;
    return {
      yaw: startYaw + yawDelta * eased,
      pitch: startPitch + pitchDelta * eased
    };
  });
}

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function configFrequency(value, fallback = 1, min = 0, max = 3) {
  const numeric = Number(value);
  return Math.min(max, Math.max(min, Number.isFinite(numeric) ? numeric : fallback));
}

function scaleInterval(duration, frequency) {
  return Math.max(50, duration / Math.max(.1, Number(frequency) || 1));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function randomItem(items) {
  return items?.length ? items[Math.floor(Math.random() * items.length)] : null;
}

export function placeableItemScore(name = "") {
  const value = String(name).toLowerCase();
  if (isNaturallyObtainedBlock(value)) return 1 + (value.length % 5) * .05;
  if (/(?:_planks|bricks|_brick|stone_bricks|polished_|cut_|glass$|concrete$|copper|quartz)/.test(value)) return 9;
  return 7 + (value.length % 5) * .05;
}

export function isNaturallyObtainedBlock(name = "") {
  const value = String(name).toLowerCase();
  const naturalNames = new Set([
    "stone", "cobblestone", "deepslate", "cobbled_deepslate", "granite", "diorite", "andesite", "tuff", "calcite",
    "dripstone_block", "dirt", "grass_block", "coarse_dirt", "rooted_dirt", "podzol", "mycelium", "mud", "clay",
    "sand", "red_sand", "gravel", "terracotta", "netherrack", "basalt", "blackstone", "end_stone", "obsidian",
    "crying_obsidian", "bedrock", "ice", "packed_ice", "blue_ice", "snow_block", "moss_block", "soul_sand",
    "soul_soil", "magma_block", "amethyst_block", "budding_amethyst", "sponge", "wet_sponge", "cactus",
    "sugar_cane", "bamboo", "pumpkin", "melon", "mushroom_stem", "shroomlight"
  ]);
  return naturalNames.has(value) || /^raw_[a-z_]+_block$/.test(value) ||
    /(?:_ore|_leaves|_sapling|_log|_stem|_hyphae|_wood|_nylium|_wool|_coral_block|_mushroom_block|_wart_block)$/.test(value);
}

function formatDebugDelay(milliseconds) {
  if (milliseconds % 60_000 === 0) return `${milliseconds / 60_000}m`;
  if (milliseconds % 1_000 === 0) return `${milliseconds / 1_000}s`;
  return `${milliseconds}ms`;
}

function chooseStructureBlueprint() {
  const kind = randomItem(["arch", "courtyard", "terrace", "obelisk", "zigzag"]);
  const sizes = {
    arch: { width: 4, depth: 3, height: 4, label: "拱门" },
    courtyard: { width: 4, depth: 4, height: 4, label: "小庭院" },
    terrace: { width: 4, depth: 4, height: 3, label: "阶梯平台" },
    obelisk: { width: 3, depth: 3, height: 4, label: "方尖柱" },
    zigzag: { width: 4, depth: 4, height: 3, label: "折线墙" }
  }[kind];
  return { kind, ...sizes, offsets: createStructureOffsets(kind, sizes.width, sizes.depth, sizes.height) };
}

export function createStructureOffsets(kind, width, depth, height) {
  const cells = new Set();
  const add = (x, y, z) => {
    if (x >= 0 && x < width && y >= 0 && y < height && z >= 0 && z < depth) cells.add(`${x},${y},${z}`);
  };
  const perimeter = (y = 0) => {
    for (let x = 0; x < width; x += 1) { add(x, y, 0); add(x, y, depth - 1); }
    for (let z = 1; z < depth - 1; z += 1) { add(0, y, z); add(width - 1, y, z); }
  };

  if (kind === "arch") {
    for (let y = 0; y < height - 1; y += 1) { add(0, y, 1); add(width - 1, y, 1); }
    for (let x = 0; x < width; x += 1) add(x, height - 1, 1);
    add(1, height - 2, 1); add(width - 2, height - 2, 1);
  } else if (kind === "courtyard") {
    perimeter(0);
    for (let y = 1; y < height; y += 1) {
      add(0, y, 0); add(width - 1, y, 0); add(0, y, depth - 1); add(width - 1, y, depth - 1);
    }
    perimeter(height - 1); add(Math.floor(width / 2), 1, 0); add(Math.floor(width / 2), 2, 0);
  } else if (kind === "terrace") {
    perimeter(0);
    for (let x = 1; x < width - 1; x += 1) { add(x, 1, depth - 1); add(x, 1, Math.max(1, depth - 2)); }
    add(Math.floor(width / 2), 2, depth - 1);
  } else if (kind === "obelisk") {
    for (let y = 0; y < height; y += 1) {
      const inset = y < 2 ? 0 : Math.min(1, Math.floor((y - 1) / 2));
      for (let x = inset; x < width - inset; x += 1) for (let z = inset; z < depth - inset; z += 1) add(x, y, z);
    }
  } else if (kind === "zigzag") {
    for (let x = 0; x < width; x += 1) {
      const z = x % 2 === 0 ? 0 : depth - 1;
      add(x, 0, z); add(x, 1, z); if (x % 2 === 1) add(x, 2, z);
    }
    add(0, 0, 1); add(width - 1, 0, depth - 2);
  }
  return [...cells].map((key) => {
    const [x, y, z] = key.split(",").map(Number);
    return { x, y, z };
  }).sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
}

function positionKey(position) {
  return `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
}

export function isUnimportantInventoryItem(item, foodsByName = {}) {
  const name = String(item?.name || "");
  const count = Number(item?.count) || 0;
  if (!name || count < 1 || foodsByName?.[name]) return false;
  if (/(?:_pickaxe|_axe|_sword|_shovel|_hoe|_helmet|_chestplate|_leggings|_boots)$/.test(name)) return false;
  if (/^(?:shield|bow|crossbow|trident|elytra|crafting_table|furnace|blast_furnace|smoker|chest|barrel|ender_chest|bucket|water_bucket|lava_bucket|milk_bucket|flint_and_steel|shears|compass|clock|map|torch|lantern|bed)$/.test(name)) return false;
  if (/(?:diamond|netherite|emerald|iron_|gold|lapis|redstone|coal|copper|quartz|amethyst|ender_pearl|blaze_|enchanted|potion|totem|book)/.test(name)) return false;
  if (/^(?:rotten_flesh|poisonous_potato|spider_eye|dead_bush|wheat_seeds|beetroot_seeds|melon_seeds|pumpkin_seeds|kelp|seagrass|snowball)$/.test(name)) return true;
  if (/(?:_sapling|_tulip|_flower|dandelion|poppy|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley)$/.test(name)) return true;
  return count >= 16 && /^(?:dirt|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|gravel|sand|red_sand|netherrack|tuff|calcite|granite|diorite|andesite)$/.test(name);
}

function unimportantItemScore(item) {
  const name = String(item?.name || "");
  if (/^(?:rotten_flesh|poisonous_potato|spider_eye|dead_bush)$/.test(name)) return 10;
  if (/(?:seeds|sapling|flower|tulip|dandelion|poppy|daisy|cornflower|seagrass|kelp)/.test(name)) return 8;
  return 4 + Math.min(2, (Number(item?.count) || 0) / 32);
}
