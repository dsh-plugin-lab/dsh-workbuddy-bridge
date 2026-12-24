# 国内版 CN 桌面设备身份：5.13.x 的 `X-Device-Token` 与官方头组

状态：生效

## 问题

WorkBuddy 5.13.x 桌面端（Windows）把 CN 网关从「只校验登录 token」升级为校验**设备身份**：

- 请求必须带由本机已安装桌面端自带的 Turing Shield 原生 SDK 生成的 `X-Device-Token`
  （`turingSdk.channelId` 来自 `cli/product.json`，官方约每 5 分钟刷新一次）；缺令牌的 chat
  第一次可能被放行，随后会话被上游吊销，表现是插件登录快速失效（需在桌面上重新登录）。
- 同一批请求还带整套官方桌面身份头：三段式 UA、`X-Client-*`、`X-Agent-*`、`X-IDE-*`、
  `X-Private-Data`、`X-Conversation-*` / `X-Root-Request-ID`、8 个 `X-Stainless-*` 与 OTel/b3
  trace 头族；refresh 另有 `X-CodeBuddy-Request`、`X-IDE-*`、`Accept-Language: zh-CN`、32-hex
  `X-Request-ID`；目录与积分则是桌面后台服务的 `axios/1.16.1` 形态（仅 `X-Client-*` 与
  `X-Request-ID`，不带 trace 头）。

改动前的插件只在 macOS 上有 CN 桌面发现（`installedCnApp()` 仅 darwin），Windows 上 chat 的 UA 退回
`5.5.6` 且没有 `CLI/<v>` 段，cn 路径完全没有设备令牌与这些头，于是 5.13.x 用户反复掉登录。

## 决策

1. **发现只在 Windows 且只在真实路径**：新增 `src/protocol/cn-device-identity.ts`，在 `win32` 下按
   `WORKBUDDY_APP_ROOT`（独占覆盖）→ 标准安装目录 → 卸载注册表的顺序找安装根，再从 `versions\`
   选数值最新且实际带 `native\turing-sdk\index.cjs` 的目录。`resolveChatIdentity` 只在没有测试注入时
   调用它；解析到就把 `desktop` 字段挂到 `ChatIdentity` 上。找不到安装时返回 `undefined`，旧 wire
   逐字节不变（非 Windows runner、未装桌面端机器、所有注入式单测都不受影响）。
2. **令牌进程隔离 + 内存缓存**：原生 SDK 在短命子进程 `workbuddy-turing-worker.cjs` 里加载
   （`tsdown.config.ts` 的 `copy` 把它放到 `lib/` 旁，由 `import.meta.url` 定位）。token 只在内存里：
   单飞、软 TTL 4 分钟、失败 30 秒起指数退避至 5 分钟并保留旧令牌。不落盘、不写日志、不进错误文案。
3. **失败关闭**：CN chat / probe / refresh 取不到令牌就**不调用 `fetch`**（chat 返回
   `kind:'device_token'` → shim 503；probe `status:0`；refresh 抛错）。目录与积分接口本身不被门禁，
   只附带已缓存令牌。
4. **新错误类别 `device_token`** 同步进 `client.ts` / `errors.ts` / `shim.ts` 的 `KIND_STATUS` 与
   `failureMessage`；文案不含 401/403 数字、不误触渠道门禁或套餐提示。
5. **诊断旁路** `WORKBUDDY_CN_DEVICE_TOKEN=off` 只跳过令牌阶段（身份头仍发），仅排障。
6. **启动预热**：`src/index.ts` 创建 CN 运行时后调 `warmUpCnDeviceToken()`（仅发现到安装才启动 SDK）。
7. **国际版不变**：那五头（trace + 四个 `X-Conversation-*`）仍只管 global；CN 桌面头与它们互斥。

## 替代方案

- **照官方失败时的做法，发 `X-Device-Token-Error` 并继续请求**：官方 SDK 超时会带错误码降级继续，
  但文档化的故障链正是「CN 请求没有真令牌 → 会话被吊销」。安全优先，本插件选择失败关闭并用 503 +
  文案告诉用户安装/更新桌面端；要抓包排障时走 `WORKBUDDY_CN_DEVICE_TOKEN=off`。
- **在主进程直接 `require` 安装里的原生 SDK**：原生加载失败、ABI 不匹配或 promise 挂起能直接拖垮
  DSH 宿主；子进程隔离失败只表现为一次超时。
- **把 SDK 或渠道号写死在源码里**：SDK 是用户安装的桌面端原生二进制，不能也不应随包分发；
  `channelId` 读 `product.json`，安装目录靠发现，非默认盘靠注册表，不硬编码盘符。
- **给 macOS CN 一起加这套**：没有真机证据表明 macOS 5.13.x 也校验同一套头，且无法在 CI 验证；
  本次只改 Windows（macOS 继续旧 wire），在 COMPATIBILITY 的已知缺口里明示。
- **全局默认发全部头后再清理**：会让旧路径与非 CN 路径的 wire 漂移，测试能直接钉住的「旧路径逐字节
  不变」就失效了。

## 影响

- 新源码：`src/protocol/cn-device-identity.ts`、`src/protocol/cn-official-headers.ts`、
  `src/protocol/workbuddy-turing-worker.cjs`、`tests/cn-device-identity.spec.ts`。
- 改动：`client-identity.ts`（Windows 桌面发现 + `ChatIdentity.desktop`）、`client.ts`（头、门禁、
  新 kind）、`errors.ts`（kind 联合）、`llm/shim.ts`（503 与文案）、`index.ts`（预热）、
  `tsdown.config.ts`（复制 worker）。
- 文档：`docs/COMPATIBILITY.md`、`docs/ARCHITECTURE.md`、`docs/PUBLISHING.md`、两版 README、
  `src/protocol/README.md`、`tests/README.md`。
- 契约：`ChatIdentity.desktop` 只在 Windows 发现成功时出现；注入 `resolveChatIdentity` 的测试不带它，
  因此国际版头组、旧 CN wire 与 `off` 归一化等既有契约全部原样保留。
