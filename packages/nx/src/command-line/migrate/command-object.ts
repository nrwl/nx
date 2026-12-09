import { Argv, CommandModule } from 'yargs';
import { handleImport } from '../../utils/handle-import';
import { linkToNxDevAndExamples } from '../yargs-utils/documentation';
import { withVerbose } from '../yargs-utils/shared-options';
import { AGENT_IDS, coerceAgenticArg } from './agentic/cli-args';
import type { AgenticArg } from './agentic/select';
import { STEP_ACTIONS, type StepAction } from './step-actions';

export const yargsMigrateCommand: CommandModule = {
  command: 'migrate [packageAndVersion]',
  describe: `Creates a migrations file or runs migrations from the migrations file.
  - Migrate packages and create migrations.json (e.g., nx migrate @nx/workspace@latest)
  - Run migrations (e.g., nx migrate --run-migrations=migrations.json). Use flag --if-exists to run migrations only if the migrations file exists.
  - Run a single migration from migrations.json by id (e.g., nx migrate --run-migration=@nx/js:my-migration).`,
  builder: (yargs) =>
    linkToNxDevAndExamples(withMigrationOptions(yargs), 'migrate'),
  handler: async () =>
    process.exit(
      await (await handleImport('./migrate.js', __dirname)).runMigration()
    ),
};

export const yargsInternalMigrateCommand: CommandModule = {
  command: '_migrate [packageAndVersion]',
  describe: false,
  builder: (yargs) => withMigrationOptions(yargs),
  handler: async (args) =>
    process.exit(
      await (
        await handleImport('./migrate.js', __dirname)
      ).migrate(process.cwd(), args, process.argv.slice(3))
    ),
};

export const DEFAULT_MIGRATION_COMMIT_PREFIX = 'chore: [nx migration] ';

/** Allowed values for `--include` / `migrate.include`. */
export const MIGRATE_INCLUDE_VALUES = ['required', 'optional', 'all'] as const;
export type MigrateInclude = (typeof MIGRATE_INCLUDE_VALUES)[number];

/** Allowed values for `--multi-major-mode` / `migrate.multiMajorMode`. */
export const MULTI_MAJOR_MODES = ['direct', 'gradual'] as const;
export type MultiMajorMode = (typeof MULTI_MAJOR_MODES)[number];

/**
 * The `nx migrate` args bag. Types the keys the nx.json overlay and the
 * commit-prefix invariant read/write; the index signature keeps the rest of
 * the yargs args flowing through untouched.
 */
export interface MigrateArgs {
  packageAndVersion?: string;
  runMigrations?: string;
  runMigration?: string;
  runId?: string;
  stepAction?: StepAction;
  startFresh?: boolean;
  include?: MigrateInclude;
  /**
   * nx.json `migrate.include` default. Consumed by `resolveInclude` only when the
   * resolved target supports optional updates; kept separate from `include` so it is never
   * mistaken for an explicit `--include` (which hard-fails when the target does
   * not support optional updates).
   */
  includeFromConfig?: MigrateInclude;
  multiMajorMode?: MultiMajorMode;
  createCommits?: boolean;
  commitPrefix?: string;
  agentic?: AgenticArg;
  validate?: boolean;
  finalValidation?: boolean;
  ifExists?: boolean;
  interactive?: boolean;
  // The rest of the yargs args bag flows through untyped.
  [key: string]: any;
}

/**
 * Whether a custom commit prefix would be silently ignored: commits aren't
 * enabled and the agentic flow can't enable them either. Shared by the yargs
 * `.check()` (CLI args) and the nx.json overlay (merged args) so the rule lives
 * in one place. `agentic` may flip commits on by default, so a configured
 * agentic value (other than `false`, and not paired with `--no-create-commits`)
 * keeps the prefix in play.
 */
export function customCommitPrefixHasNoEffect(args: {
  createCommits: boolean | undefined;
  commitPrefix: string | undefined;
  agentic: unknown;
}): boolean {
  const agenticMayEnableCommits =
    args.agentic !== undefined &&
    args.agentic !== false &&
    args.createCommits !== false;
  return (
    args.createCommits !== true &&
    !agenticMayEnableCommits &&
    args.commitPrefix !== undefined &&
    args.commitPrefix !== DEFAULT_MIGRATION_COMMIT_PREFIX
  );
}

