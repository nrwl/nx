/**
 * AI Agent Detection and NDJSON Output Utilities
 *
 * When an AI agent is detected via environment variables, CNW switches to
 * AI-optimized output mode:
 * - NDJSON (Newline-Delimited JSON) output
 * - No spinners
 * - Non-interactive mode
 * - Structured progress and result messages
 */

import { CnwErrorCode } from '../error-utils';
import type { NxCloud } from '../nx/nx-cloud';

let _isAiAgent: boolean | null = null;
export function isAiAgent(): boolean {
  if (_isAiAgent === null) {
    _isAiAgent =
      isClaudeCode() ||
      isOpenCode() ||
      isCodex() ||
      isCopilotCli() ||
      isAntigravity() ||
      isGrok() ||
      isReplitAi() ||
      isCursorAi() ||
      isGeminiCli();
  }
  return _isAiAgent;
}

export function isClaudeCode(): boolean {
  return !!process.env.CLAUDECODE || !!process.env.CLAUDE_CODE;
}

export function isOpenCode(): boolean {
  return !!process.env.OPENCODE;
}

export function isCodex(): boolean {
  return (
    !!process.env.CODEX_THREAD_ID || process.env.SUPERSET_AGENT_ID === 'codex'
  );
}

/**
 * `COPILOT_CLI` is set by the GitHub Copilot CLI in the shells it spawns.
 * Distinct from the VS Code extension's agent mode: different products, and
 * only the CLI drives `create-nx-workspace` from a shell.
 */
export function isCopilotCli(): boolean {
  return !!process.env.COPILOT_CLI;
}

export function isReplitAi(): boolean {
  return !!process.env.REPL_ID;
}

export function isCursorAi(): boolean {
  const pagerMatches = process.env.PAGER === 'head -n 10000 | cat';
  const hasCursorTraceId = !!process.env.CURSOR_TRACE_ID;
  const hasComposerNoInteraction = !!process.env.COMPOSER_NO_INTERACTION;
  return pagerMatches && hasCursorTraceId && hasComposerNoInteraction;
}

export function isGeminiCli(): boolean {
  return !!process.env.GEMINI_CLI;
}

export function isAntigravity(): boolean {
  return !!process.env.ANTIGRAVITY_AGENT;
}

/**
 * Not via `GROK_AGENT`: Grok Build sets it in its shells, but users also set
 * it to pick a custom agent.
 */
export function isGrok(): boolean {
  return !!process.env.GROK_SESSION_ID;
}

export function detectAiAgentName(): string | null {
  if (isClaudeCode()) return 'claude';
  if (isCursorAi()) return 'cursor';
  if (isOpenCode()) return 'opencode';
  if (isCodex()) return 'codex';
  if (isCopilotCli()) return 'copilot-cli';
  if (isGeminiCli()) return 'gemini';
  if (isAntigravity()) return 'antigravity';
  if (isGrok()) return 'grok';
  return null;
}

// Progress stages for NDJSON streaming
export type ProgressStage =
  | 'starting'
  | 'downloading'
  | 'installing'
  | 'configuring'
  | 'initializing'
  | 'complete'
  | 'error';

export interface ProgressMessage {
  stage: ProgressStage;
  message: string;
}

export interface TemplateOption {
  name: string;
  value: string;
  description: string;
}

export interface InputRequiredResult {
  stage: 'needs_input';
  success: false;
  title: string;
  message: string;
  suggestedName?: string;
  templates?: TemplateOption[];
  recommendedTemplate?: string;
  exampleCommand?: string;
  docsGettingStarted?: string;
}

export interface NextStep {
  title: string;
  url?: string;
  note?: string;
}

export interface UserNextSteps {
  /** Description for the AI about what to do with these steps */
  description: string;
  steps: NextStep[];
}

export interface SuccessResult {
  stage: 'complete';
  success: true;
  /** Informational data about what was created */
  result: {
    title: string;
    workspacePath: string;
    workspaceName: string;
    template?: string;
    preset?: string;
  };
  cloudCi?: { beforePush: string; afterPush: string; nextSteps: string };
  /** Display these to the user as next steps */
  userNextSteps?: UserNextSteps;
  /** Reference documentation */
  docs: {
    gettingStarted: string;
    nxCloud: string;
  };
}

