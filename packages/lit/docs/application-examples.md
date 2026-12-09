---
title: Lit application generator examples
description: This page contains examples for the @nx/lit:app generator.
---

## Examples

##### Simple Application

Create an application named `my-lit-app`:

```shell
nx g @nx/lit:app apps/my-lit-app
```

##### Custom element prefix

Use `myorg` as the custom element prefix, so the root element is `<myorg-root>`:

```shell
nx g @nx/lit:app apps/my-lit-app --prefix=myorg
```

##### Add tags

Add tags to the application (used for linting).

```shell
nx g @nx/lit:app apps/my-lit-app --tags=scope:admin,type:ui
```
