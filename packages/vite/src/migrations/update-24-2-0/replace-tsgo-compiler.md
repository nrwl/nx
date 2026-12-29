#### Replace the deprecated `tsgo` compiler with `tsc`

The `tsgo` value of the `compiler` option of `@nx/vite/plugin` is deprecated, and Nx 25 removes
it.
`@nx/vite/plugin` treats `tsgo` and `tsc` the same way.
Both skip the `vue-tsc` typecheck target and leave `typecheck` to `@nx/js/typescript`.
This migration replaces `compiler: 'tsgo'` with `compiler: 'tsc'` in the `@nx/vite/plugin`
registrations in `nx.json`, so your targets don't change.

This migration doesn't change the `compiler: 'tsgo'` option of `@nx/js/typescript`. To switch it,
follow [Switch from the `tsgo` compiler](https://nx.dev/docs/kb/typescript-7#switch-from-the-tsgo-compiler).

#### Sample code changes

##### Before

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/vite/plugin",
      "options": { "compiler": "tsgo" }
    }
  ]
}
```

##### After

```json title="nx.json"
{
  "plugins": [
    {
      "plugin": "@nx/vite/plugin",
      "options": { "compiler": "tsc" }
    }
  ]
}
```
