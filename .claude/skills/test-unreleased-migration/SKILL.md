---
name: test-unreleased-migration
description: >-
  Test nx migrations that are not released yet against real repos, using the
  local nx checkout. Covers one migration, several, every migration being
  authored, a mix with released ones, or a full `nx migrate` to the local
  version. Runs each with no agent, with nx launching an agent from a terminal,
  or in an agent session asked to migrate, then validates the result and
  reports issues seen along the way. Use while authoring or changing a migration
  or `nx migrate` itself, and before release.
---

# Test unreleased migrations

This skill publishes the nx checkout to a local registry that only the target
repos use. It sets up each target repo as a Polygraph clone, generates a
migration plan against the local version, and runs the plan in the scenarios
asked for. Then it validates the result and reports. A change to the checkout
reaches the clones by copying built files over the installed packages, with no
republish.

Keep notes in a scratch dir: `tmp/migration-tests/<topic>/` in the nx checkout
(git ignores `tmp/`). Registry storage, plan copies, logs and the issue list go
there. Nothing goes inside a target clone: nx's migration commits pick up every
untracked file.

The commands are for bash or zsh: they keep variables in arrays, which `sh`
lacks. On Windows, run them in Git Bash or WSL.

## Inputs

Ask for what is missing, one question at a time:

- **Migrations:** ids as `<package>:<name>`, every migration being authored, or
  a full migration to the local version. To include released migrations, ask
  which version to start from.
- **Repos:** one or more of `nx`, `ocean`, `nx-examples`, `nx-console`,
  `nx-labs` (all `nrwl`). At least one must contain what the migrations change.
  Check by searching the repo for the code or config each migration rewrites.
- **Scenarios:** no agent, terminal (nx launches the agent), agent session (an
  agent asked to migrate or run migrations). Any combination. A prompt or
  hybrid migration needs an agent scenario: without an agent, nx only prints
  its prompt.
- **Agent:** Claude Code unless the user names another agent nx supports.
- **Prompts:** by default the user answers the inner agents' trust and
  permission prompts. The user can let you answer them for this batch.

## Rules

- Work only in Polygraph clones. Never touch the user's own checkouts.
- Keep the registry out of other sessions' config. Bind it to 127.0.0.1, keep
  its storage in the scratch dir, and pass the registry to tools through
  environment variables only. Any process on this machine can still publish to
  it while it runs. Never run `pnpm local-registry`, `npm adduser`, `npm login`
  or `npm config set`, and never edit `~/.npmrc` or `~/.yarnrc.yml`: other
  sessions on this machine read them.
- Never push a clone's branches or open pull requests from them.
- Never commit in the nx checkout for this skill.
- Answer another agent's prompt only when the user opted in for this batch.
  Otherwise tell the user which pane waits and on what.
- Record every problem in the issue list, including ones you worked around.

## 1. Set up the repos

Start a session with every repo, or add repos to one you have:

```bash
polygraph session start --json --title "<title>" --primary none --agent skip \
  --repo nrwl/<repo> [--repo nrwl/<repo>...]
polygraph session add-repo --json -s <session id> -r nrwl/<repo>
```

Each clone lands at `~/.polygraph/sessions/<id>/repos/nrwl/<repo>`, installed,
on a branch named after the session. To reuse a clone from an earlier test,
check out that branch, delete `migrations.json` and `tools/ai-migrations/`, and
install again. Its earlier test branches stay, so prefix this round's branch
names, such as `test-migrate/r2/plan`. For each clone, read:

- The package manager (`packageManager` in package.json, or the lockfile).
- The installed nx version: `node -p "require('./node_modules/nx/package.json').version"`.
- Release-age gates. A gate that does not exempt `nx` and `@nx/*` blocks the
  install of a minutes-old version. pnpm sets it with `minimumReleaseAge` and
  `minimumReleaseAgeExclude` in pnpm-workspace.yaml. pnpm 12 gates by default
  and adds each gated package to `minimumReleaseAgeExclude` as it installs.
  Yarn sets it with
  `npmMinimalAgeGate` and `npmPreapprovedPackages` in .yarnrc.yml. npm 11 also
  reads `min-release-age` from the user's `~/.npmrc`. If a gate does not
  exempt them, ask the user before overriding it.
