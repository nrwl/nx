#### Switch AI agents to the Nx agent plugins

`nx configure-ai-agents` now sets up Claude Code, Codex, and OpenCode with the Nx agent plugins from the `nx-plugins` marketplace in [nrwl/nx-ai-agents-config](https://github.com/nrwl/nx-ai-agents-config): `nx@nx-plugins`, and `nx-cloud@nx-plugins` when the workspace is connected to Nx Cloud.

This migration updates the workspace files for the agents the command set up earlier:

- **Claude Code** (`.claude/settings.json` enables `nx@nx-claude-plugins` or `nx@nx-plugins`): declares the `nx-plugins` marketplace by URL and enables its plugins. Both plugins are named `nx`, so `nx@nx-claude-plugins` is set to `false`. The `nx-claude-plugins` marketplace entry is removed when it is the one Nx wrote. An `nx-plugins` marketplace you already declare is kept.
- **Codex** (`.codex/config.toml` declares the `nx-mcp` server): enables the plugins and keeps the `nx-mcp` server, which runs the plugin's MCP server in the workspace.
- **OpenCode** (an `opencode.json`, `opencode.jsonc`, or `.opencode/opencode.json(c)` that declares the `nx-mcp` server): adds the plugins to `plugins`, which OpenCode 2 downloads itself. The plugin provides the `nx-mcp` server, so the server entry is removed when it is exactly what Nx wrote. The file is edited in place, so comments in JSONC are kept.

A workspace that turned `nx-cloud@nx-plugins` off (`false` in `enabledPlugins`, or `enabled = false` in `.codex/config.toml`) keeps it off.

Earlier versions also copied the Nx skills into `.agents/skills` and `.opencode/skills`. Codex and OpenCode use those copies in place of the up-to-date skills from the plugins, so the migration deletes the folders named after Nx skills, such as `nx-workspace`, when the workspace uses Codex (`.agents/skills`) or OpenCode (`.opencode/skills`). Other skills in those folders stay. Cursor and Gemini also read `.agents/skills`, so with Codex set up they lose the Nx skills there too.

Like `nx configure-ai-agents`, the migration also adds Nx's socket and tmp directories (and, with analytics on, the analytics domain) to Claude Code's sandbox settings, adds `.nx/polygraph`, `.claude/worktrees` and `.claude/settings.local.json` to `.gitignore`, and removes the Nx blocks earlier versions wrote into rules files such as `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`.

Nx no longer configures Cursor, GitHub Copilot, and Gemini. Apart from the Nx skills in `.agents/skills`, their files stay as they are, and so do other files earlier versions copied, such as `.codex/agents` or `.cursor/agents`.

The workspace config only enables the plugins. Run `nx configure-ai-agents` once to install them for your user in Claude Code and Codex. OpenCode 1 can't load the plugins; update to OpenCode 2.

#### Sample code changes

##### Before

```json title=".claude/settings.json"
{
  "extraKnownMarketplaces": {
    "nx-claude-plugins": {
      "source": { "source": "github", "repo": "nrwl/nx-ai-agents-config" }
    }
  },
  "enabledPlugins": {
    "nx@nx-claude-plugins": true
  }
}
```

```toml title=".codex/config.toml"
[mcp_servers.nx-mcp]
command = "npx"
args = [ "nx", "mcp" ]
```

```json title="opencode.json"
{
  "mcp": {
    "nx-mcp": {
      "type": "local",
      "command": ["npx", "nx", "mcp"],
      "enabled": true
    }
  }
}
```

##### After

```json title=".claude/settings.json"
{
  "extraKnownMarketplaces": {
    "nx-plugins": {
      "source": {
        "source": "url",
        "url": "https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json"
      }
    }
  },
  "enabledPlugins": {
    "nx@nx-claude-plugins": false,
    "nx@nx-plugins": true
  }
}
```

```toml title=".codex/config.toml"
[mcp_servers.nx-mcp]
command = "npx"
args = [ "nx", "mcp" ]

[plugins."nx@nx-plugins"]
enabled = true
```

```json title="opencode.json"
{
  "plugins": ["github:nrwl/nx-ai-agents-config#main::path:plugins/nx"]
}
```
