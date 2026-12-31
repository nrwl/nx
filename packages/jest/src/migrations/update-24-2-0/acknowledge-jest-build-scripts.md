#### Skip the @parcel/watcher build script on pnpm 11

Jest 30.5 packages depend on `@parcel/watcher` through `jest-haste-map`, and `@parcel/watcher` has a build script.
`@nx/jest` pulls in Jest 30 packages through its own dependencies, so a workspace can get `@parcel/watcher` whichever Jest version it declares.
pnpm 11 fails an install when a dependency's build script is neither allowed nor denied.
The migration records `@parcel/watcher: false` under `allowBuilds` in `pnpm-workspace.yaml`, the same decision `@nx/jest` writes for new workspaces.
The `@parcel/watcher` binaries come prebuilt in per-platform packages, so it works without the build script.

The migration changes nothing unless the workspace uses pnpm 11 or later.
A decision already recorded for `@parcel/watcher` is kept.
If `allowBuilds` approves `@parcel/watcher` only for specific versions, a dependency path or a Git repository, the migration records nothing, because pnpm applies a package-wide `false` before any of those approvals.

`nx migrate` asks you to install the updated packages before it runs this migration.
On pnpm 11 that install can stop with `ERR_PNPM_IGNORED_BUILDS` for `@parcel/watcher`.
To avoid it, add the `allowBuilds` entry from the sample below to `pnpm-workspace.yaml` before you install.
If `allowBuilds` already approves `@parcel/watcher` for specific versions, a dependency path or a Git repository, keep those approvals and skip the package-wide entry.
Add a decision for the unresolved copy with a key that leaves those approvals in place.
Use `"@parcel/watcher@2.6.0": false` only if no approval covers a registry copy of 2.6.0, patched copies included.

#### Sample code changes

##### Before

```yaml title="pnpm-workspace.yaml"
packages:
  - 'packages/*'
```

##### After

```yaml title="pnpm-workspace.yaml" {3-4}
packages:
  - 'packages/*'
allowBuilds:
  "@parcel/watcher": false
```
