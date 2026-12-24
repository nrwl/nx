import {
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
} from './typescript-enums';

// The repo's `typescript` is TS 6, and 7.1 is aliased.
const typescript6 = require('typescript');
const typescript71 = require('@typescript/native/sync');

describe('TypeScript compiler-option enums', () => {
  it.each([
    ['ModuleKind', ModuleKind],
    ['ModuleResolutionKind', ModuleResolutionKind],
    ['ScriptTarget', ScriptTarget],
  ])('should match %s in TypeScript 6 and 7.1', (enumName, constants) => {
    for (const [member, value] of Object.entries(constants)) {
      expect([member, typescript6[enumName][member]]).toEqual([member, value]);
      expect([member, typescript71[enumName][member]]).toEqual([member, value]);
    }
  });
});
