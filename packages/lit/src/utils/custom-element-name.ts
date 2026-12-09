/**
 * Tag names the Custom Elements spec reserves and forbids for `define()`.
 * @see https://html.spec.whatwg.org/multipage/custom-elements.html#valid-custom-element-name
 */
const RESERVED_CUSTOM_ELEMENT_NAMES = new Set([
  'annotation-xml',
  'color-profile',
  'font-face',
  'font-face-src',
  'font-face-uri',
  'font-face-format',
  'font-face-name',
  'missing-glyph',
]);

/**
 * Whether `name` is a valid custom element tag name per the Custom
 * Elements spec: it must contain a hyphen, start with a lowercase ASCII
 * letter, contain only lowercase ASCII letters, digits, `.`, `_` and `-`,
 * and not be one of the reserved names.
 */
export function isValidCustomElementName(name: string): boolean {
  return (
    /^[a-z][a-z0-9._-]*$/.test(name) &&
    name.includes('-') &&
    !RESERVED_CUSTOM_ELEMENT_NAMES.has(name)
  );
}

export function assertValidCustomElementName(
  name: string,
  optionName = 'tagName'
): void {
  if (!isValidCustomElementName(name)) {
    throw new Error(
      `"${name}" (from --${optionName}) is not a valid custom element name. ` +
        `Custom element tag names must contain a hyphen, start with a lowercase ` +
        `letter, and only contain lowercase letters, digits, ".", "_" or "-". ` +
        `For example: "my-element".`
    );
  }
}
