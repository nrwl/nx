import { nativeExperimentEnabled } from '../native-bindings/index';

describe('nativeExperimentEnabled', () => {
  const original = process.env.NX_NATIVE_EXPERIMENT;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.NX_NATIVE_EXPERIMENT;
    } else {
      process.env.NX_NATIVE_EXPERIMENT = original;
    }
  });

  it.each([
    ['true', true],
    ['1', false],
    ['TRUE', false],
    ['false', false],
  ])('reads NX_NATIVE_EXPERIMENT=%s as %s', (value, expected) => {
    process.env.NX_NATIVE_EXPERIMENT = value;
    expect(nativeExperimentEnabled()).toBe(expected);
  });

  it('is off when NX_NATIVE_EXPERIMENT is unset', () => {
    delete process.env.NX_NATIVE_EXPERIMENT;
    expect(nativeExperimentEnabled()).toBe(false);
  });
});
