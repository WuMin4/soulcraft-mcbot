import assert from "node:assert/strict";
import test from "node:test";
import { buildSmoothLookFrames, MinecraftBotController, shortestAngle } from "../src/server/minecraft-bot.js";
import { HumanPathfinder } from "../src/server/human-pathfinder.js";

test("视角转动使用最短角度跨越正负 π", () => {
  const turn = shortestAngle((-Math.PI + .1) - (Math.PI - .1));
  assert.ok(Math.abs(turn - .2) < 1e-9);
});

test("视角产生多个缓动帧且最后精确到达目标", () => {
  const frames = buildSmoothLookFrames(0, 0, Math.PI / 2, .3, 120);
  assert.ok(frames.length >= 3);
  assert.ok(frames[0].yaw > 0 && frames[0].yaw < Math.PI / 2);
  assert.ok(frames[1].yaw > frames[0].yaw);
  assert.ok(Math.abs(frames.at(-1).yaw - Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(frames.at(-1).pitch - .3) < 1e-9);
});

test("被其他完整方块包围或视线遮挡的方块不会成为直接挖掘目标", () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const position = {
    x: 0,
    y: 0,
    z: 0,
    offset(x, y, z) { return { x, y, z }; }
  };
  const block = { name: "dirt", position };
  let exposed = false;
  let visible = true;
  controller.bot = {
    entity: {},
    canDigBlock: () => true,
    canSeeBlock: () => visible,
    blockAt: ({ x, y, z }) => ({
      name: "stone",
      boundingBox: exposed && x === 0 && y === 1 && z === 0 ? "empty" : "block"
    })
  };

  assert.equal(controller.isDigTargetAccessible(block), false);
  exposed = true;
  assert.equal(controller.isDigTargetAccessible(block), true);
  visible = false;
  assert.equal(controller.isDigTargetAccessible(block), false);
});

test("寻路接近目标时可以自动打开附近的木门类方块", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, offset(dx, dy, dz) { return vector(x + dx, y + dy, z + dz); }, distanceTo(other) {
    return Math.hypot(x - other.x, y - other.y, z - other.z);
  } });
  let activated = 0;
  let doorOpen = false;
  const door = { name: "oak_door", displayName: "Oak Door", position: vector(1, 0, 0), getProperties: () => ({ open: doorOpen }) };
  controller.bot = {
    entity: { position: vector(0, 0, 0) },
    registry: { blocksByName: { oak_door: { id: 1 }, iron_door: { id: 2 } } },
    findBlocks: () => [door.position],
    blockAt: () => door,
    activateBlock: async () => { activated += 1; doorOpen = true; },
    look: async () => {}
  };
  controller.smoothLookAtPoint = async () => {};

  assert.equal(await controller.tryOpenPassageForNavigation(vector(2, 0, 0), 1), true);
  assert.equal(activated, 1);
});

test("寻路恢复不会反复关闭已经打开的门或尝试铁门", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); }, offset(dx, dy, dz) { return vector(x + dx, y + dy, z + dz); } });
  let activated = 0;
  const openDoor = { name: "oak_door", position: vector(1, 0, 0), getProperties: () => ({ open: true }) };
  controller.bot = {
    entity: { position: vector(0, 0, 0) },
    registry: { blocksByName: { oak_door: { id: 1 }, iron_door: { id: 2 } } },
    findBlocks: () => [openDoor.position],
    blockAt: () => openDoor,
    activateBlock: async () => { activated += 1; }
  };
  assert.equal(await controller.tryOpenPassageForNavigation(vector(2, 0, 0), 1), false);
  assert.equal(activated, 0);
});

test("开门后会朝目标方向短暂前进穿过门口", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({
    x, y, z,
    offset(dx, dy, dz) { return vector(x + dx, y + dy, z + dz); },
    distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); }
  });
  const states = [];
  controller.bot = {
    entity: { position: vector(0, 0, 0) },
    setControlState: (name, value) => states.push([name, value])
  };
  controller.smoothLookAtPoint = async () => {};
  const passage = { position: vector(1, 0, 0) };
  assert.equal(await controller.advanceThroughPassage(passage, { x: 4, y: 0, z: 0 }), false);
  assert.deepEqual(states, [["forward", true], ["forward", false]]);
});

test("玩家蹲下触发的互动可以持续潜行一段时间并最终起身", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const states = [];
  controller.bot = {
    entity: {},
    setControlState: (name, value) => { if (name === "sneak") states.push(value); },
    getControlState: () => false
  };
  await controller.performSustainedSneak(1, 1);
  assert.deepEqual(states, [true, false]);
});

test("结构场地扫描始终向 Mineflayer blockAt 传入 Vec3 坐标", () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({
    x, y, z,
    floored() { return vector(Math.floor(x), Math.floor(y), Math.floor(z)); },
    offset(dx, dy, dz) { return vector(x + dx, y + dy, z + dz); }
  });
  let scanned = 0;
  controller.bot = {
    entity: { id: 1, position: vector(0.4, 10, 0.6) },
    entities: {},
    blockAt: (position) => {
      assert.equal(typeof position?.floored, "function");
      scanned += 1;
      return position.y === 9
        ? { name: "stone", boundingBox: "block", position }
        : { name: "air", boundingBox: "empty", position };
    }
  };
  const blueprint = { width: 2, depth: 2, height: 2 };
  assert.equal(controller.isStructureSiteOpen({ x: 3, y: 10, z: 3 }, blueprint), true);
  assert.ok(scanned >= 8);
});

