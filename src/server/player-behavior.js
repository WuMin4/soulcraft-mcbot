export function gazeDotToTarget(player, targetPosition) {
  if (!player?.position || !targetPosition) return -1;
  const pitch = Number(player.pitch) || 0;
  const yaw = Number(player.yaw) || 0;
  const forward = {
    x: -Math.sin(yaw) * Math.cos(pitch),
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * Math.cos(pitch)
  };
  const eyeHeight = player.height ? player.height * .9 : 1.62;
  const dx = targetPosition.x - player.position.x;
  const dy = targetPosition.y - (player.position.y + eyeHeight);
  const dz = targetPosition.z - player.position.z;
  const length = Math.hypot(dx, dy, dz) || 1;
  return forward.x * dx / length + forward.y * dy / length + forward.z * dz / length;
}

export function classifyBlockChange(oldBlock, newBlock) {
  const oldEmpty = !oldBlock || oldBlock.boundingBox === "empty" || oldBlock.name === "air";
  const newEmpty = !newBlock || newBlock.boundingBox === "empty" || newBlock.name === "air";
  if (!oldEmpty && newEmpty) return "player_mining";
  if (oldEmpty && !newEmpty) return "player_placing";
  if (!oldEmpty && !newEmpty && oldBlock?.name === newBlock?.name && oldBlock?.stateId !== newBlock?.stateId) return "player_interacting";
  return null;
}

export function choosePlayerReaction(signal, state = {}, randomValue = Math.random()) {
  const { health = 20, distance = 6, hasFreeSlot = true, interactionIntent = 0 } = state;
  if (signal === "player_attack") {
    if (health <= 10) return "evade";
    if (interactionIntent >= 1.2) {
      return pick(randomValue, ["counter_attack", "crouch_stare", "circle_player", "hold_ground", "head_tilt"]);
    }
    if (health > 13 && randomValue < .38) return "counter_attack";
    return "evade";
  }
  if (signal === "player_gift_item") {
    if (!hasFreeSlot) return pick(randomValue, ["look_at_item", "thank", "head_tilt"]);
    return pick(randomValue, ["inspect_item", "crouch_inspect", "thank", "step_closer", "look_at_item"]);
  }
  if (signal === "player_drop_item") {
    if (interactionIntent >= 1.2) {
      return pick(randomValue, ["inspect_item", "crouch_inspect", "thank", "look_at_item", "step_closer"]);
    }
    if (hasFreeSlot && distance < 7 && randomValue < .62) return "inspect_item";
    return randomValue < .82 ? "look_at_item" : "ignore";
  }
  if (signal === "player_mining") return pick(randomValue, ["inspect", "crouch_inspect", "work_nearby", "head_tilt"]);
  if (signal === "player_placing") return pick(randomValue, ["inspect", "approve", "place_nearby"]);
  if (signal === "player_staring" && interactionIntent >= 1.2) {
    return pick(randomValue, ["look_back", "head_tilt", "crouch", "step_closer", "head_scan"]);
  }
  if (signal === "player_staring") return pick(randomValue, ["look_back", "head_tilt", "look_away"]);
  if (signal === "player_look_change") return pick(randomValue, ["follow_gaze", "look_back", "ignore"]);
  if (signal === "player_crouch") return pick(randomValue, ["crouch", "head_tilt", "step_closer", "head_scan", "wave"]);
  if (signal === "player_jump") return pick(randomValue, ["jump", "wave", "inspect"]);
  if (signal === "player_wave") return pick(randomValue, ["wave", "look_back", "head_tilt"]);
  if (signal === "player_attack_other") return pick(randomValue, ["inspect", "head_tilt", "approve", "step_closer"]);
  if (signal === "player_collect_item") return pick(randomValue, ["inspect", "approve", "ignore"]);
  if (signal === "player_interacting") return pick(randomValue, ["inspect", "approve", "work_nearby"]);
  return "inspect";
}

export function interactionWeight(signal) {
  return ({
    player_attack: 2.4,
    player_gift_item: 3,
    player_drop_item: 1.8,
    player_staring: 1.5,
    player_crouch: 1.6,
    player_wave: 1.3,
    player_jump: .8,
    player_look_change: .55,
    player_collect_item: .4,
    player_interacting: .65
  })[signal] || .25;
}

function pick(value, values) {
  return values[Math.min(values.length - 1, Math.floor(value * values.length))];
}
