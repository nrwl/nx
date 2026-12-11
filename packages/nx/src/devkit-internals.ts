/**
 * Note to developers: STOP! These are nx internals, not part of the public
 * @nx/devkit API.
 *
 * This barrel is NOT under @nx/devkit's version-tolerance contract. That contract
 * (nx at the current major +/- 1, per devkit's peerDependencies) covers the public
 * @nx/devkit API only. Two classes of consumer read this file, and the rules
 * differ:
 *
 *   1. packages/devkit/src/ — devkit's own implementation. It ships to external
 *      plugins, so it *does* run under the +/- 1 tolerance (@nx/devkit@23 may be
 *      installed against nx@22) and must still guard: check at runtime, or only
 *      use symbols that have existed since the oldest supported nx major.
 *   2. First-party plugins in this repo, via @nx/devkit/internal. They release in
 *      lockstep with nx, so they require an exactly matching nx version and need
 *      no guarding.
 *
 * See packages/devkit/CLAUDE.md.
 */

export * from './devkit-internals/executors';
export * from './devkit-internals/generators';
export * from './devkit-internals/graph-plugins';
export * from './devkit-internals/js';
export * from './devkit-internals/project-graph';
export * from './devkit-internals/release';
export * from './devkit-internals/utils';
export * from './devkit-internals/workspace';