test("赠送物品时约两格距离无需重新寻路", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); } });
  let navigated = false;
  controller.bot = { entity: { position: vector(0, 0, 0) } };
  controller.gotoNear = async () => { navigated = true; };
  assert.equal(await controller.positionForGift({ position: vector(2, 0, 0) }), true);
  assert.equal(navigated, false);
});

test("Bot 在载具上时优先下车且拒绝开始寻路", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vehicle = { name: "boat" };
  let dismountCalls = 0;
  controller.bot = {
    entity: { position: {} },
    vehicle,
    pathfinder: { setGoal() {} },
    clearControlStates() {},
    dismount() { dismountCalls += 1; this.vehicle = null; }
  };
  assert.equal(await controller.dismountVehicle(), true);
  assert.equal(dismountCalls, 1);
  controller.bot.vehicle = vehicle;
  await assert.rejects(() => controller.gotoNear({ x: 1, y: 0, z: 0 }), /navigation_blocked_while_mounted/);
});

test("玩家仍在同一艘船上时 Bot 保持乘坐，玩家离船后再下船", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vehicle = { id: 8, name: "boat", passengers: [] };
  const player = { id: 3, username: "Alex", vehicle };
  vehicle.passengers.push(player);
  let dismountCalls = 0;
  controller.bot = {
    entity: { id: 1, position: {} },
    vehicle,
    players: { Alex: { entity: player } },
    pathfinder: { setGoal() {} },
    clearControlStates() {},
    dismount() { dismountCalls += 1; this.vehicle = null; }
  };
  assert.equal(await controller.dismountVehicle(), false);
  assert.equal(dismountCalls, 0);
  player.vehicle = null;
  vehicle.passengers = [];
  assert.equal(await controller.dismountVehicle(), true);
  assert.equal(dismountCalls, 1);
});

test("附近玩家乘坐普通船且有空位时 Bot 会尝试加入", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, offset(dx, dy, dz) { return vector(x + dx, y + dy, z + dz); }, distanceTo(other) {
    return Math.hypot(x - other.x, y - other.y, z - other.z);
  } });
  const vehicle = { id: 8, name: "boat", displayName: "Boat", position: vector(1.5, 0, 0), passengers: [] };
  const player = { id: 3, username: "Alex", position: vector(1.5, 0, 0), vehicle };
  vehicle.passengers.push(player);
  controller.bot = {
    entity: { id: 1, position: vector(0, 0, 0) },
    vehicle: null,
    players: { Alex: { entity: player } },
    pathfinder: { setGoal() {} },
    clearControlStates() {},
    mount(target) { this.vehicle = target; }
  };
  controller.smoothLookAtPoint = async () => {};
  const candidate = controller.findJoinablePlayerBoat();
  assert.equal(candidate?.vehicle, vehicle);
  assert.equal(await controller.mountPlayerBoat(candidate.vehicle, candidate.player), true);
  assert.equal(controller.bot.vehicle, vehicle);
});

test("没有玩家乘坐的船不会成为 Bot 的上船目标", () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); } });
  const looseBoat = { id: 9, name: "oak_boat", position: vector(1, 0, 0), passengers: [] };
  const playerEntity = { id: 3, username: "Alex", position: vector(1, 0, 0), vehicle: looseBoat };
  controller.bot = {
    entity: { id: 1, position: vector(0, 0, 0) },
    vehicle: null,
    players: { Alex: { entity: playerEntity } }
  };
  assert.equal(controller.findJoinablePlayerBoat(), null);
});

test("战斗目标筛选只选择敌对生物，不会误攻击动物", () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); } });
  controller.bot = {
    entity: { id: 1, position: vector(0, 0, 0) },
    entities: {
      cow: { id: 2, name: "cow", position: vector(1, 0, 0) },
      zombie: { id: 3, displayName: "Zombie", position: vector(4, 0, 0) }
    }
  };
  assert.equal(controller.findNearestHostile()?.id, 3);
});

test("夜晚附近有床时自主决策会优先睡觉", async () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  const bed = { name: "white_bed", position: { x: 2, y: 0, z: 0 } };
  let sleepCalls = 0;
  controller.bot = {
    entity: { position: { x: 0, y: 0, z: 0 } },
    time: { isDay: false },
    health: 20,
    food: 20,
    players: {},
    inventory: { emptySlotCount: () => 1, items: () => [] },
    pathfinder: { goal: null, setGoal() {} },
    clearControlStates() {}
  };
  controller.nextEquipmentCheckAt = Infinity;
  controller.findNearestHostile = () => null;
  controller.bedBlockNames = () => ["white_bed"];
  controller.findNearestBlock = () => bed;
  controller.sleepInBed = async () => { sleepCalls += 1; return true; };
  assert.equal(await controller.evaluateWorld(), undefined);
  assert.equal(sleepCalls, 1);
});