function withMigrationOptions(yargs: Argv) {
  return withVerbose(yargs)
    .positional('packageAndVersion', {
      describe: `The target package and version (e.g, @nx/workspace@16.0.0).`,
      type: 'string',
    })
    .option('runMigrations', {
      describe: `Execute migrations from a file (when the file isn't provided, execute migrations from migrations.json).`,
      type: 'string',
    })
    .option('runMigration', {
      describe:
        "Run a single migration from migrations.json by id. The id is '<package>:<name>'; a bare '<name>' is accepted when it matches exactly one migration. A name that contains ':' must use the full '<package>:<name>' form. With an AI agent, nx runs the migration's generator itself, when it has one, and starts the agent only when the migration leaves a prompt to apply or changes to review. Refuses to start while another nx migrate process is working on a run.",
      type: 'string',
    })
    .option('runId', {
      describe:
        "The id of a migrate run, as nx prints it. With --run-migrations: continue that run, or replace it with --start-fresh. The AI agent driving a run also passes it with --run-migration to record a migration into the run, and alone to record a step's outcome and get the next step.",
      type: 'string',
    })
    .option('stepAction', {
      describe:
        'How an orchestrated reconcile resolves its single failed or died step.',
      choices: STEP_ACTIONS,
      type: 'string',
      hidden: true,
    })
    .option('startFresh', {
      describe:
        'With --run-migrations and --run-id=<id>: delete the record of the active migrate run the id names, then run the whole plan again, as a new run when orchestrated. Migrations the deleted run applied stay applied.',
      type: 'boolean',
    })
    .option('ifExists', {
      describe: `Run migrations only if the migrations file exists, if not continues successfully.`,
      type: 'boolean',
      default: false,
    })
    .option('from', {
      describe:
        'Use the provided versions for packages instead of the ones installed in node_modules (e.g., --from="@nx/react@16.0.0,@nx/js@16.0.0").',
      type: 'string',
    })
    .option('to', {
      describe:
        'Use the provided versions for packages instead of the ones calculated by the migrator (e.g., --to="@nx/react@16.0.0,@nx/js@16.0.0").',
      type: 'string',
    })
    .option('createCommits', {
      describe: 'Automatically create a git commit after each migration runs.',
      type: 'boolean',
      alias: ['C'],
    })
    .option('commitPrefix', {
      describe:
        'Commit prefix to apply to the commit for each migration, when --create-commits is enabled.',
      type: 'string',
      default: DEFAULT_MIGRATION_COMMIT_PREFIX,
    })
    .option('interactive', {
      describe:
        "Enable confirmation prompts for collecting optional package updates and migrations. Deprecated and slated for removal in Nx v24. Use '--include' instead. The flag stays valid for other interactive prompts.",
      type: 'boolean',
    })
    .option('excludeAppliedMigrations', {
      describe:
        'Exclude migrations that should have been applied on previous updates. To be used with --from.',
      type: 'boolean',
      default: false,
    })
    .option('skipInstall', {
      describe:
        'Skip installing packages before running migrations. Useful when the installation needs to be performed manually (e.g., to resolve peer dependency conflicts).',
      type: 'boolean',
      default: false,
    })
    .option('include', {
      describe:
        "Restrict which packages to migrate. Only applies when the target package supports optional updates. 'required' processes only the target package and the related packages it ships with; 'optional' processes only the optional dependency updates those packages recommend, catching up on any that may have been skipped previously; 'all' processes everything. When the target supports optional updates in an interactive terminal, prompts for the value if not provided; otherwise defaults to 'all'.",
      type: 'string',
      choices: MIGRATE_INCLUDE_VALUES,
    })
    .option('multiMajorMode', {
      describe:
        "Skip the multi-major migration prompt/warning and pick how to handle the jump. 'direct' migrates straight to the requested target. 'gradual' migrates to the smallest recommended step (re-run `nx migrate` to continue toward the original target). Equivalent env var: NX_MULTI_MAJOR_MODE=direct|gradual.",
      type: 'string',
      choices: MULTI_MAJOR_MODES,
    })
    .option('agentic', {
      describe:
        'Use an AI agent to apply prompt-based migrations and review the results. With --run-migrations, one agent session drives the whole run. With --run-migration, the session covers that one migration. Pass `--agentic=<agent>` to prefer a specific agent (claude-code, codex, opencode, copilot, antigravity, or grok). If the preferred agent is unavailable, nx warns before falling back to another usable agent. If no usable agent is available, nx exits with an error. Pass `--agentic=false` or `--no-agentic` to disable it. Inside an AI agent, disabling it stops nx from asking that agent to review the changes of generator-only migrations. Migration prompts still go to that agent.',
      coerce: coerceAgenticArg,
    })
    .option('validate', {
      describe:
        'Have the AI agent driving the run review the changes of generator-only migrations (those with no `prompt:` field). On by default; pass `--no-validate` to opt out. A continued run keeps the setting it started with. Has no effect when no agent drives the run. With --run-migration inside an AI agent, it controls whether nx prints review instructions for that agent. `--agentic=false` turns them off too.',
      type: 'boolean',
    })
    .option('finalValidation', {
      describe:
        'With --run-migrations, when an AI agent drives the run: once every migration has run, the agent checks that the projects the run touched still lint, build, and pass their unit tests. On by default; pass --no-final-validation to opt out. A continued run keeps the setting it started with.',
      type: 'boolean',
    })
    .check(
      ({
        createCommits,
        commitPrefix,
        from,
        excludeAppliedMigrations,
        include,
        agentic,
      }) => {
        // Only an explicit `--no-create-commits` is decidable here, before the
        // nx.json overlay runs: an explicit `false` can't be rescued by nx.json
        // (the CLI flag wins, and the agentic flow can't enable commits when
        // they're explicitly off). When `createCommits` is undefined, nx.json
        // may still enable commits, so defer to the post-overlay
        // `assertCommitPrefixHasCommits` check.
        if (
          createCommits === false &&
          customCommitPrefixHasNoEffect({
            createCommits,
            commitPrefix,
            agentic,
          })
        ) {
          throw new Error(
            'Error: Providing a custom commit prefix requires --create-commits to be enabled'
          );
        }
        if (excludeAppliedMigrations && !from && include !== 'optional') {
          throw new Error(
            'Error: Excluding migrations that should have been previously applied requires --from to be set'
          );
        }
        if (
          typeof agentic === 'string' &&
          !(AGENT_IDS as readonly string[]).includes(agentic)
        ) {
          throw new Error(
            `Error: Invalid --agentic value "${agentic}". Allowed: ${AGENT_IDS.join(
              ', '
            )}, true, false.`
          );
        }
        return true;
      }
    );
}
