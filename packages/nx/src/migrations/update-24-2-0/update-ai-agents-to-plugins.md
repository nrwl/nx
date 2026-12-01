#### Switch AI agents to the Nx agent plugins

`nx configure-ai-agents` now sets up Claude Code and Codex with the Nx agent plugins from the `nx-plugins` marketplace in [nrwl/nx-ai-agents-config](https://github.com/nrwl/nx-ai-agents-config): `nx@nx-plugins`, and `nx-cloud@nx-plugins` when the workspace is connected to Nx Cloud.

This migration updates the workspace files for the agents the command set up earlier:

- **Claude Code** (`.claude/settings.json` enables `nx@nx-claude-plugins` or `nx@nx-plugins`): declares the `nx-plugins` marketplace and enables its plugins. Both plugins are named `nx`, so `nx@nx-claude-plugins` is set to `false`. The `nx-claude-plugins` marketplace entry is removed when it is the one Nx wrote. An `nx-plugins` marketplace you already declare is kept.
- **Codex** (`.codex/config.toml` declares the `nx-mcp` server): enables the plugins and keeps the `nx-mcp` server, which runs the plugin's MCP server in the workspace.
- **Cursor and OpenCode**: copies the skills from the plugins into `.agents/skills` (Cursor) and `.opencode/skills` (OpenCode).

Files that earlier versions copied, such as `.codex/agents` or `.cursor/agents`, are left in place. Nx no longer configures GitHub Copilot and Gemini, and leaves their files as they are.

The workspace config only enables the plugins. Run `nx configure-ai-agents` once to install them for your user in Claude Code and Codex.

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

##### After

```json title=".claude/settings.json"
{
  "extraKnownMarketplaces": {
    "nx-plugins": {
      "source": {
        "source": "github",
        "repo": "nrwl/nx-ai-agents-config",
        "path": "plugins/.claude-plugin/marketplace.json"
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
