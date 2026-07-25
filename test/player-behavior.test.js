import assert from "node:assert/strict";
import test from "node:test";
import { choosePlayerReaction, classifyBlockChange, gazeDotToTarget, interactionWeight } from "../src/server/player-behavior.js";

test("根据玩家视角判断是否看向目标", () => {
  const player = { position: { x: 0, y: 0, z: 0 }, yaw: Math.PI, pitch: 0, height: 1.8 };
  assert.ok(gazeDotToTarget(player, { x: 0, y: 1.62, z: 5 }) > .99);
  assert.ok(gazeDotToTarget(player, { x: 5, y: 1.62, z: 0 }) < .2);
});

test("持续互动会扩展反应动作但不固定镜像玩家", () => {
  const state = { health: 20, distance: 3, interactionIntent: 2.5, hasFreeSlot: true };
  assert.equal(choosePlayerReaction("player_staring", state, .1), "look_back");
  assert.equal(choosePlayerReaction("player_staring", state, .55), "crouch");
  assert.equal(choosePlayerReaction("player_staring", state, .9), "head_scan");
  assert.equal(choosePlayerReaction("player_crouch", state, .5), "step_closer");
  assert.equal(choosePlayerReaction("player_gift_item", state, .1), "inspect_item");
  assert.equal(choosePlayerReaction("player_gift_item", state, .55), "thank");
  assert.ok(interactionWeight("player_gift_item") > interactionWeight("player_jump"));
});

test("健康 Bot 面对玩家攻击可以原地观察或绕行而非必然后退", () => {
  const state = { health: 20, distance: 2, interactionIntent: 2.4 };
  assert.equal(choosePlayerReaction("player_attack", state, .5), "circle_player");
  assert.equal(choosePlayerReaction("player_attack", { ...state, health: 7 }, .5), "evade");
});

test("方块变化可以区分挖掘与放置", () => {
  assert.equal(classifyBlockChange({ name: "stone", boundingBox: "block" }, { name: "air", boundingBox: "empty" }), "player_mining");
  assert.equal(classifyBlockChange({ name: "air", boundingBox: "empty" }, { name: "oak_planks", boundingBox: "block" }), "player_placing");
  assert.equal(classifyBlockChange({ name: "lever", boundingBox: "block", stateId: 1 }, { name: "lever", boundingBox: "block", stateId: 2 }), "player_interacting");
});

test("玩家行为对应多种自主反应而非固定命令", () => {
  assert.equal(choosePlayerReaction("player_staring", {}, .1), "look_back");
  assert.equal(choosePlayerReaction("player_staring", {}, .5), "head_tilt");
  assert.equal(choosePlayerReaction("player_staring", {}, .9), "look_away");
  assert.equal(choosePlayerReaction("player_attack", { health: 18 }, .1), "counter_attack");
  assert.equal(choosePlayerReaction("player_attack", { health: 8 }, .1), "evade");
});
