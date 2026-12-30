import type { ReleaseGroupWithName } from '../config/filter-release-groups';
import { deriveSpecifierFromVersionPlan } from './deriver-specifier-from-version-plans';
import { ProjectLogger } from './project-logger';

describe('deriveSpecifierFromVersionPlan', () => {
  it.each([
    ['1.2.3', 'minor', 'alpha', 'preminor'],
    ['1.3.0-alpha.0', 'minor', 'alpha', 'prerelease'],
    ['1.3.0-alpha.0', 'major', 'alpha', 'prerelease'],
    ['1.3.0-alpha.0', 'minor', undefined, 'minor'],
  ])(
    'resolves %s with a %s plan and preid %s to %s',
    async (version, groupVersionBump, preid, expected) => {
      const group = {
        projectsRelationship: 'fixed',
        resolvedVersionPlans: [
          { groupVersionBump, relativePath: 'feature.md' },
        ],
      } as ReleaseGroupWithName;

      const { bumpType } = await deriveSpecifierFromVersionPlan(
        new ProjectLogger('demo'),
        group,
        { name: 'demo', type: 'lib', data: { root: 'demo' } },
        version,
        preid
      );

      expect(bumpType).toBe(expected);
    }
  );
});
