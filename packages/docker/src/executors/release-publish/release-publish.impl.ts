import { type ExecutorContext } from '@nx/devkit/executors';
import { type ProjectGraphProjectNode } from '@nx/devkit/project-graph';
import { logger } from '@nx/devkit/utils';
import { workspaceRoot } from '@nx/devkit/workspace';
import { signalToCode } from '@nx/devkit/internals/utils';
import { execFile } from 'child_process';
import type { DockerReleasePublishSchema } from './schema';
import { existsSync, readFileSync } from 'fs';
import { getDockerVersionPath } from '../../release/version-utils';

export interface NormalizedDockerReleasePublishSchema {
  quiet: boolean;
  imageReference: string;
  dryRun: boolean;
}

export const LARGE_BUFFER = 1024 * 1000000;

export default async function dockerReleasePublish(
  schema: DockerReleasePublishSchema,
  context: ExecutorContext
) {
  const projectName = context.projectName;
  if (!projectName) {
    throw new Error('The Docker release-publish executor requires a project.');
  }
  const projectVersionData = schema.nxReleaseVersionData?.[projectName];
  if (projectVersionData?.dockerVersion === null) {
    console.warn(
      `Skipped Docker image for project "${projectName}", because no new Docker version was resolved for this project.`
    );
    return {
      success: true,
    };
  }

  const projectConfig = context.projectGraph.nodes[projectName];
  const options = await normalizeOptions(projectConfig, schema);
  if (!options.dryRun) {
    const digest = await dockerPush(options.imageReference, options.quiet);
    logger.log(
      `Successfully pushed ${options.imageReference}${
        options.quiet ? `. Digest: ${digest}` : ''
      }`
    );
  } else {
    logger.log(
      `Docker Image ${options.imageReference} was not pushed as --dry-run is enabled.`
    );
  }
  return {
    success: true,
  };
}

async function normalizeOptions(
  projectConfig: ProjectGraphProjectNode,
  schema: DockerReleasePublishSchema
): Promise<NormalizedDockerReleasePublishSchema> {
  return {
    quiet: schema.quiet ?? false,
    imageReference: await findImageReference(projectConfig),
    dryRun: process.env.NX_DRY_RUN === 'true' || schema.dryRun || false,
  };
}

async function findImageReference(projectConfig: ProjectGraphProjectNode) {
  let imageRef = readVersionFromFile(projectConfig.data.root);
  if (imageRef) {
    if (await checkDockerImageExistsLocally(imageRef)) {
      return imageRef;
    }
    throw new Error(
      `Could not find Docker Image ${imageRef}. Did you run 'nx release version'?`
    );
  }
  throw new Error(
    `No Docker image reference found for ${projectConfig.name}. Did you run 'nx release version'?`
  );
}

function readVersionFromFile(projectRoot: string) {
  const versionFilePath = getDockerVersionPath(workspaceRoot, projectRoot);
  if (!existsSync(versionFilePath)) {
    throw new Error(
      `Could not find ${versionFilePath} file. Did you run 'nx release version'?`
    );
  }

  const version = readFileSync(versionFilePath, { encoding: 'utf8' });
  return version.trim();
}

async function checkDockerImageExistsLocally(imageRef: string) {
  try {
    return await new Promise((res) => {
      // If the ref starts with 'docker.io/', then we need to strip it since it is the default value and Docker CLI will not find it.
      const normalizedImageRef = imageRef.startsWith('docker.io/')
        ? imageRef.split('docker.io/')[1]
        : imageRef;
      // Pass args as an array (no shell) so the reference read back from the
      // .docker-version file can't break out into command injection.
      const childProcess = execFile(
        'docker',
        ['images', '--filter', `reference=${normalizedImageRef}`, '--quiet'],
        { encoding: 'utf8', windowsHide: true }
      );
      let result = '';
      childProcess.stdout?.on('data', (data) => {
        result += data;
      });
      childProcess.stderr?.on('data', (data) => {
        console.error(data);
      });
      childProcess.on('error', (error) => {
        console.error('Docker command failed:', error);
        res(false);
      });
      childProcess.on('exit', () => {
        res(result.trim().length > 0);
      });
    });
  } catch {
    return false;
  }
}

async function dockerPush(imageReference: string, quiet: boolean) {
  try {
    return await new Promise((res, rej) => {
      const childProcess = execFile(
        'docker',
        ['push', imageReference, ...(quiet ? ['--quiet'] : [])],
        {
          encoding: 'utf8',
          maxBuffer: LARGE_BUFFER,
          windowsHide: true,
        }
      );
      let result = '';
      childProcess.stdout?.on('data', (data) => {
        result += data;
        if (!quiet) {
          console.log(data);
        }
      });
      childProcess.stderr?.on('data', (data) => {
        console.error(data);
      });
      childProcess.on('error', (error) => {
        rej(error);
      });
      childProcess.on('exit', (code, signal) => {
        if (code === null) code = signalToCode(signal);
        if (code === 0) {
          res(result.trim());
        } else {
          rej(new Error(`Docker push failed with exit code ${code}`));
        }
      });
    });
  } catch (e) {
    logger.error(`Failed to push ${imageReference}`);
    throw e;
  }
}
