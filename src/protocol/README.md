# src/protocol/ — 文件索引

职责：见 [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)

- app-version.ts
- client-identity.ts
- client.ts
- cn-device-identity.ts —— Windows CN 桌面发现（`versions\<v>\resources\app.asar.unpacked`，标准目录 + 注册表）、`X-Device-Token` 内存缓存/单飞/退避与失败关闭
- cn-official-headers.ts —— 官方桌面请求头构造（`X-Client-*`、`X-Agent-*` / `X-IDE-*`、`X-Stainless-*`、trace 头族、refresh 与 axios 后台头）
- workbuddy-turing-worker.cjs —— 短命子进程：加载安装自带的 Turing SDK 取设备令牌
- errors.ts

变更影响路由：改本目录 → 同步根 [AGENTS.md](../../AGENTS.md) 的待办与活跃坑；设计变化写 [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)
