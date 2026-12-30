<div align="center">

<img src="server/data/ui/app-192.png" alt="星布谷地 本地抓包助手" width="140" height="140" />

# 星布谷地 · 本地抓包助手

**简体中文**

《星布谷地》（Petit Planet）纯本地封包雷达与自动化小助手（ptpltools 国服 / 多区服增强分支）

[![Stars](https://img.shields.io/github/stars/Legebriand/ptpltools-cn?color=d6a24a)](https://github.com/Legebriand/ptpltools-cn/stargazers)
[![平台](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-237483)](https://github.com/Legebriand/ptpltools-cn)
[![运行环境](https://img.shields.io/badge/Node.js-内置运行时%20·%20零第三方依赖-2f7d57)](https://github.com/Legebriand/ptpltools-cn)
[![区服](https://img.shields.io/badge/区服-国服%20CN%20·%20NA%20·%20EU%20·%20Asia%20·%20港澳台-4a9f76)](https://github.com/Legebriand/ptpltools-cn)
[![边界](https://img.shields.io/badge/网络-纯本地运行%20·%20仅监听%20127.0.0.1-54665e)](https://github.com/Legebriand/ptpltools-cn)

基于本机 UDP 封包抓取与协议解析，覆盖实时生物雷达、自适应自动捕捉、砍树挖矿瞬移采集、自动料理与进食、12 来源每日领奖、飞流星/漂流星事件与密钥热管理。

Fork 自 [ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools) · 纯 Node.js 内置模块 · WinDivert 封包捕获 · 游戏术语参照 [MaaPetit](https://github.com/architect9331/MaaPetit)

[打开本地仪表盘](http://127.0.0.1:8787/) · [快速开始](#快速开始) · [功能一览](#功能一览) · [每日领奖](#每日领奖来源对照) · [配置说明](#配置说明) · [故障排查](#故障排查)

</div>

> [!CAUTION]
>
> 本项目基于 [ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools) 修改，仅供个人学习与技术研究使用，与游戏官方无任何关联。

## 免责声明与风险提示

> [!NOTE]
>
> 本工具在本机通过 WinDivert 抓取并解密游戏自身的 UDP 封包，通过回放或构造协议请求实现自动化，**不向游戏进程注入代码、不修改游戏文件**。核心作弊逻辑基于网络数据包；部分区服按上游方式一次性读取 4096 字节 XOR 密钥表，国服（China）因进程内存保护改为从流量自动推导会话密钥 K0。

1. **用途声明**：本项目仅用于个人学习网络协议分析与自动化技术，属于非营利性的开源学习工具，请勿用于商业盈利或任何非法用途。
2. **版权归属**：游戏名称、图标与文本素材的著作权均归游戏开发商与运营商所有。本项目与《星布谷地》官方运营团队没有任何隶属关系。
3. **完全免费**：本项目在 GitHub 免费公开。若你付费购买了本工具的打包或整合版本，请立即向商家申请退款。
4. **风险自担**：请遵守《星布谷地》用户协议与相关法律法规。因使用本工具导致的账号异常、功能限制、收益追缴、封禁或物品误耗等风险，均由使用者自行承担。

> [!CAUTION]
>
> 「不注入代码、不改游戏文件」**不等于**运营方许可。游戏官方仍可能依据用户协议与反外挂规则采取限制或封禁措施。官方条款可参考：国服 [《用户协议》](https://planet.mihoyo.com/terms/user) / [《隐私政策》](https://planet.mihoyo.com/terms/privacy) ｜ 国际服 [《用户协议》](https://planet.hoyoverse.com/en-us/terms/user) / [《隐私政策》](https://planet.hoyoverse.com/en-us/terms/privacy)。

## 运行环境与获取

- **系统要求**：Windows 10 / 11（64 位），已安装《星布谷地》并能正常登录游戏。
- **无需环境配置**：已内置 `runtime\node.exe`（Node.js 26），纯原生 ESM，零第三方 npm 依赖。
- **获取方式**：直接下载本仓库 ZIP 完整解压，或执行 `git clone https://github.com/Legebriand/ptpltools-asia.git`。**请完整解压整个文件夹后再运行**，不要只把 `.cmd` 单独拷出来。
- **权限要求**：启动时需要管理员权限（UAC），供 WinDivert 网络抓包驱动挂载使用。

## 快速开始

1. **解压文件夹**：放到任意普通目录（例如 `C:\PetitPlanet-Tool`），避免放在需要特殊权限的系统目录深处。
2. **启动本工具**：双击 `Start-PetitPlanet.cmd` 并同意 UAC 提示。
   - 此发行版为 Asia Exclusive，启动器固定使用 Asia 区服，不提供其他区服选择：

     | 区服 | 时区 | 覆盖范围 |
     | --- | --- | --- |
     | **Asia** | SGT / CST / UTC+8 | 东亚、东南亚、南亚、大洋洲 |

   - `region` 固定写为 `asia`；启动器会在每次启动时重新锁定为 Asia。
   - 启动器会自动拉起本地中继、网页仪表盘和 WinDivert 代理：

     | 服务 | 地址 |
     | --- | --- |
     | 网页仪表盘 | `http://127.0.0.1:8787/`（自动打开浏览器） |
     | 本地中继（relay） | `127.0.0.1:9443` |

3. **启动游戏**：运行《星布谷地》（进程名 `PetitPlanet`）。若游戏先于工具启动，进游戏后请**切换一次场景**以抓到新的场景包。
4. **确认状态**：网页顶部状态胶囊显示「每秒自动刷新」即已就绪。页面是**简体中文暖色纸感界面**，保留原版配色与图标。

> [!TIP]
>
> 国服密钥通过登录时的 `cmd 102` 流量推导，因此**国服强烈建议先启动本工具、再登录游戏**。停止全部组件双击 `Stop-PetitPlanet.cmd` 即可（或直接关闭两个 node 进程）。

## 功能一览

- 🎯 **自适应自动捕捉**：手动抓一只生物学会请求模板后，按服务器限速自动收紧间隔、提高并发，逼近最快安全速率；支持鱼类、赶海生物与昆虫，可选「跳过 1★」。返回码 `145`（力气为 0）时自动停捕保护。
- 🪓 **砍树挖矿与瞬移采集**：默认采用 [Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) 风格 `auto_seek` 瞬移靠近采集并自动拾取掉落（斧头 `796`、镐斧 `796`，陨星矿 `39009` 自动切铲子 `5628`）；默认每棵砍 4 刀、每矿挖 6 刀，支持「仅挖陨星矿」与纯就近手动模式，结束自动还原位置。
- 🌠 **流星事件**：独立开关自动捕捉「飞流星」（捕虫网 `236` / cmd `125`）与拾取「漂流星」（cmd `943` / `0x03af`），参考 [Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) 限速节奏（0.45s/2 次捕捉、0.30s/3 次拾取）并按目标指数退避。
- 🍳 **自动料理（自动烹饪 + 自动进食）**：灶台手动做一次菜、手动吃一次食物即可学习模板；保持常备料理库存，在**力气 ≤ 阈值**（默认 `5`）时优先吃 0–2 号便携餐格（或背包食物）与「便携餐食包」（快捷键 `Z`）；带恢复确认（3 秒 +3）与连续失败 60 秒熔断保护。
- 💰 **自动出售**：去一次格连商店或手动卖一次物品学会出售 NPC（格连）；一键按每批最多 99 只卖出全部可出售生物（含**焕彩**个体），保留作物、料理与工具，支持每 1–10 小时定时出售。
- 🧭 **快速传送**：自动记录游戏内每一次真实传送点位，支持重命名、删除与一键传送。
- 📅 **每日领奖**：内置 6 个实机验证来源开箱即用，其余 6 个来源手动领一次即可自动学习模板回放，支持一键领取所选与随时停止。
- 🔍 **实时生物雷达与捕捉记录**：实时附近生物表（官方中文名 `nameZh`、类别、稀有度星级、距离与坐标），支持稀有度筛选和逐行手动「捕捉」；捕捉记录对**焕彩**个体显示「焕彩 ✨」标记与提示音。
- 🔑 **密钥热管理**：会话卡片显示密钥来源与字节长度，支持热重读 `keys-key1.bin`、网页直接导入密钥（`.bin` / hex / base64 / read-key JSON）立即生效并自动开启「手动密钥锁定」。
- 🐛 **调试模式**：详细同步/封包注入决策日志、「记录所有数据包」全量 JSONL 抓包开关、一键复制与清空；关闭调试模式不会丢失已记录日志（同步镜像到 `server\debug.log`）。

<details>
<summary>📸 看看本地仪表盘界面（简体中文 · 官方译名标签）</summary>

![星布谷地本地仪表盘：自动化、每日领奖、自动出售与快速传送](server/data/ui/readme-dashboard.png)

</details>

<details>
<summary>🧭 首次学习与各功能上手细节（展开查看）</summary>

大多数功能通过回放一次真实请求来保持与游戏协议兼容，首次使用建议按下面顺序学习：

- **自动捕捉**：游戏内手动抓一只生物 → 开启「自动捕捉」。起始间隔与流水线并发只是初值，之后按服务器限速反馈自动调节。
- **自动料理**：灶台手动烹饪一次常吃的菜（学习批量菜谱模板）+ 手动吃一次食物（学习进食请求与快捷栏）。优先直发进食请求，服务器回 `601` 时才重设 0 号格；3 秒内力气未 +3 记为未确认并换食物重试，连续 2 次未确认熔断 60 秒。
- **自动出售**：去一次**格连商店**找 NPC **格连**（或手动出售一件物品）。「一键出售生物（每批 99）」只卖生物堆叠，包含焕彩个体，不动装备/工具/料理/作物。
- **快速传送**：游戏内地图传送一次，点位自动入库，之后可重命名并一键传送。
- **自动砍树 / 挖矿**：默认参数即可用；每棵 4 刀 / 每处 6 刀可按地图树矿硬度微调，勾选「自动瞬移采集」时按 `auto_seek` 参数跑图，取消勾选则只在身边 `6.5m` 内原地采集（不注入任何 `cmd 150` 位置包）。
- **隐藏的自动刷新场景 / 快速 5001 同步**：引擎仍保留可用（cmd `5026` 原地重同步场景），卡片默认隐藏且全新配置保持关闭，不会后台自行循环刷场景。

</details>

## 每日领奖来源对照

每日领奖只发送真实可构包的领取请求，逐条核对回包返回码（请求间隔 `0.35s`、模块间 `1.2s`），已被领过的奖励会被服务器自动拒掉，不会重复领取，也不会替你点击「前往」或「购买」。

| 来源键 | 卡片勾选框标签 | 协议依据与说明 | 默认状态 |
| --- | --- | --- | --- |
| `lomi` | 络米足迹 | `ClaimFootStepReward`：常驻/每日足迹与绕星球圈数奖励 | ✅ 内置已验证，勾选 |
| `mail` | 飞件箱 | `FetchAllMail` / `TakeMailAttachment`：日常飞件与系统飞件附件 | ✅ 内置已验证，勾选 |
| `express` | 星订单 | StarDash（协议 `StarExpress`）：`StarExpressClaimRiderReward` 配送能力奖励 | ✅ 内置已验证，勾选 |
| `codex` | 万象收藏 | `CodexTakeSubTypeReward`：分类与收集度里程碑奖励 | ✅ 内置已验证，勾选 |
| `market` | 星空街市 | `BazzarDailyRewardTake` / `TakeBazzarStartupReward`：每日交游与落地签到 | ✅ 内置已验证，勾选 |
| `chef` | 烹饪能力等级 | `ReceiveChefLevelReward`：烹饪能力升级奖励 | ✅ 内置已验证，勾选 |
| `act` | 活动中心 | `ActivityCenter...`：每日签到与活动进度奖励 | 手动领一次学习模板后勾选 |
| `hab` | 星球建设 | 建设等级奖励（协议 `HabitatArchitect`，手机「星球建设」应用） | 手动领一次学习模板后勾选 |
| `wheel` | 好运转盘 | 礼帽魔术大转盘奖励领取（协议 `PrizeWheel`） | 手动领一次学习模板后勾选 |
| `season` | 赛季每日任务 | 协议 `SeasonDailyMission`，支持代入当前 TrackerId 领取 | 学习模板或代入 TrackerId 后勾选 |
| `tree` | 星球树 | 星球树升级条件奖励（协议 `PlanetTree`） | 手动领一次学习模板后勾选 |
| `stall` | 摊位收款 | 摊位收益收取（协议 `StallCollectMoney`） | 手动领一次学习模板后勾选 |

> [!NOTE]
>
> 游戏日常与签到按服务器时区每日 **06:00** 刷新。学习模板由开启抓包后的真实手动请求自动记录（缓存于本地状态文件），不需要你手动填写任何包体。赛季每日任务还会自动匹配 `SeasonDailyMissionNotify` 里的 TrackerId 字段批量代入。

## 中文名称与术语说明

- **界面与物品名**：生物、料理、物品显示名来自 `server/data/zh-names.json`（5081 条 ID→中文名对照，与官方物品中文名表同源一致）。后端内部匹配保持英文 `name` 不变，前端展示中文 `nameZh`。
- **稀有度星级**：实时生物表中的 **1★ / 2★ / 3★** 对应官方品质 **普通品质 / 紫色品质（紫品质）/ 金色品质（金品质）**。
- **焕彩个体**：`colorVariantId > 0` 的颜色变异特殊个体官方叫**焕彩**，与基础星级独立。
- **菜谱与槽位词**：菜谱配料槽位已按官方槽位词（贝类、海鱼、海鲜、水果类、蔬菜类、谷物类、荤菜、鲜花等）全量汉化；品质标签 `(Rare)` / `(Stellar)` 显示为官方食材品质「**特优紫** / **顶级金**」。
- **术语参考**：界面文案中的专有名词（飞件箱、星订单、星空街市、络米足迹、万象收藏、烹饪能力、力气、便携餐食包、镐斧、格连商店等）均参考游戏官方文本及 [MaaPetit](https://github.com/architect9331/MaaPetit) 公开中文术语校准。本项目与 MaaPetit 实现路线完全独立（MaaPetit 走图像识别 + 模拟键鼠，本项目走网络封包），并非其分支。

## 便携与密钥持久化说明

- 所有路径均相对于本文件夹，整目录可随意移动或拷贝到其他电脑。
- 设置、学到的模板、背包缓存与历史记录保存在 `server\state-cache.json`；**停止运行后删除该文件**即可恢复干净配置。
- 会话封包密钥缓存在 `server\keys-key1.bin`；手动密钥锁定状态保存在 `server\key-mode.json`（不改动 `client-config.json`）。
- 手动密钥锁定开启期间，代理推送的实时密钥和国服流量推导的 K0 都不会覆盖你导入的密钥；取消勾选即恢复自动流量推导。
- 同一时间只运行一个中继，启动器会先停掉旧的 relay / proxy 实例；本地 UDP 出口内部使用 `40000-40099` 端口段避免抓到自己。

## 配置说明

`client-config.json` 支持的字段（`region` 固定为 `asia`；自动生成 `token` 外通常无需改动）：

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `gameProcess` | WinDivert 监控的游戏进程名 | `"PetitPlanet"` |
| `relayPort` | 代理与中继之间的 TCP 端口 | `9443` |
| `token` | 本地认证令牌（为空时首次启动自动生成） | 自动生成 |
| `serverHost` | 服务监听地址，请保持 `127.0.0.1` | `"127.0.0.1"` |
| `region` | 固定区服标识 `asia`（Asia Exclusive） | `asia` |

<details>
<summary>⚙️ 环境变量覆盖与密钥导入进阶用法</summary>

`Start-PetitPlanet.cmd` 支持以下环境变量（在启动前通过 `set PP_...=...` 设置）：

| 环境变量 | 作用 |
| --- | --- |
| `PP_PORT` | 中继 TCP 端口（默认 `9443`） |
| `PP_HTTP` | 仪表盘 HTTP 端口（默认 `8787`） |
| `PP_RELAY_ONLY` | 设为任意非空值时仅启动中继 + 仪表盘，不启动 WinDivert 代理 |
| `PP_SKIP_STOP` | 启动前不结束已有的 relay / proxy 进程 |


**密钥导入文件格式**（在「会话状态」卡片点击「导入密钥」选择本地文件）：
- 原始二进制 `.bin` 文件（长度需在 `16..65536` 字节之间）；
- 纯十六进制文本（hex，允许空白分隔）；
- Base64 文本；
- read-key JSON：`{ "key1": "<base64>" }`。

导入成功会立即写入 `server/keys-key1.bin` 并热应用到当前解码会话，无需重启中继。

</details>

## 故障排查

- **仪表盘打不开**：先看 `server\relay.err.log` 和 `server\relay.log`。多半是 `8787` 端口被占用，启动前设 `PP_HTTP=8790` 和 `PP_PORT=9444` 换端口再试。
- **顶部一直停在「连接中」**：查看 `client\client.err.log` 和 `client\client.log`。确认游戏进程名与 `gameProcess` 一致、已同意 UAC；若杀毒软件拦截 WinDivert 驱动加载，请手动放行。
- **没有生物 / 场景列表为空**：工具是在进场景之后才启动的。切换一次场景或重新登录即可；也可调用 `POST /api/refresh-scene`（JSON `{"mode":"resync"}`）立即重同步一次当前场景。
- **国服自动捕捉报 retcode 145 后停了**：这是力气耗尽的正常保护，吃点食物恢复力气后重新打开自动捕捉开关即可。
- **传送点位或缓存计数异常**：停止工具，删除 `server\state-cache.json` 后重新启动。

<details>
<summary>🔬 协议与参数实现细节（国服坐标修复 · <a href="https://github.com/TunAnh0711/PetitPlanet-Photon">Photon</a> auto_seek）</summary>

**砍树 / 挖矿国服协议修正**：
- 实体位置字段 `f4.f101` 是种植网格 `{gx, gz}`，世界坐标公式为 `x = (gx - 989) * 0.3 + 47.4`、`z = (gz - 509) * 0.3 + 28.2`（早期按 `gx/100` 换算导致目标偏离几十米）。
- 距离判定实时使用客户端移动上报 `PlayMoveReq`（cmd `150`）中的真实浮点坐标，而非过期的实体初始坐标。
- 挥击模板从手动 cmd `125` 挥击包学习（提取 `f4` 长度段与 `f16`），与捕捉模板分开持久化；内置国服实测砍树默认模板 `f2=1960, f16=2333, 4 个 f14 + 21 个 f15`。
- 工具作业的 ACK 与 `cmd-34` 限速包独立处理，不再干扰自动捕捉的限速状态机。

**[Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) `auto_seek` 瞬移采集参数**：
- 距目标曼哈顿距离 ≤ `gather_range`（默认 `6.5m`）时原地直接采集；超出范围但在 `seek_radius`（默认 `120m`，上限 `500m`）内时瞬移过去。
- 瞬移落点为朝当前玩家位置后方偏移 `2.0m` 的站位点，落点上报后等待 `seek_settle_ms`（默认 `350ms`）站稳再挥击。
- 单目标瞬移冷却 `4s` 并按顺序锁定目标，避免多目标之间来回跳动；任务完成、停止或异常退出都会把位置上报恢复为真实玩家坐标。

</details>

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `Start-PetitPlanet.cmd` / `Stop-PetitPlanet.cmd` | 一键启动 / 停止入口（自提权） |
| `runtime\node.exe` | 内置 Node.js 运行时 |
| `client\` | WinDivert 抓包代理（`local-proxy.js`）与辅助脚本 |
| `server\src\` | 本地中继（`relay.js`）、协议解码与自动化引擎（`decoder.js`）、网页仪表盘（`page.js`） |
| `server\data\` | 官方中文名表 `zh-names.json`、UI 图标素材、协议命令名、引导密钥 |
| `server\state-cache.json` | 运行时生成的学习状态与设置缓存（停止后可删除重置） |
| `server\keys-key1.bin` | 运行时生成的当前会话封包密钥 |
| `server\key-mode.json` | 运行时生成的手动密钥锁定标记 |
| `shared\` | 本地隧道分帧与共享辅助模块 |

## 致谢

感谢以下项目及其作者（按 GitHub 仓库建立时间先后排序）：

- **[MaaPetit](https://github.com/architect9331/MaaPetit)**：《星布谷地》图像识别自动化小助手，为本项目提供了官方中文玩法、物品与品质术语的重要参照。
- **[PetitPlanet-Iris](https://github.com/thunderpub/PetitPlanet-Iris)**：Iris 游戏内辅助面板，为采集、钓鱼等功能玩法与交互设计提供参考。
- **[migu-assistant（米谷助手）](https://github.com/frigidluck/migu-assistant)**：只读内存生物雷达（附带图鉴与历史记录），为生物图鉴展示提供参考。
- **[PetitPlanet-Photon](https://github.com/TunAnh0711/PetitPlanet-Photon)**：[Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) 游戏内辅助套件，为自动捕捉节奏与 `auto_seek` 瞬移采集参数提供参考。
- **[mheiris](https://github.com/goodbyeandgoodriddance/mheiris)**：上游作者早期的本地抓包伴侣（自动捕捉、进食、烹饪与场景重载），是 ptpltools 系列的同门前身。
- **[petit-pro](https://github.com/yoko008/petit-pro)**：PC 协议挂与安卓逆向移植研究项目，为砍树/挖矿协议实现及中文名目录数据提供参考。
- **[ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools)**：本项目直接 fork 的上游基础，提供本地抓包中继、WinDivert 代理与网页仪表盘框架。
