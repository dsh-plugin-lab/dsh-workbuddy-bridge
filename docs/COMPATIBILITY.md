# COMPATIBILITY — 平台支持与已知限制

**层：活**（随代码走；宿主兼容范围以 `package.json` 的 `engines.dsh` 为准）。

## 宿主版本

宿主兼容范围（下限与上限）以 [package.json](../package.json) 的 `engines.dsh` 为准（唯一真源，此处不复制会漂的值），
不做跨代兼容。**devDeps 锁定的宿主版本可能与实际运行的宿主错位**——改代码前先核对，
判据与处置见根 [AGENTS.md](../AGENTS.md) 的活跃坑。
判定方式与判据命令见 [PUBLISHING.md](PUBLISHING.md) 的「平台契约的取真源方式」。

## 凭据发现（按平台）

| 平台 | 行为 |
|---|---|
| macOS | 先读 `~/.workbuddy/auth`（国际版 `~/.workbuddy-ai/auth`），再回退 App 自己的旧 `Application Support` 路径 |
| Windows | 先读 `%USERPROFILE%\.workbuddy\auth`（国际版 `%USERPROFILE%\.workbuddy-ai\auth`），再依次回退 Legacy Local 与 Roaming AppData（实测可用） |
| Linux | 先读 `~/.workbuddy/auth`（国际版 `~/.workbuddy-ai/auth`），再回退 XDG 目录；Electron 固定取 deb 安装的 `/opt/WorkBuddy/workbuddy`（实测 5.11.8，**不走 PATH**——包装器会遮蔽真二进制），不在时按未找到处理 |
| WSL | 优先读挂载的 Windows 用户目录（5.13 新路径与 Legacy 路径），再回退原生 Linux 路径 |

找不到时用 `WORKBUDDY_AUTH_FILE`（国际版 `WORKBUDDY_AI_AUTH_FILE`）指定实际文件。

WorkBuddy 5.13 把登录凭据从旧的 `CodeBuddyExtension/Data/Public/auth` 迁到了上面的 home 路径；
旧文件留在原地但不再更新，所以新路径排在最前、旧路径只作迁移前的回退（issue #60）。
一旦 5.13 的 home 目录已经存在，它就代表当前登录状态——里面没有凭据时按未登录处理，不再回退读取冻结的旧文件。
插件页里保存的登录文件路径通过 volatile 引用在下一次读取时生效，不需要重挂插件。

桌面凭据是 at-rest 加密的，**取凭据必须用 WorkBuddy 自带的 Electron**；发现策略按平台选
（`cnAppDiscovery()`，宿主与 CLI 共用一处），默认路径也按策略取 —— 两者混用会让一条策略
报出另一条平台的路径。判据见根 [AGENTS.md](../AGENTS.md) 的活跃坑。

**桌面登录态只读，插件只续期自己的会话**（issue #59）：从桌面 App 读到的凭据不会拿它的
refresh token 去刷新（那会轮换桌面端的副本、把 App 踢下线）；插件只刷新自己签发的会话
（`source: 'dsh'` 的自留副本）。桌面凭据快到期时插件会重读桌面文件（取 App 刚写入的新
token），仍未更新则保留可用 token，过期后提示去桌面 App 重新登录。判据：
[tests/auth.spec.ts](../tests/auth.spec.ts) 的「desktop sign-in is read-only」。

