export const Behavior = Object.freeze({
  OFFLINE: "offline",
  IDLE: "idle",
  OBSERVING: "observing",
  GREETING: "greeting",
  CAUTIOUS: "cautious",
  FOLLOWING: "following",
  WANDERING: "wandering",
  EATING: "eating",
  EVADING: "evading",
  INSPECTING: "inspecting",
  PLAYING: "playing",
  MINING: "mining",
  CRAFTING: "crafting",
  PLACING: "placing",
  WORKING: "working",
  COMBAT: "combat"
});

/**
 * Pure priority-based decision function. Player actions are observations, never
 * commands: the bot's health, hunger, environment and relationship state can
 * override every social response.
 */
export function chooseAutonomousDecision(state) {
  const {
    health = 20,
    food = 20,
    hasFood = true,
    playerDistance = Infinity,
    approachingSpeed = 0,
    bondSeconds = 0,
    interactionIntent = 0,
    playerStationarySeconds = 0,
    playerLookingAtBot = false,
    playerMovingSpeed = 0,
    newContact = false,
    idleSeconds = 0,
    reactionRadius = 5,
    followRadius = reactionRadius + 24
  } = state;

  if (health <= 8 && playerDistance <= 10) return { action: Behavior.EVADING, reason: "low_health_near_player" };
  if (food <= 12 && hasFood) return { action: Behavior.EATING, reason: "hungry" };
  if (food <= 12 && !hasFood) return { action: Behavior.IDLE, reason: "hungry_without_food" };
  if (newContact && playerDistance <= reactionRadius) return { action: Behavior.GREETING, reason: "new_contact" };
  if (playerDistance <= reactionRadius + 2 && interactionIntent >= 1.2) {
    return { action: Behavior.INSPECTING, reason: "player_seeking_interaction" };
  }
  if (playerDistance < 3.5 && approachingSpeed > 0.7) {
    return { action: Behavior.INSPECTING, reason: "curious_approach" };
  }
  if (playerDistance <= reactionRadius && playerLookingAtBot) return { action: Behavior.OBSERVING, reason: "mutual_attention" };
  if (playerDistance <= reactionRadius) return { action: Behavior.IDLE, reason: "calm_nearby_player" };
  if (playerDistance <= followRadius && bondSeconds >= 15 && health > 12 && food > 10) {
    return { action: Behavior.FOLLOWING, reason: "trusted_player_moving_away" };
  }
  if (playerDistance > reactionRadius + 7 && idleSeconds >= 9) return { action: Behavior.WANDERING, reason: "understimulated" };
  return { action: Behavior.IDLE, reason: "no_priority_need" };
}

export function chooseGestureResponse(signal, state, randomValue = Math.random()) {
  const { health = 20, food = 20, bondSeconds = 0, distance = Infinity } = state;
  if (health <= 8 || food <= 8 || distance > 6) return { action: Behavior.OBSERVING, reason: "insufficient_capacity" };

  if (signal === "crouch") return { action: Behavior.INSPECTING, reason: "unusual_posture" };
  if (signal === "jump" && (bondSeconds >= 6 || randomValue < 0.28)) {
    return { action: Behavior.PLAYING, reason: "playful_energy" };
  }
  if (signal === "wave" && (bondSeconds >= 3 || randomValue < 0.45)) {
    return { action: Behavior.GREETING, reason: "social_interest" };
  }
  return { action: Behavior.OBSERVING, reason: "chose_not_to_mirror" };
}

export function behaviorLabel(behavior) {
  return ({
    offline: "离线",
    idle: "休息",
    observing: "观察玩家",
    greeting: "主动问候",
    cautious: "保持距离",
    following: "自主陪伴",
    wandering: "自由探索",
    eating: "自主进食",
    evading: "紧急避险",
    inspecting: "好奇观察",
    playing: "玩耍",
    mining: "采集资源",
    crafting: "制作物品",
    placing: "放置方块",
    working: "整理资源",
    combat: "自主战斗"
  })[behavior] || behavior;
}
