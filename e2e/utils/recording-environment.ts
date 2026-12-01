import type { Circus } from '@jest/types';
import { rmSync } from 'fs';
import NodeEnvironment from 'jest-environment-node';
import { isCI } from 'nx/src/utils/is-ci';
import { join, relative } from 'path';
import { workspaceRoot } from '@nx/devkit';
import { embedCastForLog } from './cast-embed';
import { CastRecorder, isE2ERecordingEnabled } from './cast-recorder';

/**
 * Records each test into `<project>/dist/recordings/<test file>/<test name>.cast`
 * unless `NX_E2E_RECORD=false`; the e2e tasks list it as an output. Locally every
 * recording is kept. On CI, failing tests and passing tests slower than
 * `NX_E2E_RECORD_SLOW_SECONDS` (default 120) are kept and noted in the log.
 * Failures print a report; on CI it embeds the recording (see cast-embed.ts).
 */
export default class RecordingEnvironment extends NodeEnvironment {
  private readonly recordingsDir: string;

  constructor(
    ...[config, context]: ConstructorParameters<typeof NodeEnvironment>
  ) {
    super(config, context);
    const projectRoot = config.projectConfig.rootDir;
    this.recordingsDir = join(
      projectRoot,
      'dist',
      'recordings',
      relative(projectRoot, context.testPath)
    );
  }

  async handleTestEvent(event: Circus.Event) {
    if (!isE2ERecordingEnabled()) return;

    if (event.name === 'test_start') {
      const name = fullTestName(event.test);
      this.global.__nxE2ERecorder = new CastRecorder(
        join(this.recordingsDir, `${safeFileName(name)}.cast`),
        80,
        24,
        name
      );
    } else if (event.name === 'test_skip' || event.name === 'test_todo') {
      const recorder = this.global.__nxE2ERecorder as CastRecorder | undefined;
      this.global.__nxE2ERecorder = undefined;
      if (recorder) rmSync(recorder.filePath, { force: true });
    } else if (event.name === 'test_done') {
      const recorder = this.global.__nxE2ERecorder as CastRecorder | undefined;
      this.global.__nxE2ERecorder = undefined;
      if (recorder) {
        process.stderr.write(await keepOrDiscard(recorder, event.test));
      }
    }
  }
}

async function keepOrDiscard(
  recorder: CastRecorder,
  test: Circus.TestEntry
): Promise<string> {
  if (test.errors.length === 0) {
    if (!isCI()) return '';
    const seconds = recorder.elapsed();
    if (seconds < slowTestSeconds()) {
      rmSync(recorder.filePath, { force: true });
      return '';
    }
    const name = fullTestName(test);
    return `\n━━━ e2e recording kept: ${name} took ${Math.round(seconds)}s ━━━${playFromCloudHint(name)}\n\n`;
  }
  const name = fullTestName(test);
  let report: string;
  // Runs after the test already failed; a recorder error must not hide that failure.
  try {
    report = await recorder.failureReport();
  } catch (e) {
    report = `Could not build the recording report: ${e}\nRecording: ${recorder.filePath}`;
  }
  const hint = isCI()
    ? playFromCloudHint(name)
    : `\nPlay it: node tools/e2e-recordings/play-cast.mts ${JSON.stringify(relative(workspaceRoot, recorder.filePath))}`;
  const embedded = isCI() ? `\n${embedCastForLog(recorder.filePath)}` : '';
  return `\n━━━ e2e recording: ${name} ━━━\n${report}${hint}${embedded}\n\n`;
}

// The recording is one of the task's outputs, which Nx Agents upload for failed tasks too.
function playFromCloudHint(testName: string): string {
  const task = `${process.env.NX_TASK_TARGET_PROJECT}:${process.env.NX_TASK_TARGET_TARGET}`;
  return `\nPlay it: node tools/e2e-recordings/play-cast.mts --run <run id> --task "${task}" --pick ${JSON.stringify(testName)}`;
}

function slowTestSeconds(): number {
  return Number(process.env.NX_E2E_RECORD_SLOW_SECONDS) || 120;
}

function fullTestName(test: Circus.TestEntry): string {
  const names = [test.name];
  for (let block = test.parent; block?.parent; block = block.parent) {
    names.unshift(block.name);
  }
  return names.join(' › ');
}

function safeFileName(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 150);
}
