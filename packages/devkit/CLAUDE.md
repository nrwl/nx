# @nx/devkit

## Architecture

`@nx/devkit` serves two purposes: it **re-exports** core types and utilities from the `nx` package, and it **defines its own utilities** that are useful for plugin authors but aren't needed by `nx` core itself.

### Entry Point Structure

```
@nx/devkit/<topic>            (goldens/<topic>.ts)
  ├── re-exports: nx/src/devkit-exports/<topic>      (public API, split by topic)
  └── exports: devkit-owned utilities for the topic (src/)

@nx/devkit/internals/<topic>  (internals/<topic>.ts)
  ├── re-exports: nx/src/devkit-internals/<topic>    (subset)
  └── exports: devkit-owned internal utilities for the topic (src/)

Deprecated barrels, kept for compatibility:
@nx/devkit (index.ts)         → nx/src/devkit-exports + ./public-api   (removed in Nx 26)
@nx/devkit/internal           → every internals/<topic>               (removed in Nx 25)

@nx/devkit/testing       → nx/src/devkit-testing-exports
@nx/devkit/ngcli-adapter → nx/src/adapter/ngcli-adapter
```

Public topics: `executors`, `generators`, `graph-plugins`, `project-graph`, `utils`, `workspace`.
Internal topics add `js` and `release`.

`nx/src/devkit-exports.ts` and `nx/src/devkit-internals.ts` are `export *` of their topic files.
Add new exports to a topic file, never to the barrel.

First-party code imports from the topic entries, and oxlint rejects the two deprecated barrels outside devkit.
A plugin worker that loads `@nx/devkit/graph-plugins` loads ~200 modules instead of the ~500 behind `@nx/devkit`.

## Version Compatibility Contract

**This is the most important thing to understand when modifying devkit or its nx entry points.**

`@nx/devkit` supports `nx` at the current major version **+/- 1 major version**. The `peerDependencies` in `package.json` encode this — e.g. `"nx": ">= 21 <= 23"` means `@nx/devkit@22` works with `nx@21`, `nx@22`, and `nx@23`.

**This tolerance applies to the root `@nx/devkit` entry only.** The `@nx/devkit/<topic>` entries re-export `nx/src/devkit-exports/<topic>`, which first ships in nx 24.2, and fail to load on an older nx. External plugins move to them once their minimum supported nx is 24.2, which is what the root entry's `@deprecated` note tells them.

**The root entry's tolerance applies to the public API surface only.** It exists for _external_ plugins, which are built against one `@nx/devkit` major and may run against a neighbouring `nx`. It does **not** extend to `@nx/devkit/internal` — see below.

### What This Means for Changes

#### `nx/src/devkit-exports/<topic>.ts` (the public API surface)

- Everything exported here becomes the public API of `@nx/devkit` and `@nx/devkit/<topic>`.
- **Minimize additions** — the file has a warning: "STOP! Try hard to not add to this API."
- New exports are safe for current consumers but adding then removing them creates breaking changes.

#### `nx/src/devkit-internals/<topic>.ts` (semi-private bridge, surfaced as `@nx/devkit/internals/<topic>`)

- These are **NOT** part of `@nx/devkit`'s public API. This barrel re-exports `nx` internals wholesale.
- It has **two classes of consumer, with different rules**:
  1. **`@nx/devkit`'s own implementation code** (`packages/devkit/src/`). This ships to external plugins, so it _does_ run under the +/- 1 major tolerance: `@nx/devkit@23` may be installed against `nx@22`. **Code here must handle the export not existing** — guard with runtime checks, or only use symbols that have existed since the oldest supported `nx` major.
  2. **First-party plugins in this repo**, via `@nx/devkit/internals/<topic>`. These are released in lockstep with the `nx` version they are built against, so they require an **exactly matching `nx`** and need no version guarding.
- `packages/devkit/src/` loads nx values through the `src/nx/<kind>/<topic>.ts` shims, never a static import of an nx topic file, because the root entry must load on nx versions without them. A shim requires the topic file when nx ships it and the full barrel otherwise. Type imports come from the barrels, since they are erased. Specs mock the nx topic file; the shared vitest setup serves each shim from it.
- **External plugins must not import `@nx/devkit/internal` or `@nx/devkit/internals/*`.** They carry no version-tolerance contract. On an nx without the topic files they fail to load, and on an nx that has them but lacks a symbol, that symbol is `undefined`, so the failure surfaces late and confusingly.

#### `packages/devkit/public-api.ts` and `goldens/<topic>.ts` (plugin-author utilities owned by devkit)

- Utilities implemented in `packages/devkit/src/` that are useful for plugin authors but not needed by `nx` core (e.g. `formatFiles`, `generateFiles`, `parseTargetString`).
- These are **defined here, not re-exported from `nx`** — devkit is the source of truth for this code.
- A new utility goes in both `public-api.ts` (for the root entry) and the matching `goldens/<topic>.ts`.
- Code here may import from `nx/src/devkit-internals`, as consumer class 1 above — it ships to external plugins, so version-guarding rules apply.

### Practical Guidelines

1. **Adding a new export to `devkit-exports/<topic>.ts`**: This is a public API addition. Keep the surface area small. Once published, removing it is a breaking change.
2. **Adding a new export to `devkit-internals/<topic>.ts`**: Safe to add. Re-export it from `packages/devkit/internals/<topic>.ts` for first-party use. First-party plugins consuming it via `@nx/devkit/internals/<topic>` ship in lockstep, so they need no version guarding; `packages/devkit/src/` code consuming it still does (see the two consumer classes above). Weigh the eager-load cost too: plugin workers load the topic it lands in, so a value export drags its whole require closure into graph construction. Prefer `export type` where the symbol is only used as a type.
3. **Removing an export from either file**: Only safe if no published `@nx/devkit` version within the supported range depends on it.
4. **Changing the signature of an existing export**: Must remain compatible across all supported `nx` major versions.

## Key Files

| File                                          | Purpose                                                         |
| --------------------------------------------- | --------------------------------------------------------------- |
| `packages/devkit/goldens/<topic>.ts`          | `@nx/devkit/<topic>`: nx topic re-export + devkit-owned exports |
| `packages/devkit/internals/<topic>.ts`        | `@nx/devkit/internals/<topic>`: first-party internals by topic  |
| `packages/devkit/index.ts`                    | Deprecated root entry: `nx/src/devkit-exports` + `public-api`   |
| `packages/devkit/public-api.ts`               | Plugin-author utilities owned by devkit, for the root entry     |
| `packages/devkit/internal.ts`                 | Deprecated `@nx/devkit/internal`: every internals topic         |
| `packages/devkit/src/nx/<kind>/<topic>.ts`    | nx topic file, or the full barrel on an nx without it           |
| `packages/nx/src/devkit-exports/<topic>.ts`   | Public API surface, by topic                                    |
| `packages/nx/src/devkit-internals/<topic>.ts` | Semi-private internals, by topic                                |
| `packages/nx/src/devkit-testing-exports.ts`   | Testing utilities for `@nx/devkit/testing`                      |
