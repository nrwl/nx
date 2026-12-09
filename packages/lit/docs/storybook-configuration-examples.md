---
title: Storybook configuration generator examples
description: This page contains examples for the @nx/lit:storybook-configuration generator.
---

This generator will set up Storybook for your **Lit** project, using `@storybook/web-components-vite` (which also installs `lit`).

```bash
nx g @nx/lit:storybook-configuration project-name
```

You must provide the `name` of the project you want to generate the configuration for.

By default, this generator will also set up [Storybook interaction tests](https://storybook.js.org/docs/web-components/writing-tests/interaction-testing). If you don't want to set up Storybook interaction tests, you can pass the `--interactionTests=false` option, but it's not recommended.
