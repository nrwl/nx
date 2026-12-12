// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
// Type-only: a value re-export would pull release-graph and the project graph
// into this barrel's eager closure, which every plugin worker loads. Not a
// cycle — nothing under packages/nx/src imports the barrel.
export type { FinalConfigForProject } from '../command-line/release/utils/release-graph';

export type { NxReleaseVersionConfiguration } from '../config/nx-json';
