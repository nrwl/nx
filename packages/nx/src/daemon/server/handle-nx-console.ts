import {
  getNxConsoleStatus,
  handleNxConsolePreferenceAndInstall,
} from './nx-console-operations';
import type { HandlerResult } from './handler-result';
import type { NxConsoleStatusResponse } from '../generated/daemon-messages';
import type { GetNxConsoleStatusResponse } from '../generated/message-types/get-nx-console-status';
import type { SetNxConsolePreferenceAndInstallResponse } from '../generated/message-types/set-nx-console-preference-and-install';

// Module-level state for caching
let cachedShouldPrompt: boolean | null = null;
let isComputing = false;

export async function handleGetNxConsoleStatus(): Promise<
  HandlerResult<GetNxConsoleStatusResponse>
> {
  // Return cached result if available
  if (cachedShouldPrompt !== null) {
    const response: NxConsoleStatusResponse = {
      shouldPrompt: cachedShouldPrompt,
    };
    return {
      response,
      description: 'handleGetNxConsoleStatus',
    };
  }

  // Kick off background computation if not already running
  if (!isComputing) {
    isComputing = true;
    getNxConsoleStatus()
      .then((result) => {
        cachedShouldPrompt = result;
        isComputing = false;
      })
      .catch(() => {
        cachedShouldPrompt = null;
        isComputing = false;
      });
  }

  // Return false for shouldPrompt if cache not ready (main process will noop)
  const response: NxConsoleStatusResponse = {
    shouldPrompt: false,
  };

  return {
    response,
    description: 'handleGetNxConsoleStatus',
  };
}

export async function handleSetNxConsolePreferenceAndInstall(
  preference: boolean
): Promise<HandlerResult<SetNxConsolePreferenceAndInstallResponse>> {
  // Immediately update cache - we know the answer now!
  // User answered the prompt, so we won't prompt again
  cachedShouldPrompt = false;

  const result = await handleNxConsolePreferenceAndInstall({ preference });

  const response: SetNxConsolePreferenceAndInstallResponse = {
    installed: result.installed,
  };

  return {
    response,
    description: 'handleSetNxConsolePreferenceAndInstall',
  };
}
