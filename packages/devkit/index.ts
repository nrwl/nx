/**
 * The Nx Devkit is the underlying technology used to customize Nx to support
 * different technologies and custom use-cases. It contains many utility
 * functions for reading and writing files, updating configuration,
 * working with Abstract Syntax Trees(ASTs), and more.
 *
 * As with most things in Nx, the core of Nx Devkit is very simple.
 * It only uses language primitives and immutable objects
 * (the tree being the only exception).
 *
 * @deprecated Import from the `@nx/devkit/<topic>` entry for the symbol
 * instead, once your plugin requires nx 24.2 or later. Older nx versions don't
 * ship the topic files those entries load. This barrel loads every topic. It
 * will be removed in Nx 26.
 * @module @nx/devkit
 */

export * from 'nx/src/devkit-exports';
export * from './public-api';
