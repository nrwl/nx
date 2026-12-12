// Node timers take at most a signed 32-bit count of milliseconds
export const MAX_DURATION = 2_147_483_647;

export const PROBE_KEYS = [
  'url',
  'port',
  'command',
  'logMatches',
  'signal',
] as const;

/**
 * Why a `readyWhen` is invalid whatever its placeholders resolve to. The
 * project graph reports every reason; a task fails on the first. Resolved
 * values are checked when the task runs.
 */
export function getReadyWhenShapeErrors(readyWhen: unknown): string[] {
  if (typeof readyWhen !== 'object' || readyWhen === null) {
    return ['expected an object'];
  }
  const config = readyWhen as Record<string, unknown>;
  const errors: string[] = [];
  const present = PROBE_KEYS.filter((key) => config[key] != null);
  if (present.length !== 1) {
    errors.push(
      `expected exactly one of ${PROBE_KEYS.map((k) => `"${k}"`).join(', ')}`
    );
  }
  if (config.timeout != null && !isDuration(config.timeout)) {
    errors.push(`"timeout" must be an integer from 1 to ${MAX_DURATION}`);
  }
  if (config.interval != null && !isDuration(config.interval)) {
    errors.push(`"interval" must be an integer from 1 to ${MAX_DURATION}`);
  }
  if (present.length !== 1) {
    return errors;
  }

  switch (present[0]) {
    case 'url':
      if (!isNonEmptyString(config.url)) {
        errors.push('"url" must be an http or https URL');
      }
      break;
    case 'port': {
      const { port, host } = config;
      if (
        typeof port !== 'string' &&
        port !== 0 &&
        (!isPositiveInteger(port) || port > 65535)
      ) {
        errors.push('"port" must be an integer from 0 to 65535, or "auto"');
      }
      if (host != null && !isNonEmptyString(host)) {
        errors.push('"host" must be a non-empty string');
      }
      break;
    }
    case 'command':
      if (!isNonEmptyString(config.command)) {
        errors.push('"command" must be a non-empty string');
      }
      break;
    case 'logMatches': {
      const matches = Array.isArray(config.logMatches)
        ? config.logMatches
        : [config.logMatches];
      if (matches.length === 0 || !matches.every(isNonEmptyString)) {
        errors.push(
          '"logMatches" must be a non-empty string or an array of them'
        );
      }
      break;
    }
    case 'signal':
      if (config.signal !== true) {
        errors.push('"signal" must be true');
      }
      if (config.interval != null) {
        errors.push('"interval" is not used by "signal"');
      }
      break;
  }
  return errors;
}

export function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

export function isDuration(value: unknown): value is number {
  return isPositiveInteger(value) && value <= MAX_DURATION;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}
