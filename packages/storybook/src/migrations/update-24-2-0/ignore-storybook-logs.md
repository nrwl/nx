#### Ignore Storybook log files

Adds `*storybook.log` to the root `.gitignore`. Storybook commands write their logs to the directory they run from, for example `debug-storybook.log` when the Storybook 11 upgrade fails. With the entry in place, Git ignores those files, so they stay out of the commits `nx migrate --create-commits` creates. Storybook's own setup adds the same entry.

The migration leaves `.gitignore` unchanged when it already ignores these files, for example through `*.log`, and it doesn't create a `.gitignore` file.

#### Sample code changes

##### Before

```text title=".gitignore"
node_modules
storybook-static
```

##### After

```text title=".gitignore"
node_modules
storybook-static
*storybook.log
```
