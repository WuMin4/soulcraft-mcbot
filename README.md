# SoulCraft MC Bot

一个基于 Node.js、Mineflayer 和 mineflayer-pathfinder 的完全自主 Minecraft Bot。

本项目从 SoulCraft MC Bot + Live2D 桌宠项目中独立拆分，只保留 Minecraft Bot。仓库中不包含 Electron、Live2D、Cubism Core、Soullink SDK、网页面板或 WebSocket 联动服务。

Bot 在正常模式下不提供聊天命令，也不能由玩家手动控制。它会观察玩家与世界状态，自主决定跟随、探索、互动、挖掘、放置、合成、战斗、进食、睡觉、钓鱼、使用容器和处理背包等行为。测试服务器可显式开启 Debug 模式，通过聊天触发指定动作。

## 环境要求

- Node.js 20.19 或更高版本
- 可连接的 Minecraft Java 版服务器
- 离线服务器使用 `MC_AUTH=offline`
- 正版账号登录可使用 `MC_AUTH=microsoft`

## 安装与运行

```powershell
npm install
Copy-Item .env.example .env
npm start
```

首次运行前编辑 `.env`，至少确认以下配置：

```dotenv
MC_HOST=localhost
MC_PORT=25565
MC_USERNAME=SoulCraftBot
MC_AUTH=offline
MC_VERSION=
```

`MC_VERSION` 留空时由 Mineflayer 自动识别服务器版本。开发时可使用：

```powershell
npm run dev
```

## 行为配置

频率参数通常以 `1` 为标准强度，`0` 表示关闭或极低，最高值见程序限制。

| 配置 | 默认值 | 说明 |
| --- | ---: | --- |
| `MC_FOLLOW_RADIUS` | `32` | 玩家过远时开始跟随的范围 |
| `MC_REACTION_RADIUS` | `5` | 感知玩家动作的范围 |
| `MC_INTERACTION_FREQUENCY` | `1` | 主动互动频率 |
| `MC_ROAM_FREQUENCY` | `1` | 自主游荡频率 |
| `MC_AMBIENT_LOOK_FREQUENCY` | `1` | 空闲视角动作频率 |
| `MC_MINING_FREQUENCY` | `1` | 挖掘行为频率 |
| `MC_PLACEMENT_FREQUENCY` | `1` | 放置和搭建行为频率 |
| `MC_COMBAT_AGGRESSION` | `1` | 战斗主动程度 |
| `MC_ACTION_INTERVAL_MIN` | `2.5` | 世界动作最短间隔（秒） |
| `MC_ACTION_INTERVAL_MAX` | `6.5` | 世界动作最长间隔（秒） |
| `MC_ALLOW_TELEPORT` | `true` | 未检测到远处玩家实体时允许尝试传送 |

完整配置见 [.env.example](./.env.example)。

## Debug 模式

Debug 模式默认关闭。只建议在本地或受信任的测试服务器开启，因为开启后任何能发送聊天消息的玩家都可以要求 Bot 执行动作。

```dotenv
BOT_DEBUG_MODE=true
BOT_DEBUG_PREFIX=!bot
```

聊天命令：

```text
!bot actions       查看可执行动作
!bot status        查看当前状态
!bot run fight     执行指定动作
!bot mine          也可以省略 run
!bot run 5s mine; 5s place
                    5 秒后挖掘，完成后再等 5 秒放置
!bot stop          中止战斗、当前移动目标或尚未执行的延迟步骤
```

延迟单位支持 `ms`、`s`、`m`，最长单步延迟为 10 分钟。多步动作使用分号或逗号分隔，每一步的延迟从上一步执行完成后开始计算，例如 `!bot sequence 2s look, 3s roam, 1s jump`。

动作包括：`status`、`stop`、`roam`、`look`、`sneak`、`jump`、`follow`、`world`、`mine`、`place`、`craft`、`interact`、`container`、`pickup`、`eat`、`armor`、`fight`、`fish`、`bucket`、`animal` 和 `sleep`。

自主放置会优先使用加工后的方块。原木、泥土、石头、矿石、沙砾、自然植物等可直接从环境获得的原始方块优先级较低；木板、石砖、玻璃、混凝土及其他加工或合成方块优先级较高。搭建随机结构时通常也会优先选择加工方块，但会保留少量混合自然材料的可能。

关闭 `BOT_DEBUG_MODE` 后不会注册聊天监听器，普通自主模式仍然不响应聊天。

## 日志

终端会显示运行日志，文件日志默认写入 `logs/bot.log`。可通过以下配置调整：

```dotenv
BOT_LOG_LEVEL=info
BOT_LOG_FILE=logs/bot.log
BOT_LOG_CONSOLE=true
```

## 测试

```powershell
npm test
```

真实连接、挖掘、放置、合成和战斗仍需在测试服务器中验证。建议先使用允许离线登录、关闭玩家伤害或启用备份的本地测试服。
