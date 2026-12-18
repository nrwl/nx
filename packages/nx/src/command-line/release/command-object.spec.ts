import yargs from 'yargs';
import { yargsReleaseCommand } from './command-object';

const { releaseCLIHandler, releasePublishCLIHandler } = vi.hoisted(() => ({
  releaseCLIHandler: vi.fn(async () => {
    throw new Error('release handler reached');
  }),
  releasePublishCLIHandler: vi.fn(async () => {
    throw new Error('release publish handler reached');
  }),
}));

vi.mock('../../utils/handle-import', () => ({
  handleImport: async (path: string) => {
    if (path === '../../config/nx-json.js') {
      return { readNxJson: () => ({}) };
    }
    if (path === './release.js') {
      return { releaseCLIHandler };
    }
    if (path === './publish.js') {
      return { releasePublishCLIHandler };
    }
    throw new Error(`Unexpected import: ${path}`);
  },
}));

describe('release command options', () => {
  it('passes the distribution tag to the combined release handler', async () => {
    await expect(
      yargs([])
        .command(yargsReleaseCommand)
        .exitProcess(false)
        .parseAsync(['release', '--tag=next', '--skip-publish'])
    ).rejects.toThrow('release handler reached');

    expect(releaseCLIHandler).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'next' })
    );
  });

  it('keeps leading zeros in --otp for the combined release handler', async () => {
    await expect(
      yargs([])
        .command(yargsReleaseCommand)
        .exitProcess(false)
        .parseAsync(['release', '--otp=012345', '--skip-publish'])
    ).rejects.toThrow('release handler reached');

    expect(releaseCLIHandler).toHaveBeenCalledWith(
      expect.objectContaining({ otp: '012345' })
    );
  });

  it('keeps leading zeros in --otp for the publish handler', async () => {
    await expect(
      yargs([])
        .command(yargsReleaseCommand)
        .exitProcess(false)
        .parseAsync(['release', 'publish', '--otp=012345'])
    ).rejects.toThrow('release publish handler reached');

    expect(releasePublishCLIHandler).toHaveBeenCalledWith(
      expect.objectContaining({ otp: '012345' })
    );
  });
});