**WorkBuddy 5.12 起的 Windows 安装是分阶段布局**：安装根目录的 `WorkBuddy.exe` 只剩一个
启动器（忽略 `-e`），真正的 Electron 运行时在 `versions\<版本>\<App>-app.exe` 下（CN 与
国际版各按自己的文件名）。发现命中 `versions\` 时自动选数值最新的可执行运行时
（判据：[tests/staged-runtime.spec.ts](../tests/staged-runtime.spec.ts)）；没有该目录的
旧布局行为不变。

## 国内版桌面设备身份（Windows，WorkBuddy 5.13.x）

国内网关自 5.13.x 桌面端起校验设备身份：请求带官方桌面身份头与 `X-Device-Token`（由本机
已安装的 WorkBuddy 自带 Turing Shield SDK 用 `turingSdk.channelId` 生成，官方约每 5 分钟刷新）。
缺令牌的 CN chat 第一次可能被放行，随后会话被吊销，表现是插件登录快速失效。

- **发现**：只在该插件运行于 Windows、且能用无注入路径找到带 `native\turing-sdk\index.cjs`
  的分阶段安装时启用。候选根目录 = `WORKBUDDY_APP_ROOT`（显式覆盖，只查这一处）或
  `%ProgramFiles%\WorkBuddy`、`%ProgramFiles(x86)%\WorkBuddy`、
  `%LOCALAPPDATA%\Programs\WorkBuddy` 加卸载注册表（`reg.exe` 三个 Uninstall hive）找到的安装根。
  版本优先取 `versions\` 下数值最新、同时具备 `native\turing-sdk\index.cjs`、有效 `turingSdk.channelId`
  与普通文件 `WorkBuddy-app.exe` 的目录；若机器上存在带 SDK 的 5.13.x 目录但缺少 `WorkBuddy-app.exe`，
  仍按桌面身份进入失败关闭（不回退为无令牌的旧请求形态），修复桌面端安装后无需重启宿主即可恢复。
  `cli\package.json` 提供内置 CLI 版本（UA 的 `CLI/<v>` 段），`cli\product.json` 提供
  `applicationName` 与 `turingSdk.channelId`。
- **请求头**：CN 的 chat/probe 带三段式 UA（`WorkBuddy/<桌面版本> WorkBuddy/<桌面版本> CLI/<CLI版本>`）、
  `X-Client-Version` / `X-Client-Platform: windows` / `X-Client-Product`、`X-Agent-*`、
  `X-IDE-*`、`X-Private-Data`、`X-Conversation-ID` / `X-Conversation-Request-ID` /
  `X-Conversation-Message-ID` / `X-Request-ID` / `X-Root-Request-ID`（probe 与无会话请求逐请求生成；
  常规 DSH 会话聊天默认按「账号 + 模型 + 会话」复用稳定的 `X-Conversation-ID` 与 `X-Root-Request-ID`，
  其余标识逐请求生成）、8 个 `X-Stainless-*` 与 OTel/b3 trace 头族；refresh 带
  `X-CodeBuddy-Request`、`X-IDE-*`、`Accept-Language: zh-CN`、32-hex `X-Request-ID` 与 trace 头族；
  目录与积分走桌面后台服务形态（`axios/1.16.1`、`X-Request-ID`、`X-Client-*`，不带 trace 头）。
- **令牌生命周期**：只在内存缓存（不落盘、不打日志、不进错误文案）；单飞并发查询；软 TTL 4 分钟；
  失败按 30 秒起指数退避至 5 分钟，失败期间保留旧令牌继续用；插件启动时在后台预热。
  SDK 在短生命周期子进程（`workbuddy-turing-worker.cjs`，随构建产物发布在 `lib/` 旁）里加载，
  由所选分阶段目录内的 `WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`）启动，
  避免由 Node.js 宿主加载 `TuringShieldSDK.dll` 触发会话异步吊销（issue #67），同时保证原生加载失败、挂起或崩溃不会拖垮宿主。
- **失败关闭**：CN chat / probe / refresh 取不到令牌时**不发出请求**；chat 返回类别 `device_token`
  （宿主 shim 映射为 HTTP 503），probe 返回 `status: 0` 且 `streamed: false`，refresh 抛错不调用
  `fetch`。目录与积分接口本身不被网关门禁，令牌只是尽力附带（没有就不带，不阻断）。
- **诊断旁路**：启动宿主前设置 `WORKBUDDY_CN_DEVICE_TOKEN=off` 会跳过令牌阶段（仍发官方身份头），
  **仅用于排障**，正常使用不建议开启。
- **平台范围**：仅 Windows CN 安装生效；macOS CN、Linux、WSL 与国际版维持原有请求形状（无这些头、
  无令牌门禁）。测试注入的 `resolveChatIdentity` 不带 `desktop` 时同样维持旧 wire。

## 模型目录来源

- **国内版**：走官方 CLI 同款接口。
- **国际版**：来自 App 界面接口（**私有实现**，上游改动可能失效）。

## 已知缺口

- **无凭据时该版模型分组不再显示** —— 插件不展示一份选了必然报错的兜底列表。
- **企业账号积分目前仅覆盖国内版**。
- **CN 桌面设备身份只覆盖 Windows**：macOS CN 仍按旧形状发请求（未修复该平台的设备身份校验）；
  Linux/WSL 无官方桌面安装可发现，同样维持旧行为。
- **Turing SDK 子进程与注册表发现**只在 Windows 真实安装上可用；CI 只覆盖注入 seam 的离线判据
  （[tests/cn-device-identity.spec.ts](../tests/cn-device-identity.spec.ts)）。
- **TUI 无手动检测**（界面能力，非平台缺口）。
