import {
  cleanupProject,
  createFile,
  fileExists,
  newProject,
  readFile,
  removeFile,
  runCLI,
  tmpProjPath,
  updateFile,
} from '@nx/e2e-utils';

// Both leave the agent configured but different from what the generator writes.
function makeClaudeOutdated() {
  updateFile('.claude/settings.json', (content: string) => {
    const settings = JSON.parse(content);
    delete settings.extraKnownMarketplaces;
    return JSON.stringify(settings, null, 2);
  });
}

// The nx-mcp server earlier versions wrote, which the Nx plugin replaces.
function makeOpencodeOutdated() {
  updateFile(
    'opencode.json',
    JSON.stringify(
      {
        mcp: {
          'nx-mcp': {
            type: 'local',
            command: ['npx', 'nx', 'mcp'],
            enabled: true,
          },
        },
      },
      null,
      2
    )
  );
}

describe('configure-ai-agents', () => {
  const previousCI = process.env.CI;
  beforeAll(() => {
    process.env.NX_USE_LOCAL = 'true';
    // Outside CI the command checks and installs the Nx plugins in the
    // user's own Claude Code and Codex, which these tests must not touch.
    process.env.CI = 'true';
    newProject({ packages: ['@nx/web', '@nx/js', '@nx/react'] });
  });
  afterAll(() => {
    delete process.env.NX_USE_LOCAL;
    if (previousCI === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = previousCI;
    }
    cleanupProject();
  });

  it('should generate local configuration', () => {
    runCLI(`configure-ai-agents --agents claude --no-interactive`);

    // Claude uses the Nx plugin from the nx-plugins marketplace
    const settings = JSON.parse(readFile('.claude/settings.json'));
    expect(settings.extraKnownMarketplaces['nx-plugins'].source).toEqual({
      source: 'url',
      url: 'https://raw.githubusercontent.com/nrwl/nx-ai-agents-config/main/plugins/.claude-plugin/marketplace.json',
    });
    expect(settings.enabledPlugins['nx@nx-plugins']).toBe(true);
    expect(fileExists(tmpProjPath('CLAUDE.md'))).toBeFalsy();
    expect(fileExists(tmpProjPath('AGENTS.md'))).toBeFalsy();
  });

  it('should do nothing if agent is already configured', () => {
    const output = runCLI(
      `configure-ai-agents --agents claude --no-interactive`
    );

    expect(output).toContain('All selected AI agents are already configured');
  });

  it('should throw with --check if agent configuration is out of date', () => {
    makeClaudeOutdated();

    let didThrow = false;
    try {
      runCLI(`configure-ai-agents --agents claude --check`);
    } catch {
      didThrow = true;
    }
    expect(didThrow).toBe(true);
  });

  it('should update agent configuration if out of date', () => {
    runCLI(`configure-ai-agents --agents claude --no-interactive`);

    expect(readFile('.claude/settings.json')).toContain(
      'extraKnownMarketplaces'
    );
  });

  describe('--check (backward compatible, defaults to outdated mode)', () => {
    beforeAll(() => {
      // Clean up previous tests
      removeFile('.claude/settings.json');
    });

    it('should exit 0 with no configured agents', () => {
      const output = runCLI(`configure-ai-agents --agents claude --check`);
      expect(output).toContain('No AI agents are configured');
    });

    it('should exit 0 with up-to-date agents', () => {
      runCLI(`configure-ai-agents --agents claude --no-interactive`);

      const output = runCLI(`configure-ai-agents --agents claude --check`);
      expect(output).toContain('All configured AI agents are up to date');
    });
  });

  describe('--check=outdated (explicit outdated mode)', () => {
    it('should exit 0 with no configured agents', () => {
      removeFile('.claude/settings.json');

      const output = runCLI(
        `configure-ai-agents --agents claude --check=outdated`
      );
      expect(output).toContain('No AI agents are configured');
    });

    it('should exit 1 with outdated agents', () => {
      // Restore full configuration
      runCLI(`configure-ai-agents --agents claude --no-interactive`);

      makeClaudeOutdated();

      let didThrow = false;
      try {
        runCLI(`configure-ai-agents --agents claude --check=outdated`);
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);

      // Restore for next tests
      runCLI(`configure-ai-agents --agents claude --no-interactive`);
    });
  });

  describe('--check=all (comprehensive check)', () => {
    it('should exit 1 on clean workspace with no configured agents', () => {
      removeFile('.claude/settings.json');

      let didThrow = false;
      try {
        runCLI(`configure-ai-agents --agents claude --check=all`);
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);
    });

    it('should exit 1 with outdated agents', () => {
      runCLI(`configure-ai-agents --agents claude --no-interactive`);
      makeClaudeOutdated();

      let didThrow = false;
      try {
        runCLI(`configure-ai-agents --agents claude --check=all`);
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);

      // Restore for next test
      runCLI(`configure-ai-agents --agents claude --no-interactive`);
    });

    it('should exit 0 with fully configured and up-to-date agents', () => {
      // Ensure clean state
      runCLI(`configure-ai-agents --agents claude --no-interactive`);

      const output = runCLI(`configure-ai-agents --agents claude --check=all`);
      expect(output).toContain(
        'All selected AI agents are fully configured and up to date'
      );
    });
  });

  describe('opencode agent', () => {
    it('should enable the Nx plugin in opencode.json without copying skills', () => {
      runCLI(`configure-ai-agents --agents opencode --no-interactive`);

      expect(JSON.parse(readFile('opencode.json')).plugins).toContain(
        'github:nrwl/nx-ai-agents-config#main::path:plugins/nx'
      );
      expect(fileExists(tmpProjPath('.opencode/skills'))).toBeFalsy();
    });

    it('should replace the nx-mcp server earlier versions wrote', () => {
      makeOpencodeOutdated();
      expect(() =>
        runCLI('configure-ai-agents --agents opencode --check')
      ).toThrow();

      runCLI('configure-ai-agents --agents opencode --no-interactive');

      const config = JSON.parse(readFile('opencode.json'));
      expect(config.mcp).toBeUndefined();
      expect(config.plugins).toContain(
        'github:nrwl/nx-ai-agents-config#main::path:plugins/nx'
      );
    });
  });

  describe('codex agent', () => {
    it('should enable the Nx plugin and declare the nx-mcp server', () => {
      runCLI(`configure-ai-agents --agents codex --no-interactive`);

      const configToml = readFile('.codex/config.toml');
      expect(configToml).toContain('[plugins."nx@nx-plugins"]');
      expect(configToml).toContain('[mcp_servers.nx-mcp]');
      expect(fileExists(tmpProjPath('.codex/agents'))).toBeFalsy();
    });

    it('should preserve existing user config on re-run', () => {
      updateFile('.codex/config.toml', (content: string) => {
        return (
          content +
          '\n[mcp_servers.my-custom-server]\ncommand = "my-server"\nargs = []\n'
        );
      });

      runCLI(`configure-ai-agents --agents codex --no-interactive`);

      const configToml = readFile('.codex/config.toml');
      expect(configToml).toContain('nx-mcp');
      expect(configToml).toContain('my-custom-server');
    });

    it('should count a config with only the nx-mcp server as outdated', () => {
      createFile(
        '.codex/config.toml',
        '[mcp_servers."nx-mcp"]\ncommand = "npx"\nargs = ["nx", "mcp"]\n'
      );

      expect(() =>
        runCLI('configure-ai-agents --agents codex --check')
      ).toThrow();

      runCLI('configure-ai-agents --agents codex --no-interactive');
      expect(readFile('.codex/config.toml')).toContain(
        '[plugins."nx@nx-plugins"]'
      );
    });
  });

  describe('legacy Claude Code plugin', () => {
    it('should switch to the nx plugin and turn the legacy one off', () => {
      createFile(
        '.claude/settings.json',
        JSON.stringify({
          extraKnownMarketplaces: {
            'nx-claude-plugins': {
              source: { source: 'github', repo: 'nrwl/nx-ai-agents-config' },
            },
          },
          enabledPlugins: { 'nx@nx-claude-plugins': true },
        })
      );

      expect(() =>
        runCLI('configure-ai-agents --agents claude --check')
      ).toThrow();

      runCLI('configure-ai-agents --agents claude --no-interactive');

      const settings = JSON.parse(readFile('.claude/settings.json'));
      expect(settings.extraKnownMarketplaces['nx-claude-plugins']).toBe(
        undefined
      );
      expect(settings.enabledPlugins).toMatchObject({
        'nx@nx-claude-plugins': false,
        'nx@nx-plugins': true,
      });
    });
  });

  describe('agents nx no longer configures', () => {
    it('should warn about copilot, cursor and gemini and configure the others', () => {
      const output = runCLI(
        'configure-ai-agents --agents claude copilot cursor gemini --no-interactive',
        { redirectStderr: true }
      );

      expect(output).toContain(
        'Nx no longer configures GitHub Copilot, Cursor, and Gemini'
      );
      expect(fileExists(tmpProjPath('.agents/skills'))).toBeFalsy();
      expect(fileExists(tmpProjPath('.gemini/settings.json'))).toBeFalsy();
    });
  });

  describe('--no-interactive without --agents (AI agent-like mode)', () => {
    // Without explicit --agents, --no-interactive should behave like AI agent
    // mode: update outdated agents only, report non-configured ones.

    beforeAll(() => {
      // Start clean: remove all agent configs
      removeFile('.claude');
      removeFile('opencode.json');
      removeFile('.opencode');
      removeFile('.codex');
    });

    it('should report all agents as not yet configured on a clean workspace', () => {
      const output = runCLI('configure-ai-agents --no-interactive');

      // Nothing should have been configured
      expect(() => readFile('.claude/settings.json')).toThrow();

      // Should report non-configured agents
      expect(output).toContain('not yet configured');
      expect(output).toContain('configure-ai-agents --agents');
    });

    it('should update outdated agents and report non-configured ones', () => {
      // Configure claude first
      runCLI('configure-ai-agents --agents claude --no-interactive');

      makeClaudeOutdated();

      const output = runCLI('configure-ai-agents --no-interactive');

      // Should have updated the outdated claude config
      expect(readFile('.claude/settings.json')).toContain(
        'extraKnownMarketplaces'
      );
      expect(output).toContain('configured successfully');

      // Should report non-configured agents
      expect(output).toContain('not yet configured');
    });

    it('should report up-to-date when all configured agents are current', () => {
      // Claude is already fully configured from previous test
      const output = runCLI('configure-ai-agents --no-interactive');

      expect(output).toContain('up to date');
    });
  });

  describe('when running from a detected AI agent', () => {
    // Simulate Claude Code detection via CLAUDECODE env var.
    // No --no-interactive flag, no --agents flag: the command auto-detects
    // which agent is calling it and configures accordingly.
    const claudeEnv = { CLAUDECODE: '1' };

    beforeAll(() => {
      // Start clean: remove all agent configs
      removeFile('.claude');
      removeFile('opencode.json');
    });

    it('should configure the detected agent without prompting on a clean workspace', () => {
      // No --agents flag — the command detects claude via CLAUDECODE env var
      const output = runCLI('configure-ai-agents', {
        env: claudeEnv,
      });

      // Should have configured claude (the detected agent)
      expect(readFile('.claude/settings.json')).toContain('nx@nx-plugins');

      // Should mention other unconfigured agents with a command to configure them
      expect(output).toContain('not yet configured');
      expect(output).toContain('configure-ai-agents --agents');
    });

    it('should report up-to-date when the detected agent is fully configured', () => {
      // Claude is already fully configured from previous test
      const output = runCLI('configure-ai-agents', {
        env: claudeEnv,
      });

      expect(output).toContain('up to date');
    });

    it('should update the detected agent when its configuration is outdated', () => {
      makeClaudeOutdated();

      const output = runCLI('configure-ai-agents', {
        env: claudeEnv,
      });

      // Should have updated claude's configuration
      expect(readFile('.claude/settings.json')).toContain(
        'extraKnownMarketplaces'
      );
      expect(output).toContain('configured successfully');
    });

    it('should update other outdated agents alongside the detected agent', () => {
      // Configure opencode fully first
      runCLI('configure-ai-agents --agents opencode --no-interactive');

      // Make opencode outdated
      makeOpencodeOutdated();

      // Run from detected claude agent — should also update outdated opencode
      const output = runCLI('configure-ai-agents', {
        env: claudeEnv,
      });

      // OpenCode should have been updated because it was outdated
      expect(readFile('opencode.json')).toContain('path:plugins/nx');
      expect(output).toContain('configured successfully');
    });

    it('should list non-configured agents with a suggested command', () => {
      // Without opencode.json, opencode is non-configured
      removeFile('opencode.json');

      const output = runCLI('configure-ai-agents', {
        env: claudeEnv,
      });

      // Claude is up-to-date, opencode is non-configured
      // Should suggest running configure-ai-agents for opencode
      expect(output).toContain('not yet configured');
      expect(output).toContain('opencode');
      expect(output).toContain('configure-ai-agents --agents');
    });

    it('should ignore the detected agent when --agents is explicitly passed', () => {
      // Clean up both agents
      removeFile('.claude');
      removeFile('opencode.json');

      // Explicitly pass --agents opencode — should ONLY configure opencode,
      // ignoring the detected claude agent entirely
      runCLI('configure-ai-agents --agents opencode --no-interactive', {
        env: claudeEnv,
      });

      // OpenCode should be configured because it was explicitly requested
      expect(readFile('opencode.json')).toContain('path:plugins/nx');

      // Claude should NOT be configured — --agents overrides detection
      expect(() => readFile('.claude/settings.json')).toThrow();
    });

    it('should throw with --check when the detected agent is outdated', () => {
      // Restore claude config (previous test removed it)
      runCLI('configure-ai-agents --agents claude --no-interactive');

      makeClaudeOutdated();

      let didThrow = false;
      try {
        runCLI('configure-ai-agents --check', {
          env: claudeEnv,
        });
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);

      // Restore
      runCLI('configure-ai-agents --agents claude --no-interactive');
    });

    it('should throw with --check when a non-detected agent is outdated', () => {
      // Configure opencode fully
      runCLI('configure-ai-agents --agents opencode --no-interactive');

      // Make opencode outdated while claude stays up-to-date
      makeOpencodeOutdated();

      let didThrow = false;
      try {
        runCLI('configure-ai-agents --check', {
          env: claudeEnv,
        });
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);

      // Restore
      runCLI('configure-ai-agents --agents opencode --no-interactive');
    });

    it('should not throw with --check when --agents scopes to up-to-date agents only', () => {
      makeClaudeOutdated();

      // --agents opencode --check should only check opencode, ignoring
      // the detected (and outdated) claude entirely
      const output = runCLI('configure-ai-agents --agents opencode --check', {
        env: claudeEnv,
      });
      expect(output).toContain('up to date');

      // Restore
      runCLI('configure-ai-agents --agents claude --no-interactive');
    });
  });

  describe('rules files', () => {
    const nxBlock =
      '<!-- nx configuration start-->\nOutdated\n<!-- nx configuration end-->';

    it('should report an agent as outdated while an Nx block is left', () => {
      runCLI('configure-ai-agents --agents claude --no-interactive');
      createFile('AGENTS.md', `# My Project\n\n${nxBlock}\n`);
      createFile('CLAUDE.md', `${nxBlock}\n`);

      let didThrow = false;
      try {
        runCLI('configure-ai-agents --agents claude --check');
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);
    });

    it('should remove the Nx block and keep the rest of the file', () => {
      runCLI('configure-ai-agents --agents claude --no-interactive');

      expect(readFile('AGENTS.md')).toEqual('# My Project\n');
      expect(fileExists(tmpProjPath('CLAUDE.md'))).toBeFalsy();
    });

    it('should leave rules files without an Nx block untouched', () => {
      const existing = '# My Project\n\nMy own rules\n';
      createFile('AGENTS.md', existing);
      createFile('CLAUDE.md', existing);
      makeClaudeOutdated();

      runCLI('configure-ai-agents --agents claude --no-interactive');

      expect(readFile('AGENTS.md')).toEqual(existing);
      expect(readFile('CLAUDE.md')).toEqual(existing);
    });
  });
});