export interface ErrorResult {
  stage: 'error';
  success: false;
  title: string;
  error: string;
  errorCode: CnwErrorCode | 'UNKNOWN';
  hints: string[];
  errorLogPath?: string;
  docsGettingStarted: string;
}

export interface PartialSuccessResult extends SuccessResult {
  nxCloudError?: string;
}

export type AiOutputMessage =
  | ProgressMessage
  | InputRequiredResult
  | SuccessResult
  | ErrorResult;

/**
 * Write NDJSON message to stdout.
 * Each message is a single line of JSON.
 * For success results with next steps, also outputs plain text instructions.
 */
export function writeAiOutput(message: AiOutputMessage): void {
  if (isAiAgent()) {
    process.stdout.write(JSON.stringify(message) + '\n');

    // For success results, output plain text instructions that the agent can show the user
    if (
      message.stage === 'complete' &&
      'success' in message &&
      message.success
    ) {
      const successMsg = message as SuccessResult;
      const steps = successMsg.userNextSteps?.steps;
      if (!steps?.length) {
        return;
      }

      let plainText = '\n---USER_NEXT_STEPS---\n';
      plainText +=
        '[DISPLAY] Show the user these next steps to complete setup:\n\n';

      steps.forEach((step, i) => {
        plainText += `${i + 1}. ${step.title}`;
        if (step.url) {
          plainText += `: ${step.url}`;
        }
        if (step.note) {
          plainText += `\n   ${step.note}`;
        }
        plainText += '\n';
      });

      plainText += '---END---\n';

      process.stdout.write(plainText);
    }
  }
}

/**
 * Log progress stage during workspace creation
 */
export function logProgress(stage: ProgressStage, message: string): void {
  writeAiOutput({ stage, message });
}

export const AGENT_CI_PROMPT =
  'Ask the user "Would you like to set up Nx Cloud CI (beta)?" Explain that it requires a repository on github.com. Wait for their answer. Pass --ci=nx-cloud for Yes or --ci=skip for No.';

/** Ask only for the choices the agent has not already supplied. */
export function getRequiredInput(options: {
  workspaceName?: string;
  template?: string;
  preset?: string;
  nxCloud?: NxCloud;
}): InputRequiredResult | undefined {
  const { template, preset, nxCloud } = options;
  if (template || preset) {
    if (nxCloud) return;
    return {
      stage: 'needs_input',
      success: false,
      title: 'CI Selection Required',
      message: `${AGENT_CI_PROMPT} Rerun the same command with their choice.`,
    };
  }

  const name = options.workspaceName || SUGGESTED_WORKSPACE_NAME;
  return {
    stage: 'needs_input',
    success: false,
    title: 'Template Selection Required',
    message: [
      'Ask the user which workspace type they want.',
      nxCloud ? `Keep --ci=${nxCloud}.` : AGENT_CI_PROMPT,
      'Run again with --template and the CI choice. If the directory exists, append a number (e.g., my-nx-repo-2). If this environment cannot reach github.com, run with --preset=empty instead of --template to create a minimal workspace without downloading a template.',
    ].join(' '),
    suggestedName: name,
    templates: [
      {
        name: 'Empty Monorepo',
        value: 'nrwl/empty-template',
        description:
          'Minimal workspace to build on - best for custom setups or learning Nx.',
      },
      {
        name: 'React Fullstack',
        value: 'nrwl/react-template',
        description:
          'Complete React + Express monorepo with examples and best practices.',
      },
      {
        name: 'Angular Fullstack',
        value: 'nrwl/angular-template',
        description: 'Complete Angular + Express monorepo with examples.',
      },
      {
        name: 'TypeScript/npm Packages',
        value: 'nrwl/typescript-template',
        description: 'For building and publishing npm packages.',
      },
    ],
    recommendedTemplate: 'nrwl/empty-template',
    exampleCommand: `npx create-nx-workspace@latest ${name} --template=nrwl/empty-template --ci=${nxCloud ?? '<choice>'}`,
    docsGettingStarted: 'https://nx.dev/getting-started/intro',
  };
}

/**
 * Build success result object
 */
