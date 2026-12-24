import { isErrorLike } from './is-error-like';

describe('isErrorLike', () => {
  it('should accept Errors and objects with a string message', () => {
    class SchemaError {
      constructor(public readonly message: string) {}
    }
    expect(isErrorLike(new Error('e'))).toBe(true);
    expect(isErrorLike(new SchemaError('e'))).toBe(true);
    expect(isErrorLike({ message: 'e', stack: 'at x' })).toBe(true);
  });

  it('should reject values without a usable message or stack', () => {
    expect(isErrorLike(null)).toBe(false);
    expect(isErrorLike(undefined)).toBe(false);
    expect(isErrorLike('e')).toBe(false);
    expect(isErrorLike({})).toBe(false);
    expect(isErrorLike({ message: 1 })).toBe(false);
    expect(isErrorLike({ message: 'e', stack: 1 })).toBe(false);
  });
});
