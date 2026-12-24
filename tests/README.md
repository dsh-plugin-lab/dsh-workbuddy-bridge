# tests/ — 文件索引

职责：见 [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)

- adapter.spec.ts
- app-version.spec.ts
- auth.spec.ts
- cache-affinity.spec.ts —— HY4 缓存标识的作用域，以及从 DSH 会话到上游请求头的传递
- catalog-lifecycle.spec.ts
- catalog-store.spec.ts
- chat-identity-wire.spec.ts —— chat / probe 的身份头硬编码在 wire 上（UA 形态、共享头族逐字节不变），
  以及国际版渠道身份头组：五头形态、每请求重新生成、`X-Trace-ID` 反 UUID、CN 无五头
- cn-device-identity.spec.ts —— Windows CN 桌面设备身份：分阶段安装发现（临时目录、注入注册表根）、
  Turing 令牌缓存/单飞/退避/超时、chat/probe/refresh 失败关闭（`fetch` 调用数为 0）与官方请求头、
  目录/积分的 axios 形态、旧 wire 与国际版不受影响
- client-identity.spec.ts
- credit-log.spec.ts
- credit-route.spec.ts
- css-modules.spec.ts —— CSS module 的类名引用必须能解析：`css.x` 不受类型检查，写错就是**静默无样式**
- desktop-credential-protection.spec.ts
- desktop-doctor.spec.ts
- dual-routes.spec.ts
- efforts.spec.ts —— `resolveEfforts()` 的判据表，含 adapter 与状态文档逐例一致（两半体不能各答一套）；
  另含 `resolveDefaultEffort()`：默认档位永远落在档位集里（它决定选择器里还没有「Default」一项）
- electron-discovery.spec.ts
- electron-reason-code.spec.ts
- host-heartbeat.spec.ts
- linux-discovery.spec.ts —— #51：Linux 上凭据文件半边早已支持（XDG），发现这半边补上 deb 固定路径
  `/opt/WorkBuddy/workbuddy`（不走 PATH）；平台→策略映射经纯函数全平台可断言
- locales.spec.ts —— 词条键必须有人读：删掉一个 UI 元素时它的词条会**静默留下**（键集是闭合联合，只挡住反向错误）
- loopback.spec.ts
- model-visibility.spec.ts
- prepare.spec.ts
- probe-route.spec.ts
- probe-service.spec.ts
- probe-store.spec.ts
- probe.spec.ts
- reasoning-merge.spec.ts —— 过真 seam 的合并判据（声明 vs 观测），以及选择器默认档位的两处上报
  （`resolveModelInfo` 与 `resolveCallConfig` 必须给出同一个值）
- redlines.spec.ts —— 红线总集：平台契约（槽的 kind / 设置命名空间）、插件页样式档位（字号 / 行高 / 描边 / token）、文档里的宿主版本提示
- shim.spec.ts
- staged-runtime.spec.ts —— WorkBuddy 5.12 起的 Windows 分阶段布局：发现必须选 `versions\<版本>\` 下的
  真运行时，不 spawn 根目录只剩的启动器（判据断言「实际 spawn 了哪个二进制」）
- status-document.spec.ts —— 状态文档形状守卫的两侧：读者能处理的要放行，会在渲染期抛错的要拒绝
- upstream.spec.ts
- variants.spec.ts
- version.spec.ts
- web-status.spec.ts
- 子目录：browser —— **真实 React 树**的浏览器半边用例（卡片渲染契约、composer 控件、配置控制器）。折叠头的展开走 [browser/README.md](browser/README.md) 的 `expandDisclosure`，不是找第一个按钮

变更影响路由：改本目录 → 同步根 [AGENTS.md](../AGENTS.md) 的待办与活跃坑；设计变化写 [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)
