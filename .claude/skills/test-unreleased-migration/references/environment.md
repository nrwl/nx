# Environment and known traps

## Agent variables

nx detects an agent from these variables (`packages/nx/src/native/utils/ai.rs`).
Some count only with a specific value, such as `PAGER` together with Cursor's
variables. Removing all of them is the simple way to run without an agent.
Copy the array into `<scratch>/run-env.sh` (SKILL.md section 2):

```bash
AGENT_VARS=(-u CLAUDECODE -u CLAUDE_CODE -u REPL_ID -u PAGER -u CURSOR_TRACE_ID
  -u COMPOSER_NO_INTERACTION -u OPENCODE -u GEMINI_CLI -u VSCODE_AGENT
  -u CODEX_THREAD_ID -u SUPERSET_AGENT_ID -u COPILOT_CLI -u ANTIGRAVITY_AGENT
  -u GROK_SESSION_ID -u GROK_AGENT)
env "${AGENT_VARS[@]}" <variables> ./node_modules/.bin/nx migrate ... < /dev/null
```

Keep the flags in an array: zsh does not split `env $AGENT_VARS` into words, so
the variables survive and nx runs as if an agent called it. Check a pane with
`env | grep -c -E '^(CLAUDECODE|CLAUDE_CODE|CODEX_THREAD_ID|OPENCODE|COPILOT_CLI)='`.

## Registry variables

`RUN_ENV` in `<scratch>/run-env.sh` sets the registry for every package
manager at once. Each reads `npm_config_registry` and `NPM_CONFIG_REGISTRY`,
plus its own:

| Package manager | Variables                                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| npm             | none beyond the two above                                                                            |
| pnpm            | `pnpm_config_registry=$R`                                                                            |
| yarn 2+         | `YARN_NPM_REGISTRY_SERVER=$R YARN_UNSAFE_HTTP_WHITELIST=127.0.0.1`, and `YARN_GLOBAL_FOLDER` (below) |
| bun             | `BUN_CONFIG_REGISTRY=$R`                                                                             |

Install after generate with `pnpm install --no-frozen-lockfile`,
`YARN_ENABLE_IMMUTABLE_INSTALLS=false yarn install`, `bun install` or
`npm install`.

## What stays on the machine

No config file points at the registry: each command reaches it through its own
environment variables. Package manager caches keep what they fetched through
it:

- bun: cache entries named `<package>@<version>@@127.0.0.1@@@1`, with a hash
  in place of a prerelease tag. The key holds the host but not the port, so registries on other ports share them. An
  install from the public registry uses the entry without a host.
- npm: entries in its cache for the registry's URLs.
- pnpm: a metadata folder named `127.0.0.1+<port>` in its cache.
- yarn: nothing while `YARN_GLOBAL_FOLDER` points into the scratch dir. The
  session's first Yarn install then downloads every package into it (885 MB
  and 39s for nx-examples, against 7s from the shared cache).
  Without it, Yarn's metadata cache in `~/.yarn/berry/metadata/npm/` keeps
  tarball URLs filed under `127.0.0.1` without the port. A later registry on
  another port then fails installs that run without a lockfile, such as nx's
  temporary CLI install, and nx falls back to the clone's installed nx.

The nx packages carry a version no other project asks for. The other bun, npm
and pnpm entries are packages the registry fetched from the public registry.
Leave them: deleting entries from a shared cache can break other sessions'
installs.

## Lockfiles

- **bun** writes the local registry into every tarball URL in `bun.lock`, so
  the lockfile diff covers every package. Review the `package.json` diff
  instead. nx's own install before a run can rewrite a few more entries, and
  nx then commits them as the checkpoint.
- **pnpm** changes the peer-dependency suffix of every package that depends on
  an `@nx/*` package, so `pnpm-lock.yaml` changes by thousands of lines.
- **yarn 2+** records no registry URL in `yarn.lock`; its diff shows the nx
  packages only.
- An install with no lockfile change keeps swapped files (checked with pnpm 10,
  yarn 4 and bun 1.3). `swap-packages.mjs --check` tells you when one does not.

## Repos

- **nx-examples:** a fresh clone fails `ProductsApi:build` with `NETSDK1004`
  until `dotnet restore` runs in `apps/products-api`. Polygraph's setup installs
  only the JavaScript dependencies.

## Agents

- Claude Code and Codex each ask once to trust a fresh clone. Codex saves the
  answer in the user's Codex config.
- An agent whose user rules forbid unrequested commits asks whether nx should
  commit before the first step. nx's agent runs commit by default.
- Codex in its `workspace-write` sandbox without network runs
  `NX_MIGRATE_USE_LOCAL=true nx migrate --run-migrations --skip-install --no-create-commits`.
  The run then uses the clone's installed nx, installs nothing and commits
  nothing. Report the command an agent ran alongside its result.
- When a run starts with uncommitted changes, nx commits them first as
  `chore: [nx migration] checkpoint before running migrations`.
- nx's completion tally counts the final validation pass as an applied step.
- nx skips an agent CLI whose `--version` fails, such as a mise shim with no
  version configured for the clone, and warns before the agent picker.

## Versions

- The published `@nx/devkit` accepts nx through `^<major>.0.0-0` for
  prereleases, so every `<major>.<minor>` prerelease after `<major>.0.0` gets an
  unmet-peer warning on install. It is expected and not caused by the
  migration. npm turns it into an `ERESOLVE` error when the repo has a
  lockfile, so add `npm_config_legacy_peer_deps=true` to `RUN_ENV` for an npm
  repo.