export function buildSuccessResult(options: {
  workspacePath: string;
  workspaceName: string;
  template?: string;
  preset?: string;
  nxCloudCI?: boolean;
  nxCloudConnectUrl?: string;
  nxCloudError?: string;
}): SuccessResult | PartialSuccessResult {
  const {
    workspacePath,
    workspaceName,
    template,
    preset,
    nxCloudConnectUrl,
    nxCloudError,
  } = options;

  // Build result data
  const resultData: SuccessResult['result'] = {
    title: 'Nx Workspace Created Successfully',
    workspacePath,
    workspaceName,
  };

  if (template) {
    resultData.template = template;
  }
  if (preset) {
    resultData.preset = preset;
  }

  // Build user-facing next steps
  const steps: NextStep[] = [];

  // Nx Cloud connection step last (so it stands out)
  if (nxCloudConnectUrl) {
    steps.push({
      title: 'Connect to Nx Cloud (Recommended)',
      url: nxCloudConnectUrl,
      note: 'Complete setup to enable remote caching and CI insights',
    });
  }

  const successResult: SuccessResult = {
    stage: 'complete',
    success: true,
    result: resultData,
    docs: {
      gettingStarted: 'https://nx.dev/getting-started/intro',
      nxCloud: 'https://nx.dev/ci/intro/why-nx-cloud',
    },
  };

  if (options.nxCloudCI) {
    successResult.cloudCi = {
      beforePush:
        "Get the user's approval before creating a GitHub repository or pushing anything. Once approved, push the workspace including .nx/pipelines/ci.yaml.",
      afterPush: 'npx nx-cloud onboard --json --skip-ci-optimization',
      nextSteps: [
        'If actionRequired is "github_app_install", print the installation URL from verificationUri in chat. Do not open a browser or install the app yourself.',
        'Ask the user to grant the Nx Cloud GitHub App access to the repository. Wait for their confirmation before running nextCommand.',
        'For other input requests, follow the onboarding instructions.',
        'When status is "connected", review and commit the nxCloudId change in nx.json, push it to the approved branch and watch the first pipeline at progressUrl.',
      ].join(' '),
    };
  }

  if (steps.length > 0) {
    successResult.userNextSteps = {
      description:
        'CRITICAL: Show the user these exact steps to complete setup.',
      steps,
    };
  }

  if (nxCloudError) {
    (successResult as PartialSuccessResult).nxCloudError = nxCloudError;
  }

  return successResult;
}

/**
 * Build error result object with helpful hints
 */
export function buildErrorResult(
  error: string,
  errorCode: CnwErrorCode | 'UNKNOWN',
  errorLogPath?: string
): ErrorResult {
  const hints = getErrorHints(errorCode);

  return {
    stage: 'error',
    success: false,
    title: 'Workspace Creation Failed',
    error,
    errorCode,
    hints,
    errorLogPath,
    docsGettingStarted: 'https://nx.dev/getting-started/intro',
  };
}

/**
 * Get helpful hints based on error code
 */
function getErrorHints(errorCode: CnwErrorCode | 'UNKNOWN'): string[] {
  switch (errorCode) {
    case 'DIRECTORY_EXISTS':
      return [
        'Choose a different workspace name',
        "Remove the existing directory with 'rm -rf <directory>'",
      ];
    case 'INVALID_FOLDER_NAME':
      return [
        'Workspace names must start with a letter',
        'Examples of valid names: myapp, MyApp, my-app, my_app',
      ];
    case 'INVALID_PRESET':
      return [
        'Check the preset name spelling',
        'Run with --help to see available presets',
        'Use --template for template-based workspaces',
      ];
    case 'NETWORK_ERROR':
      return [
        'Templates download from github.com, which may be blocked or unreachable in this environment',
        'Check your network and sandbox configuration (allow https://github.com) and try again',
        'Or re-run with --preset=empty (instead of --template) to create a minimal workspace without downloading a template, then build on top of it',
      ];
    case 'TEMPLATE_CLONE_FAILED':
      return [
        'Check the template name (e.g. nrwl/empty-template)',
        'If github.com is restricted in this environment, re-run with --preset=empty',
      ];
    case 'PACKAGE_INSTALL_ERROR':
      return [
        'Check your package manager is installed correctly',
        'Try clearing npm/yarn cache',
        'Check for conflicting global packages',
      ];
    default:
      return [
        'Check the error message for details',
        'Visit https://nx.dev/getting-started/intro for documentation',
        'Report issues at https://github.com/nrwl/nx/issues',
      ];
  }
}

/**
 * Suggested workspace name for AI mode.
 * AI should check if directory exists and append a number if needed.
 */
export const SUGGESTED_WORKSPACE_NAME = 'my-nx-repo';
