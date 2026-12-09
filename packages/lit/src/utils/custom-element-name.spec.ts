import {
  assertValidCustomElementName,
  isValidCustomElementName,
} from './custom-element-name';

describe('custom element names', () => {
  it('accepts hyphenated lowercase names', () => {
    expect(isValidCustomElementName('my-element')).toBe(true);
    expect(isValidCustomElementName('my-lit-app-root')).toBe(true);
    expect(isValidCustomElementName('x1-2')).toBe(true);
  });

  it('rejects names without a hyphen', () => {
    expect(isValidCustomElementName('myelement')).toBe(false);
  });

  it('rejects uppercase or leading-digit names', () => {
    expect(isValidCustomElementName('My-Element')).toBe(false);
    expect(isValidCustomElementName('1my-element')).toBe(false);
  });

  it('rejects reserved names', () => {
    expect(isValidCustomElementName('font-face')).toBe(false);
    expect(isValidCustomElementName('annotation-xml')).toBe(false);
  });

  it('assert throws a descriptive error', () => {
    expect(() => assertValidCustomElementName('myelement')).toThrow(
      /not a valid custom element name/
    );
  });
});