test("HumanPathfinder 门恢复后会重新执行原目标", async () => {
  let calls = 0;
  let opened = 0;
  class Movements {
    constructor() { this.openable = new Set(); }
  }
  const bot = {
    entity: { position: {} },
    registry: { blocksByName: { oak_door: { id: 1 } } },
    pathfinder: {
      goal: null,
      setMovements() {},
      setGoal(goal) { this.goal = goal; },
      async goto(goal) {
        calls += 1;
        if (calls === 1) throw new Error("NoPath: No path to the goal!");
        this.goal = goal;
      }
    },
    clearControlStates() {}
  };
  const api = { Movements, goals: { GoalNear: class { constructor(x, y, z, distance) { Object.assign(this, { x, y, z, distance }); } } } };
  const human = new HumanPathfinder(bot, api, { debug() {}, info() {}, warn() {} }, {
    openBlockedPassage: async () => { opened += 1; return true; }
  });
  assert.equal(await human.gotoNear({ x: 2, y: 0, z: 0 }, 1, 100), true);
  assert.equal(calls, 2);
  assert.equal(opened, 1);
});

test("HumanPathfinder 只把已打开的木门标记为可通行并禁用原生开门队列", () => {
  class Movements {
    constructor() { this.openable = new Set(); }
    getBlock() { return { type: 1, name: "oak_door", safe: false, shapes: [[0, 0, 0, 1, 2, .12]], getProperties: () => ({ open: true }) }; }
  }
  const bot = {
    entity: { position: {} },
    registry: { blocksByName: { oak_door: { id: 1 } } },
    pathfinder: { setMovements() {} }
  };
  const human = new HumanPathfinder(bot, { Movements }, { debug() {}, info() {}, warn() {} });
  human.configure();
  assert.equal(human.movements.canOpenDoors, false);
  assert.equal(human.movements.getBlock({}, 0, 1, 0).safe, true);
  class ClosedMovements extends Movements {
    getBlock() { return { type: 1, name: "oak_door", safe: false, shapes: [[0, 0, 0, 1, 2, .12]], getProperties: () => ({ open: false }) }; }
  }
  const closedHuman = new HumanPathfinder(bot, { Movements: ClosedMovements }, { debug() {}, info() {}, warn() {} });
  assert.equal(closedHuman.configure().getBlock({}, 0, 1, 0).safe, false);
});

test("HumanPathfinder 跑酷只保留一格和两格间隔的安全落点", () => {
  class ParkourMovements {
    constructor() {}
    getMoveParkourForward(node, direction, neighbors) {
      for (const distance of [2, 3, 4]) {
        neighbors.push({ x: node.x + direction.x * distance, y: node.y, z: node.z, parkour: true, cost: 1 });
      }
    }
    getBlock(origin, dx, dy, dz) {
      const x = origin.x + dx;
      const y = origin.y + dy;
      const supported = y === -1 && [0, 2, 3].includes(x);
      return { physical: supported, safe: !supported && y >= 0, liquid: false };
    }
    getNumEntitiesAt() { return 0; }
  }
  const bot = {
    entity: { position: {} },
    pathfinder: { setMovements(movements) { this.movements = movements; } }
  };
  const human = new HumanPathfinder(bot, { Movements: ParkourMovements }, { debug() {}, info() {}, warn() {} });
  const movements = human.configure();
  const neighbors = [];
  movements.getMoveParkourForward({ x: 0, y: 0, z: 0 }, { x: 1, z: 0 }, neighbors);
  assert.equal(movements.allowParkour, true);
  assert.deepEqual(neighbors.map((move) => move.x), [2, 3]);
  assert.equal(neighbors[1].parkourDistance, 3);
});

test("门恢复只选择位于 Bot 与目标之间的门", () => {
  const controller = new MinecraftBotController({}, { publish() {} });
  controller.bot = { entity: { position: { x: 0, y: 0, z: 0 } } };
  const between = { position: { x: 2, y: 0, z: 0 } };
  const behind = { position: { x: -2, y: 0, z: 0 } };
  assert.equal(controller.isPassageInApproach(between, { x: 5, y: 0, z: 0 }), true);
  assert.equal(controller.isPassageInApproach(behind, { x: 5, y: 0, z: 0 }), false);
});

test("随机世界互动不会把门类方块当成普通目标反复开关", () => {
  const controller = new MinecraftBotController({ mcWorkRadius: 12 }, { publish() {} });
  const vector = (x, y, z) => ({ x, y, z, distanceTo(other) { return Math.hypot(x - other.x, y - other.y, z - other.z); } });
  let matching;
  controller.bot = {
    entity: { position: vector(0, 0, 0) },
    registry: { blocksByName: { oak_door: { id: 1 }, stone_button: { id: 2 } } },
    findBlock: (options) => { matching = options.matching; return null; }
  };
  controller.findNearestInteractiveBlock();
  assert.deepEqual(matching, [2]);
});
