import { Vec3 } from "vec3";

/**
 * Human-oriented navigation layer built on top of mineflayer-pathfinder.
 * It keeps the original path graph and goals, while centralising movement
 * tuning, door interaction, timeout retry and small unstuck manoeuvres.
 */
export class HumanPathfinder {
  constructor(bot, pathfinderApi, logger = silentLogger, hooks = {}) {
    this.bot = bot;
    this.pathfinderApi = pathfinderApi;
    this.logger = logger;
    this.hooks = hooks;
    this.movements = null;
    this.nudgeTimer = null;
    this.lastNudgeAt = 0;
  }

  configure() {
    const bot = this.bot;
    if (!bot?.entity || !this.pathfinderApi?.Movements) return null;
    const movements = new this.pathfinderApi.Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    // Keep the pathfinder's parkour graph enabled, but filter its candidates
    // below.  Disabling parkour makes the recovery code resort to blind,
    // random jumps (which is exactly how bots end up jumping in place or off
    // the wrong edge).
    movements.allowParkour = true;
    movements.allowSprinting = true;
    // Do not use Pathfinder's internal `useOne` placement queue for doors.
    // That queue can leave an empty placingBlock after activation and crash in
    // monitorMovement. Door activation is handled by the outer recovery layer.
    movements.canOpenDoors = false;
    movements.entityCost = Math.max(1.5, Number(movements.entityCost) || 1);
    movements.maxDropDown = Math.min(3, Number(movements.maxDropDown) || 3);
    // Only an opened passage is made safe. A closed door must deliberately
    // produce NoPath so the outer layer can inspect the approach direction,
    // activate it, and regenerate the path from the new block state.
    const getBlock = typeof movements.getBlock === "function" ? movements.getBlock.bind(movements) : null;
    if (getBlock) {
      movements.getBlock = (position, dx, dy, dz) => {
        const block = getBlock(position, dx, dy, dz);
        if (block && isWoodenPassage(block.name) && isPassageOpen(block) &&
          isDirectionallyPassable(block, dx, dz)) {
          block.safe = true;
        }
        return block;
      };
    }
    this.installSafeParkour(movements);
    this.movements = movements;
    bot.pathfinder?.setMovements(movements);
    return movements;
  }

  installSafeParkour(movements) {
    if (!movements || typeof movements.getMoveParkourForward !== "function") return;
    const original = movements.getMoveParkourForward.bind(movements);
    movements.getMoveParkourForward = (node, direction, neighbors) => {
      const start = neighbors.length;
      original(node, direction, neighbors);
      const accepted = neighbors.slice(start).filter((move) => {
        const safe = isSafeParkourMove(movements, node, direction, move);
        if (safe) {
          move.parkourDistance = Math.abs(move.x - node.x) + Math.abs(move.z - node.z);
          move.parkourDirection = { x: direction.x, z: direction.z };
          // A two-block gap is a deliberate, higher-risk choice. The small
          // extra cost makes ordinary walking win whenever both are possible.
          move.cost += move.parkourDistance >= 3 ? .75 : .2;
        }
        return safe;
      });
      neighbors.splice(start, neighbors.length - start, ...accepted);
    };
  }

  hasGoal() {
    return Boolean(this.bot?.pathfinder?.goal);
  }

  clear() {
    this.bot?.pathfinder?.setGoal(null);
    this.bot?.clearControlStates?.();
  }

  setGoal(goal, dynamic = false) {
    if (!this.bot?.pathfinder || !goal) return false;
    this.configure();
    this.bot.pathfinder.setGoal(goal, dynamic);
    return true;
  }

  createGoalNear(position, distance = 2) {
    if (!position || !this.pathfinderApi?.goals?.GoalNear) return null;
    return new this.pathfinderApi.goals.GoalNear(
      Math.floor(position.x), Math.floor(position.y), Math.floor(position.z), distance
    );
  }

