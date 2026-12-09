---
title: Lit component generator examples
description: This page contains examples for the @nx/lit:component generator.
---

This generator creates a `LitElement` custom element. Custom element tag names must contain a hyphen; the tag is derived from the file name, a `--prefix`, or an explicit `--tagName`.

## Examples

### Create a new component in a library

```shell
nx g @nx/lit:component my-lib/src/lib/my-button/my-button
```

This creates `my-button.ts` with `@customElement('my-button')`.

### Create a component with an explicit tag name

```shell
nx g @nx/lit:component my-lib/src/lib/button/button --tagName=myorg-button
```

### Export the component from the library barrel

```shell
nx g @nx/lit:component my-lib/src/lib/my-card/my-card --export
```
