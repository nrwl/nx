import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as root from './index';

const subjects = readdirSync(join(__dirname, 'goldens')).map((file) =>
  file.replace(/\.ts$/, '')
);

describe('@nx/devkit subject entries', () => {
  it.each(subjects)(
    '%s only exports values the root entry exports',
    async (subject) => {
      const entry: Record<string, unknown> = await import(
        `./goldens/${subject}.ts`
      );

      for (const name of Object.keys(entry)) {
        expect(root, name).toHaveProperty(name);
      }
    }
  );

  it('exports each value from a single entry', async () => {
    const owners = new Map<string, string[]>();
    for (const subject of subjects) {
      for (const name of Object.keys(await import(`./goldens/${subject}.ts`))) {
        owners.set(name, [...(owners.get(name) ?? []), subject]);
      }
    }

    expect([...owners].filter(([, entries]) => entries.length > 1)).toEqual([]);
  });
});
