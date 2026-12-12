import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig } from 'vitest/config'

/** Mirror the build-time define from tsdown.config.ts so tests see the same version. */
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  .version as string

/**
 * Stub CSS for the browser lane.
 *
 * The build compiles `x.module.css` into a class map (see `tsdown.config.ts`);
 * vitest resolves the import directly, so it needs the same shape. Returning the
 * key itself keeps `css.card === 'card'`, which is what assertions read.
 *
 * Official UI packages ship plain `*.css` side-effect imports too. Those are
 * invisible to assertions, so they collapse to an empty module.
 */
const cssStub = {
  name: 'css-stub',
  enforce: 'pre' as const,
  resolveId(id: string) {
    return id.endsWith('.css') ? `\0css:${id}` : null
  },
  load(virtualId: string) {
    if (!virtualId.startsWith('\0css:')) return null
    return virtualId.includes('.module.css')
      ? 'export default new Proxy({}, { get: (_target, key) => String(key) });'
      : 'export default {};'
  },
}

/**
 * The official packages the browser tests import carry bare `*.css` imports.
 * Vite only rewrites those for inlined modules, so exactly these two go through
 * the transform pipeline — no more, or the lane drags the whole @deepseek-ai
 * tree (shiki included) through it per file.
 */
const CSS_IMPORTING_OFFICIAL_PACKAGES = [
  /@deepseek-ai\/dsh-client-ui-primitives/,
  /@deepseek-ai\/dsh-client-store/,
] as const

/**
 * Resolve the primitives **source** barrel, not the shipped `/client` bundle.
 *
 * Since 0.3.0-rc.1 the package root exports no values (`lib/index.js` is the
 * empty `apply` of its `immediately` Client row) and the values live in
 * `/client`, which is a **browser module-loader bundle**: its only top-level
 * statement is `window.__ModuleLoader__.load({ id, chunk, factory })`, it has
 * zero `import`/`export` statements of its own, and the factory hands the real
 * exports to the loader. So no Node process can import it — a `window` stub
 * would not help, because the module contributes no ESM names either way.
 *
 * The package publishes its TypeScript sources (`files` includes `src`, and
 * `exports` maps `./src/*`), so the lane compiles the same code the bundle is
 * built from. This is a **test-environment** decision only: `src/**` keeps
 * importing `/client`, and the build still externalises it.
 *
 * The cost is on the record: the lane now exercises host *source*, not host
 * *artifacts*. It never exercised the artifact — that bundle cannot load
 * outside a browser — so the only artifact-level judge remains a real host.
 */
const PRIMITIVES_CLIENT_ALIAS = {
  find: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/,
  replacement: createRequire(import.meta.url).resolve(
    '@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts',
  ),
} as const

/**
 * vitest 4's `projects` run each entry as its own vite server and do NOT
 * inherit vite-level options (`define`, `plugins`, `resolve`) from the
 * top-level config — only the `test` block is merged. The version define
 * therefore has to be repeated per project, or `src/version.ts` falls back
 * to its `'0.0.0-dev'` marker and `tests/version.spec.ts` goes red.
 */
const VERSION_DEFINE = { __DSH_WORKBUDDY_VERSION__: JSON.stringify(PACKAGE_VERSION) }

export default defineConfig({
  test: {
    /**
     * Sandbox/CI environments can degrade vitest's worker heuristic to a single
     * fork, serializing ~30 host specs into a >20 min run. Pin the pool size so
     * the lane stays parallel regardless of environment detection.
     */
    maxWorkers: 8,
    minWorkers: 2,
    /**
     * Coverage gate.
     *
     * `include` names TypeScript explicitly instead of the obvious `src/**`:
     * that directory also holds every subtree's `README.md`/`AGENTS.md`, two
     * `.module.css` files and one `.d.ts`, and the v8 provider parses whatever
     * it is handed — a bare `src/**` prints 20 `RolldownError: Parse failed`
     * stacks per run. Those files are dropped right after, so the numbers come
     * out identical; only the log noise is avoidable.
     *
     * `lib/**` is build output and `tests/**` is the harness itself — counting
     * either would let the number move without a line of source changing. The
     * `node_modules` entry backs that up: the browser lane inlines two official
     * packages, and their `//# sourceMappingURL=index.js.map` points at a map
     * they do not publish. A plain run only warns about it, but the v8
     * provider's remap throws.
     */
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['lib/**', 'tests/**', 'node_modules/**', '**/*.d.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 70, statements: 70, functions: 60, branches: 60 },
    },
    projects: [
      {
        define: VERSION_DEFINE,
        test: {
          name: 'host',
          include: ['tests/**/*.spec.ts'],
          exclude: ['tests/browser/**'],
          environment: 'node',
        },
      },
      {
        define: VERSION_DEFINE,
        plugins: [cssStub],
        /**
         * `projects` do not inherit vite-level `resolve` from this file (see the
         * `VERSION_DEFINE` note above), so the primitives alias is repeated here.
         */
        resolve: { alias: [PRIMITIVES_CLIENT_ALIAS] },
        test: {
          name: 'browser',
          include: ['tests/browser/**/*.spec.ts'],
          environment: 'node',
          setupFiles: ['tests/browser/setup.ts'],
          server: { deps: { inline: [...CSS_IMPORTING_OFFICIAL_PACKAGES] } },
        },
      },
    ],
  },
})