- Setup beyond the JavaScript install. Final validation builds and tests the
  affected projects, so do the rest of the repo's setup now, such as
  nx-examples' `dotnet restore` (see
  [references/environment.md](references/environment.md)).
- That `.nx/migrate-runs` is git-ignored: `git check-ignore .nx/migrate-runs/x`.
  nx refuses an agent run with commits when it is not, unless the run crosses
  nx 23, which adds the entry itself.

## 2. Publish the checkout

nx plans a migration only when its `version` is above the version the repo has
installed, and at or below the version you migrate to. Get a version above
every entry in the checkout and every clone's nx, with a timestamp:

```bash
node .claude/skills/test-unreleased-migration/scripts/publish-version.mjs . <clone>... [--from=<package>@<version>,...] --ids <package>:<name>...
```

Pass the `--from` you will give generate (see
[Generate the plan](#3-generate-the-plan)). The script prints the version, such
as `24.2.0-beta.5.local.20261209153000`, and exits 1 with a line per migration
that a clone would leave out for its version or a missing package. It applies
`--from` as nx does. It does not check whether the clone declares the package or
meets `requires`. The plan listing in [Generate the plan](#3-generate-the-plan)
catches those. Fix each line before you publish: restamp an unreleased entry
that is not above a clone's version (author-migration section 2), pass an older
`--from` for a released one, or test it on a repo that installs its package. A
new version for every publish matters: bun caches packages by registry host and
version and does not refetch a republished version.

Pick a free port once per session and keep it, since bun writes the registry
URL, port included, into every lockfile entry. Then start the registry in a
pane (see [Panes](#panes)) and leave it running:

```bash
mkdir -p <scratch>/registry
node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})" > <scratch>/registry/port
PORT=$(cat <scratch>/registry/port)
NX_DAEMON=false npx nx run @nx/nx-source:local-registry-e2e --port=$PORT \
  --listenAddress=127.0.0.1 --storage=<scratch>/registry/storage --skip-nx-cache
```

Set `PORT` the same way in the shell that publishes.

`local-registry-e2e` leaves the user's npm config alone; `local-registry`
points it at the registry. Publish from the nx checkout, which takes several
minutes. The release script accepts only a `localhost` registry URL. It
rewrites package.json files in the checkout and restores them when it ends, so
leave the checkout alone while it runs:

```bash
R=http://localhost:$PORT
env npm_config_registry=$R "npm_config_//localhost:$PORT/:_authToken=secretVerdaccioToken" \
  pnpm_config_registry=$R "pnpm_config_//localhost:$PORT/:_authToken=secretVerdaccioToken" \
  pnpm_config_minimum_release_age=0 npm_config_min_release_age=0 NX_DAEMON=false \
  pnpm exec nx nx-release @nx/nx-source --parallel 8 --local --clearLocalRegistry=false <version>
```

A prerelease publishes under the `next` tag. `latest` stays the public release.
Check: `npm view nx@<version> version --registry $R` prints the version. A pnpm
warning that `node_modules` are out of sync with the lockfile comes from the
release-age override and does not affect the publish.

A local publish carries nx's native binary only for the machine that built it,
so run the clones on that machine.

Write what every later command needs to `<scratch>/run-env.sh`, and source it
in each shell with `. <scratch>/run-env.sh`:

```bash
R=http://127.0.0.1:$(cat <scratch>/registry/port)
AGENT_VARS=(<the -u flags from references/environment.md>)
RUN_ENV=(npm_config_registry=$R NPM_CONFIG_REGISTRY=$R pnpm_config_registry=$R
  YARN_NPM_REGISTRY_SERVER=$R YARN_UNSAFE_HTTP_WHITELIST=127.0.0.1
  YARN_GLOBAL_FOLDER=<scratch>/yarn-global BUN_CONFIG_REGISTRY=$R
  NX_MIGRATE_CLI_VERSION=<version> NX_SKIP_PROVENANCE_CHECK=true
  NX_NO_CLOUD=true NX_DAEMON=false)
```

- One list serves every clone, whatever its package manager.
- `YARN_GLOBAL_FOLDER` keeps Yarn's metadata out of the shared cache. Yarn
  files package metadata under `127.0.0.1` without the port, so entries from an
  earlier registry send installs to a dead port.
- `NX_MIGRATE_CLI_VERSION` makes the temporary nx CLI the local version.
  Local packages have no provenance attestation, and without
  `NX_SKIP_PROVENANCE_CHECK=true` migrate refuses them.
- A daemon started before a swap keeps running the code it loaded, hence
  `NX_DAEMON=false`.
- If the user agreed to override a release-age gate, add
  `npm_config_min_release_age=0` for npm or `pnpm_config_minimum_release_age=0`
  for pnpm.
- If a clone uses npm, add `npm_config_legacy_peer_deps=true`. npm otherwise
  rejects an nx minor prerelease when the clone has a lockfile (see
  [references/environment.md](references/environment.md#versions)).

## 3. Generate the plan

In each clone, mark the commit before the upgrade, which validation compares
the result with, and make a plan branch:
`git branch test-migrate/base && git checkout -b test-migrate/plan`. Delete
any `migrations.json` and `tools/ai-migrations/`, then run generate. Generate
writes no plan when it finds no migrations, and these untracked files follow
you across branches, so an old plan would pass for a new one. An `nx migrate`
call first installs a temporary nx CLI, unless it names an existing run with
`--run-id` or `NX_USE_LOCAL` or `NX_MIGRATE_USE_LOCAL` is set. Keep both
variables unset.

```bash
. <scratch>/run-env.sh
env "${AGENT_VARS[@]}" "${RUN_ENV[@]}" \
  ./node_modules/.bin/nx migrate <version> [--from=nx@<older version>] [--include=required] < /dev/null
```

- `AGENT_VARS` removes the variables nx uses to detect an agent. Without it,
  nx run from your shell behaves as if an agent ran it.
- Run `./node_modules/.bin/nx`: `pnpm exec` verifies installed dependencies
  before it runs. If Git Bash on Windows cannot run it, run
  `node node_modules/nx/dist/bin/nx.js` instead.
- A `Failed to install the <version> version of the migration script` line,
  or a warning that the version pinned by `NX_MIGRATE_CLI_VERSION` could not
  be resolved, means nx fell back to the clone's installed nx. Find the cause
  before going on.
- `--from=nx@<older version>` adds the released migrations newer than that
  version, for a mix of released and authored ones. A version for `nx` also
  applies to the members of nx's package group, such as `@nx/js`. Name every
  other package whose migrations you want: `--from="nx@24.1.0,<package>@<version>"`.
  Pass the same value to `publish-version.mjs`.
- `--include=required` leaves third-party package updates out of the plan, so a
  test of selected migrations installs only nx packages. Leave it off when a
  selected migration's `requires` names a package outside nx's release group.
  nx then evaluates `requires` without that package's update and can drop the
  migration.

List the plan and check that every migration under test is in it:

```bash
node -p "require('./migrations.json').migrations.map(m => m.package + ':' + m.name).join('\n')"
```

nx leaves a migration out for one of these reasons:

- nx does not update its package. nx updates the packages the repo declares,
  in package.json `dependencies` or `devDependencies` or in nx.json
  `installation.plugins`, and the packages an update adds with
  `addToPackageJson`. Test it on a repo that declares the package.
- nx has no starting version for its package: the repo does not install it, and
  no `--from` version applies to it, directly or through a package group.
  Install the repo's dependencies, or pass `--from`.
- Its `version` is not above the installed version, or above the target.
  `publish-version.mjs` reports both before the publish.
- Its `requires` is not met in this repo. Report it when the repo should
  qualify.

Install with `env "${RUN_ENV[@]}" <install command>`, then confirm
`node_modules/nx` has the local version. If the checkout changed after
the publish, swap in the new build (see [Iterate](#7-iterate-on-a-change)).
Commit everything generate and the install changed or created, such as the
lockfile and pnpm's `pnpm-workspace.yaml`. Leave `migrations.json` and
`tools/ai-migrations/` untracked: nx keeps them out of its commits only while
they are untracked.

```bash
git add -A -- . ':(exclude)migrations.json' ':(exclude)tools/ai-migrations'
git commit --no-verify -m 'chore: install local nx'
```

If no clone contains what a migration changes, or what a hybrid's prompt
half handles, seed it. Make
`test-migrate/plan-seeded` from the plan commit, add the smallest real
instance of what the migration handles, check that the repo's own tasks still
pass on it, and commit. Run each scenario from that branch as well.

## 4. Choose what runs

Make a run branch from the plan commit for each new run. First commit what the
previous run left on its own branch, then check that nothing else is left:

```bash
git add -A -- . ':(exclude)migrations.json' ':(exclude)tools/ai-migrations'
git diff --cached --quiet || git commit --no-verify -m 'test: changes left by the run'
git status --porcelain -- . ':(exclude)migrations.json' ':(exclude)tools/ai-migrations'
git checkout -b test-migrate/<scenario> test-migrate/plan
```

`git status` must print nothing. Git carries uncommitted changes into the new
branch, and nx commits them as a checkpoint when the next run starts, so that
run would begin with the migrations already applied. Agents that run with
`--no-create-commits`, such as Codex in its sandbox, leave their changes
uncommitted.

- **The whole plan:** run as generated. If an earlier run selected several
  migrations, restore the whole plan first: run `select-migrations.mjs` with no
  ids. The filtered `migrations.json` is untracked, so it follows you to the
  new branch. A single migration needs the whole plan too.
- **One migration:** `--run-migration=<package>:<name>` instead of
  `--run-migrations`. nx runs only that migration. Without an agent it commits
  only with `--create-commits` (or `migrate.createCommits` in nx.json) and
  prints a prompt's instructions for you to apply by hand. Run inside an agent,
  it also commits only with either setting, and hands prompt and review work to
  that agent. When nx launches the agent itself, it commits unless
  `--no-create-commits` is passed or `migrate.createCommits` is `false`, and
  deletes the run's record when it exits, so read the result from the pane.
  No final validation step follows a single migration.
- **Several:** filter the plan in place. The first call saves the whole plan to
  the copy; a call with no ids restores it. Delete the copy after you generate
  the plan again:

  ```bash
  node .claude/skills/test-unreleased-migration/scripts/select-migrations.mjs \
    --plan <scratch>/<repo>-plan.json <clone> <package>:<name>...
  ```

## 5. Run the scenarios

Every run needs `RUN_ENV`, since nx installs before it runs. Source
`<scratch>/run-env.sh` in each shell, panes included.

### No agent

From your shell, with the agent variables removed and stdin closed:

```bash
env "${AGENT_VARS[@]}" "${RUN_ENV[@]}" \
  ./node_modules/.bin/nx migrate --run-migrations --create-commits < /dev/null
```

Expect one commit per migration that changed files. nx lists prompt migrations,
and the prompt half of hybrid ones, as next steps in plan order. This path
keeps no record under `.nx/migrate-runs`.

### Terminal: nx launches the agent

Open a plain shell pane in the clone. Confirm that its environment has none of
the agent variables, then run:

```bash
env "${RUN_ENV[@]}" ./node_modules/.bin/nx migrate --run-migrations --agentic=<agent>
```

`<agent>` is an nx agent id, such as `claude-code` or `codex`. Without
`--agentic`, nx runs a plan with no prompt migration without an agent and
asks nothing. Leave the flag off only to test nx's own question: nx asks
whether to use an agent when the plan has a prompt migration, an agent is
installed and nx.json saves no choice, then which agent when it finds several.

The agent asks to trust the clone folder the first time. nx prints
`Starting <agent name> to drive migrate run <id>` and ends with
`Migrate run <id> is complete` and a tally.

### Agent session

Open a pane in the clone that starts the agent with the run environment and a
plain request as its first prompt:

```bash
env "${RUN_ENV[@]}" claude -- '<request>'
```

For Codex, run `env "${RUN_ENV[@]}" codex '<request>'`. Pass no permission flags: the user's own
settings decide what the agent may run, as when nx starts it from a terminal.
Requests that match the use cases:

- "Run the nx migrations in this workspace." (plan generated)
- "Run only the <package>:<name> migration in this workspace."
- "Migrate this workspace to nx <version>." The agent generates and installs
  itself, so it gets the published packages and loses any swap. Use this
  request to test published content; republish to test a change. Start it on a
  run branch made from the session branch, since the plan commit already has
  the local version installed.

### Prompts the inner agent raises

Without the user's opt-in, report each prompt to the user and wait. With it:

- Folder trust: trust the session's clones. Read the clone's
  `.claude/settings.json` first, since trusting the folder loads it, `env` and
  `hooks` included.
- Permission prompts: approve read-only commands and the commands the runbook
  names.
- Questions: answer from the user's instructions for this batch. Agents may
  ask whether nx should commit, because their user rules forbid unrequested
  commits. The run expects commits.

### Panes

Detect the multiplexer: `REX_BLOCK` means Rex, `HERDR_ENV` means herdr, `TMUX`
means tmux. With none, print the command and ask the user to run it in a new
terminal in the clone.

- **Rex:**
  `rex split -b "$REX_BLOCK" --split=right --focus=false --keep-open --interactive --label "<label>" -c <clone> --json -- "$SHELL" -ic '<command>'`.
  `rex block call -b <block> program_status` reports `blocked` with the prompt
  kind while an agent waits. `rex capture -b <block> --trim` shows the screen,
  and `rex send-key -b <block> <key>` answers.
- **herdr:** `herdr pane split --current --direction right --ratio 0.45 --cwd <clone>`,
  then `herdr pane run <pane id> '<command>'`. The id is at
  `result.pane.pane_id`.
- **tmux:** `tmux split-window -h -c <clone> '<command>; read x'`. tmux closes
  the pane when the command exits; `read x` keeps it open, so the output stays
  readable.

This skill reads and answers prompts only through Rex. Under herdr or tmux,
the user answers them.

## 6. Watch and validate

Follow an agent run through its record:

```bash
node .claude/skills/test-unreleased-migration/scripts/run-status.mjs <clone> [<run id>] [--full]
```

It prints the steps of the newest run on the current branch, each agent's
summary, the commits and any issues. It exits 1 while the run is active or
before one starts on the branch, and 2 on an error. Once the run starts, pass
its id: nx prints it in `Starting <agent name> to drive migrate run <id>`, and
the script prints it first. Continuing a stopped run keeps its id and branch.
Start any other run on a new run branch, so that an earlier finished record
cannot pass for it.

A run without an agent keeps no record, and a single migration run from a
terminal deletes its record when it exits: read those results from the pane.
A step that stays at `awaiting-prompt-outcome` while the pane shows `blocked`
is waiting on a prompt. An agent session stays open after it finishes, so wait
for its pane to report `done`, or for `run-status.mjs` to exit 0, not for the
process to exit.

Validate each run:

- **Coverage:** a migration that made no changes in any repo is untested. Add
  a repo that contains what it changes. A prompt migration has no codemod
  result: judge it by the agent's diff. A hybrid whose codemod left the agent
  nothing to do waives its prompt (`agent step waived` in `run-status.mjs`), so
  its prompt half is untested until you seed what the prompt handles.
- **Outcome per migration:** from `run-status.mjs` or the no-agent output.
  Compare each migration's changes with what its spec and prompt say it should
  do.
- **Tasks:** run the targets of every project the upgrade or the run
  affected, uncommitted changes included. An nx upgrade can affect every
  project.

  ```bash
  export NX_DAEMON=false NX_NO_CLOUD=true
  ./node_modules/.bin/nx affected -t lint typecheck build test --base=test-migrate/base
  ```

  Classify each failure. Commit what the run left (see
  [Choose what runs](#4-choose-what-runs)), then re-run the failure with
  `nx run-many -t <target> -p <project>` at the last commit before the run's
  first migration. That is the plan commit, or, when an agent generated and
  installed itself, the commit made after its install: `run-status.mjs` lists
  nx's as `checkpoint`. If it fails there too, or the run has no such commit,
  re-run it at `test-migrate/base`. After each checkout, install with
  `env "${RUN_ENV[@]}" <install command>` when the lockfile differs, so each
  commit runs with its own packages. Back on the run branch, install again and
  swap your build back in.
  - Passes before the first migration: the run caused it.
  - Fails before the first migration and passes at the base: the upgrade
    caused it. A migration should have handled it, or it belongs to nx or the
    target repo.
  - Passes at the base, with no commit before the first migration: the upgrade
    or the run caused it, and this run cannot tell which.
  - Fails at the base: it predates the test, or is a gap in the clone's setup.

- **Failures:** a codemod that throws stops a run without an agent. nx keeps
  the commits before it and tells you to fix it and re-run. With an agent, nx
  gives the agent recovery choices, such as retry, skip, adopt or give up the
  step, and the agent asks the user. To test a fix, swap the new build in (see
  [Iterate](#7-iterate-on-a-change)), then re-run or have the agent retry.
  `run-status.mjs` shows `attempt <n>` on a retried step.
- **Idempotency:** re-run a codemod on the result, from your shell without the
  agent variables: `--run-migration=<package>:<name> --create-commits`. nx
  prints `No changes were made` and makes no commit.

## 7. Iterate on a change

To try a change to a codemod or to the migrate runner, build the package and
copy the files that differ over the installed ones in each clone:

```bash
npx nx build-base <project>
node .claude/skills/test-unreleased-migration/scripts/swap-packages.mjs --target <clone> packages/<dir>...
node .claude/skills/test-unreleased-migration/scripts/swap-packages.mjs --target <clone> --check packages/<dir>...
```

Run `--check` before every run: it exits 1 when an install restored the
published files. A run starts in the temporary CLI and hands over to the
workspace's nx after its install, so the runner and the codemods come from the
swapped copy.

To change a prompt after generate, copy the edited `.md` over the path the
plan's `prompt` field names under `tools/ai-migrations/`.

Republish with a new version for anything else: generate, `migrations.json`
entries, `packageJsonUpdates`, the install nx runs before migrations,
agent-session requests where the agent installs, and a build that drops a
whole top-level file or folder from the package. The swap removes stale files
only inside the top-level entries the build still has. Set the new version as
`NX_MIGRATE_CLI_VERSION` in `<scratch>/run-env.sh`: with the old one, nx
installs the previous local version as the temporary CLI without a warning. Then generate again on a new
plan branch from the session branch, after installing there. A plan branch has
the old local version installed, so generate there plans nothing.

## 8. Report

For each repo and scenario, report:

- The plan, and the migrations dropped from it with the reason.
- The outcome of each migration, its commits, and its validation result.
- Task failures, each classed as caused by the run, caused by the upgrade, or
  present before the test.
- Idempotency results.
- On an npm clone, peer conflicts the migration's updates add are untested:
  `legacy_peer_deps` skips them.
- Issues observed, grouped by owner: nx, the migration under test, the target
  repo, the environment, this skill. Give the evidence for each.

## 9. Clean up

Ask the user before cleaning up. Then stop the registry, delete
`<scratch>/registry` and `<scratch>/yarn-global`, close the panes you opened, and end the Polygraph session
or leave it for more runs. Test branches stay local to the clones. Package
manager caches keep entries from the registry; see
[references/environment.md](references/environment.md).

See [references/environment.md](references/environment.md) for the variables
each package manager needs, and for known traps.
