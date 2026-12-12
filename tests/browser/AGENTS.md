# tests/browser/ — 规则层

继承根规则 [../../AGENTS.md](../../AGENTS.md) 与 tests/ 规则层 [../AGENTS.md](../AGENTS.md)。

tests/browser/ 特有约束：

- 本目录跑**真实 React 树**（react-test-renderer），不是纯函数替身
- **不要**把 `@deepseek-ai/dsh-client-ui-primitives/client` 的 alias 从 `vitest.config.ts` 删掉：它指向该包随包发布的
  **源码**，因为产物 `/client` 是浏览器模块加载器的 bundle，Node 里 import 不了（补 `window` 也没用，它自身零 ESM 名）。
  这条 lane 因此跑的是宿主**源码**而非产物 —— 产物级判据只有真机
- 全局替身（fetch / 定时器 / 环境变量）与 React 树卸载清理由 `harness.ts` 的 `useBrowserStubs` 与
  `useTree` 负责，用例不自己手写替身
- `setup.ts` 只置 `IS_REACT_ACT_ENVIRONMENT`，别往里加别的
- 折叠头的点法与「不要找第一个按钮」的判据 → 见 [README.md](README.md) 的「折叠头怎么点」
