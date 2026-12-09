import { join } from 'path';

export const nxVersion = require(join('@nx/lit', 'package.json')).version;

// lit core. Lit 3 is the current major; the plugin targets its
// `lit/decorators.js` API and standard `LitElement` base class.
export const litVersion = '^3.3.0';
