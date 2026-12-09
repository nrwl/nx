---
title: Lit library generator examples
description: This page contains examples for the @nx/lit:lib generator.
---

## Examples

##### Simple Library

Create a Lit component library named `my-elements`:

```shell
nx g @nx/lit:lib packages/my-elements
```

##### Publishable Library

Create a publishable library. Publishable libraries need an import path:

```shell
nx g @nx/lit:lib packages/my-elements --publishable --importPath=@myorg/my-elements
```

##### Add tags

Add tags to the library (used for linting).

```shell
nx g @nx/lit:lib packages/my-elements --tags=scope:admin,type:ui
```