  async gotoNear(position, distance = 2, timeoutMs = 7500, recoveryAttempt = 0) {
    const bot = this.bot;
    if (!bot?.entity || !position) throw new Error("navigation_target_unavailable");
    if (bot.vehicle) throw new Error("navigation_blocked_while_mounted");
    const goal = this.createGoalNear(position, distance);
    if (!goal) throw new Error("navigation_goal_unavailable");
    this.configure();
    const startedAt = Date.now();
    try {
      await this.gotoGoal(goal, timeoutMs);
      await pause(20, 55);
      return true;
    } catch (error) {
      this.clear();
      if (isGoalChangedError(error)) {
        this.logger.debug("human_navigation_interrupted", { elapsedMs: Date.now() - startedAt });
        throw error;
      }
      if (recoveryAttempt < 1 && !isGoalChangedError(error) && this.hooks.openBlockedPassage &&
        await this.hooks.openBlockedPassage(position, distance)) {
        this.logger.info("human_navigation_door_retry", { elapsedMs: Date.now() - startedAt });
        await pause(120, 220);
        return this.gotoNear(position, distance, Math.min(timeoutMs, 4200), recoveryAttempt + 1);
      }
      this.nudgeStuck("navigation_failure");
      this.logger.warn("human_navigation_failed", { elapsedMs: Date.now() - startedAt, error });
      throw error;
    }
  }

  async gotoGoal(goal, timeoutMs) {
    let timeoutId;
    try {
      await Promise.race([
        this.bot.pathfinder.goto(goal),
        new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("navigation_timeout")), timeoutMs); })
      ]);
      await pause(0, 18);
      if (this.bot.pathfinder.goal === goal) this.bot.pathfinder.setGoal(null);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  nudgeStuck(reason = "movement_stall") {
    const bot = this.bot;
    const now = Date.now();
    if (!bot?.entity || bot.vehicle || now - this.lastNudgeAt < 1800 || typeof bot.setControlState !== "function") return false;
    const direction = navigationDirection(bot);
    if (!direction) return false;
    this.lastNudgeAt = now;
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    const jump = canPerformTargetedJump(bot, direction);
    const yaw = Math.atan2(-direction.x, -direction.z);
    // Align first. Mineflayer's pathfinder normally does this in the same
    // tick as it presses jump; doing it explicitly here prevents an unstuck
    // jump from launching sideways while the body is still facing elsewhere.
    try { void bot.look?.(yaw, 0, true); } catch { /* optional in test doubles */ }
    bot.setControlState("left", false);
    bot.setControlState("right", false);
    bot.setControlState("forward", true);
    bot.setControlState("sprint", Boolean(jump));
    bot.setControlState("jump", Boolean(jump));
    this.nudgeTimer = setTimeout(() => {
      bot.setControlState("left", false);
      bot.setControlState("right", false);
      bot.setControlState("jump", false);
      bot.setControlState("sprint", false);
      bot.setControlState("forward", false);
    }, jump ? 480 : 260);
    this.logger.debug("human_navigation_nudge", {
      reason,
      direction,
      jump,
      target: bot.pathfinder?.goal ? {
        x: bot.pathfinder.goal.x,
        z: bot.pathfinder.goal.z
      } : null
    });
    return true;
  }
}

function pause(min, max = min) {
  const duration = Math.max(0, min + Math.random() * Math.max(0, max - min));
  return new Promise((resolve) => setTimeout(resolve, duration));
}

const silentLogger = { debug() {}, info() {}, warn() {} };

function isWoodenPassage(name = "") {
  return /(?:door|fence_gate|trapdoor)$/.test(name) &&
    !/(?:iron|copper)_door$/.test(name) && !/(?:iron|copper)_trapdoor$/.test(name);
}

function isPassageOpen(block) {
  try {
    const properties = typeof block.getProperties === "function" ? block.getProperties() : block.properties || {};
    return properties.open === true || properties.open === 1 || properties.open === "true";
  } catch {
    return false;
  }
}

function isGoalChangedError(error) {
  return /GoalChanged/.test(String(error?.message || error || ""));
}

function isDirectionallyPassable(block, dx, dz) {
  if (!dx && !dz) return true;
  const shapes = Array.isArray(block.shapes) ? block.shapes : [];
  if (!shapes.length) return true;
  const corridorHalfWidth = .3;
  return shapes.every((shape) => {
    if (!Array.isArray(shape) || shape.length < 6) return true;
    const overlapsSideCorridor = Math.abs(dx) > Math.abs(dz)
      ? shape[2] < .5 + corridorHalfWidth && shape[5] > .5 - corridorHalfWidth
      : shape[0] < .5 + corridorHalfWidth && shape[3] > .5 - corridorHalfWidth;
    return !overlapsSideCorridor;
  });
}

