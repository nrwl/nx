#### Update `next` in project `package.json` files

Raises `next` in project-level `package.json` files to a release that fixes several security advisories. A Next.js 16 range starting below 16.5.2 becomes `~16.5.2`, and a Next.js 15 range starting below 15.5.31 becomes `~15.5.31`. No earlier release on either line has the fixes.

`nx migrate` updates the root `package.json` on its own. This migration covers the `package.json` of each app or library, where the application generator also adds `next` in a workspace that uses package manager workspaces.

The migration checks `dependencies` and `devDependencies`. It leaves these values unchanged:

- A range that already starts at 16.5.2 or later, or at 15.5.31 or later on Next.js 15, including canary releases of a later version.
- A Next.js 14 range.
- A `catalog:` or `workspace:` reference, or any other value that isn't a version range.
- A range that spans more than one major version, such as `>=15.0.0` or `^15.0.0 || ^16.0.0`. If it allows an unpatched release, the migration lists the file so you can set it to `~15.5.31` or `~16.5.2` yourself.

`nx migrate` doesn't run an install after this migration, because the root `package.json` didn't change. The migration lists the files it updated. Run your package manager's install command afterward so the lock file picks up the patched release.

#### Sample code changes

##### Before

```json title="apps/my-app/package.json"
{
  "name": "@acme/my-app",
  "dependencies": {
    "next": "~16.4.1"
  }
}
```

##### After

```json title="apps/my-app/package.json"
{
  "name": "@acme/my-app",
  "dependencies": {
    "next": "~16.5.2"
  }
}
```

#### Reference

- [Next.js 16.5.2 release notes](https://github.com/vercel/next.js/releases/tag/v16.5.2)
- [Next.js 15.5.31 release notes](https://github.com/vercel/next.js/releases/tag/v15.5.31)
