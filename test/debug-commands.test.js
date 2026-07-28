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
  assert.ok(DEBUG_ACTION_NAMES.includes("stop"));
  assert.ok(DEBUG_ACTION_NAMES.includes("world"));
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