function isSafeParkourMove(movements, node, direction, move) {
  if (!move?.parkour || !node || !direction) return false;
  const dx = Math.abs(move.x - node.x);
  const dz = Math.abs(move.z - node.z);
  const distance = dx + dz;
  // d=2 crosses a one-block gap; d=3 crosses a two-block gap. Longer
  // sprint jumps are unreliable for a survival bot and are intentionally not
  // put into the graph.
  if (distance < 2 || distance > 3 || (dx > 0 && dz > 0)) return false;
  if (Math.sign(move.x - node.x) !== Math.sign(direction.x) ||
      Math.sign(move.z - node.z) !== Math.sign(direction.z)) return false;
  if (Math.abs((move.y ?? node.y) - node.y) > 1 || move.y < node.y - 1) return false;

  const get = (origin, ox, oy, oz) => {
    try { return movements.getBlock(origin, ox, oy, oz); } catch { return null; }
  };
  const sourceFloor = get(node, 0, -1, 0);
  if (!sourceFloor?.physical || sourceFloor.liquid) return false;
  if (!isClear(get(node, 0, 0, 0)) || !isClear(get(node, 0, 1, 0)) || !isClear(get(node, 0, 2, 0))) return false;

  for (let i = 1; i < distance; i += 1) {
    if (!isClear(get(node, direction.x * i, 0, direction.z * i)) ||
        !isClear(get(node, direction.x * i, 1, direction.z * i)) ||
        !isClear(get(node, direction.x * i, 2, direction.z * i))) return false;
    if (typeof movements.getNumEntitiesAt === "function" &&
        (movements.getNumEntitiesAt(node, direction.x * i, 0, direction.z * i) > 0 ||
         movements.getNumEntitiesAt(node, direction.x * i, 1, direction.z * i) > 0)) return false;
  }

  const landing = { x: move.x, y: move.y, z: move.z };
  const support = get(landing, 0, -1, 0);
  return Boolean(support?.physical && !support.liquid &&
    isClear(get(landing, 0, 0, 0)) && isClear(get(landing, 0, 1, 0)) &&
    isClear(get(landing, 0, 2, 0)));
}

function isClear(block) {
  return Boolean(block && block.safe && !block.liquid && !block.physical);
}

function navigationDirection(bot) {
  const goal = bot?.pathfinder?.goal;
  const position = bot?.entity?.position;
  if (!goal || !position || !Number.isFinite(goal.x) || !Number.isFinite(goal.z)) return null;
  const dx = goal.x - position.x;
  const dz = goal.z - position.z;
  if (Math.abs(dx) < .2 && Math.abs(dz) < .2) return null;
  if (Math.abs(dx) >= Math.abs(dz)) return { x: Math.sign(dx), z: 0 };
  return { x: 0, z: Math.sign(dz) };
}

function canPerformTargetedJump(bot, direction) {
  if (!bot?.entity?.onGround || typeof bot.blockAt !== "function") return false;
  const p = bot.entity.position;
  const x = Math.floor(p.x);
  const y = Math.floor(p.y);
  const z = Math.floor(p.z);
  const blockAt = (ox, oy, oz) => {
    try { return bot.blockAt(new Vec3(x + ox, y + oy, z + oz), false); } catch { return null; }
  };
  const solid = (block) => Boolean(block && block.boundingBox === "block" && !isHazard(block));
  const clear = (block) => Boolean(block && (block.boundingBox === "empty" || block.name === "air" || block.name === "cave_air" || block.name === "void_air") && !isHazard(block));
  if (!solid(blockAt(0, -1, 0)) || !clear(blockAt(0, 0, 0)) || !clear(blockAt(0, 1, 0)) || !clear(blockAt(0, 2, 0))) return false;
  for (const distance of [2, 3]) {
    let valid = true;
    for (let i = 1; i < distance; i += 1) {
      if (!clear(blockAt(direction.x * i, 0, direction.z * i)) ||
          !clear(blockAt(direction.x * i, 1, direction.z * i)) ||
          !clear(blockAt(direction.x * i, 2, direction.z * i))) {
        valid = false;
        break;
      }
    }
    if (valid && solid(blockAt(direction.x * distance, -1, direction.z * distance)) &&
        clear(blockAt(direction.x * distance, 0, direction.z * distance)) &&
        clear(blockAt(direction.x * distance, 1, direction.z * distance))) return true;
  }
  return false;
}

function isHazard(block) {
  return Boolean(block?.liquid || /(?:lava|fire|cactus|magma|sweet_berry)/i.test(String(block?.name || "")));
}

export { isSafeParkourMove, canPerformTargetedJump };
