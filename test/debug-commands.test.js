import assert from "node:assert/strict";
import test from "node:test";
import { DEBUG_ACTION_NAMES, parseDebugCommand } from "../src/server/debug-commands.js";
import { MinecraftBotController } from "../src/server/minecraft-bot.js";

test("debug chat commands are ignored unless they use the configured prefix", () => {
  assert.equal(parseDebugCommand("hello"), null);
  assert.equal(parseDebugCommand("!other actions"), null);
  assert.deepEqual(parseDebugCommand("!bot"), { type: "list" });
  assert.deepEqual(parseDebugCommand("!BOT actions"), { type: "list" });
});

test("debug chat commands parse list and action execution forms", () => {
  assert.deepEqual(parseDebugCommand("!bot list"), { type: "list" });
  assert.deepEqual(parseDebugCommand("!bot run fight"), { type: "run", action: "fight" });
  assert.deepEqual(parseDebugCommand("!bot mine"), { type: "run", action: "mine" });
  assert.deepEqual(parseDebugCommand("!bot run 5s mine; 5s place"), {
    type: "sequence",
    steps: [
      { action: "mine", delayMs: 5000 },
      { action: "place", delayMs: 5000 }
    ]
  });
  assert.deepEqual(parseDebugCommand("!bot sequence delay 250ms look, after 1m roam"), {
    type: "sequence",
    steps: [
      { action: "look", delayMs: 250 },
      { action: "roam", delayMs: 60000 }
    ]
  });
  assert.equal(parseDebugCommand("!bot run tomorrow mine").type, "invalid");
  assert.ok(DEBUG_ACTION_NAMES.includes("stop"));
  assert.ok(DEBUG_ACTION_NAMES.includes("world"));
});

test("debug delayed sequences can be canceled before the action runs", async () => {
  const messages = [];
  const controller = new MinecraftBotController({ botDebugMode: true, botDebugPrefix: "!bot" }, { publish() {} });
  controller.bot = { entity: { position: { x: 0, y: 64, z: 0 } }, chat: (message) => messages.push(message) };
  const executed = [];
  controller.executeDebugAction = async (action) => {
    if (action === "stop") return "stop requested";
    executed.push(action);
    return true;
  };
  const sequence = controller.handleDebugChat("Alex", "!bot run 50ms mine; 50ms place");
  await new Promise((resolve) => setTimeout(resolve, 10));
  await controller.handleDebugChat("Alex", "!bot stop");
  await sequence;
  assert.deepEqual(executed, []);
  assert.ok(messages.some((message) => message.includes("sequence canceled")));
});

test("chat remains ignored when debug mode is disabled", async () => {
  const messages = [];
  const controller = new MinecraftBotController({ botDebugMode: false }, { publish() {} });
  controller.bot = { chat: (message) => messages.push(message) };
  assert.equal(await controller.handleDebugChat("Alex", "!bot actions"), false);
  assert.deepEqual(messages, []);
});

test("debug mode can return the action list through chat", async () => {
  const messages = [];
  const controller = new MinecraftBotController({ botDebugMode: true, botDebugPrefix: "!bot" }, { publish() {} });
  controller.bot = { chat: (message) => messages.push(message) };
  assert.equal(await controller.handleDebugChat("Alex", "!bot actions"), true);
  assert.ok(messages.join(" ").includes("fight"));
  assert.ok(messages.every((message) => message.startsWith("[debug]")));
});
