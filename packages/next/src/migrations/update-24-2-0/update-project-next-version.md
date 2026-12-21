#### Update `next` in project `package.json` files

Raises `next` to `~16.5.2` in project-level `package.json` files that set a Next.js 16 range starting below 16.5.2. Next.js 16.5.2 fixes several security advisories, and no earlier 16.x release has the fixes.

`nx migrate` updates the root `package.json` on its own. This migration covers the `package.json` of each app or library, where the application generator also adds `next` in a workspace that uses package manager workspaces.

The migration checks `dependencies` and `devDependencies`. It leaves these values unchanged:

- A range that already starts at 16.5.2 or later, including canary releases of a later version.
- A Next.js 14 or 15 range.
- A `catalog:` or `workspace:` reference, or any other value that isn't a version range.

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
