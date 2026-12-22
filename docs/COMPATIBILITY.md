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

**WorkBuddy 5.12 起的 Windows 安装是分阶段布局**：安装根目录的 `WorkBuddy.exe` 只剩一个
启动器（忽略 `-e`），真正的 Electron 运行时在 `versions\<版本>\<App>-app.exe` 下（CN 与
国际版各按自己的文件名）。发现命中 `versions\` 时自动选数值最新的可执行运行时
（判据：[tests/staged-runtime.spec.ts](../tests/staged-runtime.spec.ts)）；没有该目录的
旧布局行为不变。

## 模型目录来源

- **国内版**：走官方 CLI 同款接口。
- **国际版**：来自 App 界面接口（**私有实现**，上游改动可能失效）。

## 已知缺口

- **无凭据时该版模型分组不再显示** —— 插件不展示一份选了必然报错的兜底列表。
- **企业账号积分目前仅覆盖国内版**。
- **TUI 无手动检测**（界面能力，非平台缺口）。
