import { isAiAgent } from '../../../native-bindings';

/**
 * Returns true when `nx migrate` is itself being run from inside another AI
 * agent's terminal session. Used to short-circuit the agentic flow so we never
 * spawn an inner agent inside an outer agent.
 *
 * Native `isAiAgent()` covers every agent that `native/utils/ai.rs` detects
 * from environment variables.
 */
export function isInsideAgent(): boolean {
  return isAiAgent();
}
