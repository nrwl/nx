import type { AgentId } from './cli-args';
export type { AgentId };

/**
 * Workspace-relative directory holding all migrate-run scratch: a run
 * directory per run id. Shared by the run-dir layout in `run-state.ts` and the
 * agent permission rules in `definitions.ts` so the pre-authorized write scope
 * can't drift from the actual layout. It lives here so `definitions.ts`,
 * loaded whenever the agentic flow is resolved, doesn't pull in the run state
 * module for the path alone.
 */
export const MIGRATE_RUNS_RELATIVE_DIR = '.nx/migrate-runs';

/**
 * The one subtree of a run directory an agent writes; everything beside it is
 * state Nx owns, so the pre-authorized write scope stops here. Handoff names
 * derive from step ids, so flattening them into the run dir would leave Nx no
 * name it could safely add.
 */
export const HANDOFFS_DIR_NAME = 'handoffs';

/**
 * Sibling subtree holding the per-step prompt files Nx writes for the agent
 * to read. They stay out of `handoffs/`, which is the agent's to write.
 */
export const PROMPTS_DIR_NAME = 'prompts';

/**
 * Composite identity of the v23 migration that adds `.nx/migrate-runs` to
 * `.gitignore`. Hard-coded because the agentic preflight is a deliberate
 * one-off coupling: this exact migration owns the entry that keeps
 * `.nx/migrate-runs/<run-id>/...` scratch out of per-migration commits. If
 * the migration is ever renamed, this entry must move with it.
 */
const HANDOFF_GITIGNORE_MIGRATION_PACKAGE = 'nx';
const HANDOFF_GITIGNORE_MIGRATION_NAME =
  '23-0-0-add-migrate-runs-to-git-ignore';

export function isHandoffGitignoreMigration(m: {
  package: string;
  name: string;
}): boolean {
  return (
    m.package === HANDOFF_GITIGNORE_MIGRATION_PACKAGE &&
    m.name === HANDOFF_GITIGNORE_MIGRATION_NAME
  );
}

/**
 * A coding agent that was found on the user's machine, ready to be spawned.
 *
 * Produced by `detect-installed.ts`. The `binary` is an absolute path so the
 * master session can spawn it directly without re-resolving against PATH.
 */
export interface DetectedInstalledAgent {
  id: AgentId;
  displayName: string;
  binary: string;
  source: 'path' | 'well-known';
  /** Read from `--version`: OpenCode 2.x does not take the 1.x launch arguments. */
  opencodeMajor?: 1 | 2;
}

/**
 * What a master invocation builder returns. The master session combines this
 * with the detected binary path to actually spawn.
 */
export interface InvocationSpec {
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Written before the agent starts, at paths relative to the run directory. */
  files?: InvocationFile[];
}

export interface InvocationFile {
  /** Forward slashes; every directory it names is created under the run directory. */
  path: string;
  content: string;
}

/**
 * Static description of an agent the migrate command knows how to dispatch to.
 */
export interface AgentDefinition {
  id: AgentId;
  displayName: string;
  /** Binary names to probe via `which` (PATHEXT handled by `which` on Windows). */
  binaryNames: string[];
  /** Absolute paths to probe as a fallback when PATH lookup misses. */
  wellKnownPaths(): string[];
  /**
   * Reads `<binary> --version` output against the earliest release nx
   * launches. Nx runs the binary only after the user opts in to the agentic
   * flow, and reads only output from a run that exited 0.
   */
  readVersionOutput(stdout: string): VersionOutputReading;
}

/** A launchable binary's details are added to its detected agent. */
export type VersionOutputReading =
  | {
      kind: 'launchable';
      details: Pick<DetectedInstalledAgent, 'opencodeMajor'>;
    }
  // Output without a version. Nx launches the agent and warns with the
  // requirement it could not check.
  | { kind: 'unchecked'; requirement: string }
  // This agent at a release nx cannot launch. The reason tells the user what to do.
  | { kind: 'unsupported'; reason: string }
  // Another product that installs a binary under the agent's name.
  | { kind: 'unrecognized' };

/**
 * Output of the agent's handoff file, written at the end of an agentic step.
 * Extra fields are tolerated and surfaced via `extras`.
 */
export interface HandoffFile {
  status: 'success' | 'failed';
  summary: string;
  extras?: Record<string, unknown>;
}

/**
 * Result of the up-front resolution phase, run once per run-phase invocation
 * and applied to every migration it covers.
 *
 * - `inside-agent`: nx detected it is itself running inside another agent;
 *   every agentic step is skipped and prompt migrations are surfaced for the
 *   outer agent to apply.
 * - `disabled`: the user opted out (explicit `--agentic=false`, declined the
 *   up-front prompt, or non-TTY without the flag).
 * - `enabled`: the agentic flow runs and `selectedAgent` is the agent it
 *   dispatches to.
 */
export type ResolvedAgentic =
  | { kind: 'inside-agent' }
  | { kind: 'disabled' }
  | { kind: 'enabled'; selectedAgent: DetectedInstalledAgent };
