// @ts-check
// Reads of packages that weren't published locally redirect to the public
// registry, so Verdaccio stops re-serving huge third-party metadata to parallel
// e2e installs, which queued on its single thread for minutes.
// NX_E2E_REGISTRY_REDIRECT=false keeps every request in Verdaccio.
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const publicRegistry = 'https://registry.npmjs.org';
const workspaceRoot = join(__dirname, '..', '..', '..');

module.exports = function e2ePublicRedirect() {
  const local = new Set(workspacePackageNames());
  const enabled = process.env.NX_E2E_REGISTRY_REDIRECT !== 'false';
  return {
    register_middlewares(app) {
      app.use((req, res, next) => {
        const name = packageName(req.url);
        if (name && req.method === 'PUT') local.add(name);
        if (
          enabled &&
          name &&
          !local.has(name) &&
          (req.method === 'GET' || req.method === 'HEAD') &&
          followsRedirects(req)
        ) {
          res.redirect(302, publicRegistry + req.url);
          return;
        }
        next();
      });
    },
  };
};

// A test workspace's own Verdaccio uses this one as its uplink (as "npm (…)",
// with x-forwarded-for) and treats a redirect as a missing package.
function followsRedirects(req) {
  return (
    /^(npm|pnpm|yarn|bun)\//i.test(req.headers['user-agent'] ?? '') &&
    !req.headers['x-forwarded-for']
  );
}

/** `@scope/name` or `name` from a registry path; undefined for `/-/…` routes. */
function packageName(url) {
  const path = decodeURIComponent(new URL(url, 'http://x').pathname);
  const [first, second] = path.split('/').filter(Boolean);
  if (!first || first.startsWith('-')) return undefined;
  return first.startsWith('@') ? `${first}/${second}` : first;
}

/** What populate-local-registry-storage publishes: the repo's public packages. */
function workspacePackageNames() {
  const names = [];
  for (const dir of ['packages', 'packages/nx/native-packages']) {
    for (const entry of readdirSync(join(workspaceRoot, dir), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      try {
        const pkg = JSON.parse(
          readFileSync(
            join(workspaceRoot, dir, entry.name, 'package.json'),
            'utf-8'
          )
        );
        if (pkg.name && !pkg.private) names.push(pkg.name);
      } catch {
        // Not a package.
      }
    }
  }
  return names;
}
