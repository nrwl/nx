import * as fs from 'fs';
import { lowestNodeLTS } from './matrix-config.ts';
import type { MatrixItem } from './process-matrix';
import { formatFailureReport } from './analyze-failures.ts';

export interface MatrixResult extends MatrixItem {
  status: 'success' | 'failure' | 'cancelled' | 'missing';
  duration: number;
  test_started?: boolean;
  check_run_id?: number;
}

function trimSpace(res: string): string {
  return res
    .split('\n')
    .map((l) => l.trim())
    .join('\n');
}

function humanizeDuration(num: number): string {
  let res = '';
  const hours = Math.floor(num / 3600);
  if (hours) res += `${hours}h `;
  const mins = Math.floor((num % 3600) / 60);
  if (mins) res += `${mins}m `;
  const sec = num % 60;
  if (sec) res += `${sec}s`;
  return res;
}

function matrixKey(item: MatrixItem): string {
  return JSON.stringify([
    item.project,
    item.os,
    item.package_manager,
    String(item.node_version),
  ]);
}

// The ID only adds links and log reads, so an invalid one is dropped instead
// of failing the report.
function parseCheckRunId(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

function reconcileResults(
  expected: unknown,
  uploaded: unknown
): MatrixResult[] {
  if (
    !expected ||
    typeof expected !== 'object' ||
    !('include' in expected) ||
    !Array.isArray(expected.include)
  ) {
    throw new Error('Expected matrix must contain an include array.');
  }
  if (expected.include.length === 0) {
    throw new Error('No expected matrix combinations were supplied.');
  }
  if (!Array.isArray(uploaded)) {
    throw new Error('Matrix results must be an array.');
  }

  const expectedByKey = new Map<string, MatrixItem>();
  for (const item of expected.include) {
    if (
      !item ||
      typeof item !== 'object' ||
      ![
        'job_name',
        'project',
        'os',
        'os_name',
        'package_manager',
        'codeowners',
      ].every((key) => typeof item[key] === 'string' && item[key].length > 0) ||
      !['string', 'number'].includes(typeof item.node_version) ||
      !String(item.node_version).length ||
      typeof item.os_timeout !== 'number' ||
      !Number.isFinite(item.os_timeout)
    ) {
      throw new Error('Invalid expected matrix combination.');
    }
    const key = matrixKey(item);
    if (expectedByKey.has(key))
      throw new Error(`Duplicate expected matrix combination: ${key}`);
    expectedByKey.set(key, item);
  }

  const resultsByKey = new Map<string, MatrixResult>();
  for (const item of uploaded) {
    if (
      !item ||
      typeof item !== 'object' ||
      !['success', 'failure', 'cancelled'].includes(item.status) ||
      typeof item.duration !== 'number' ||
      !Number.isFinite(item.duration) ||
      item.duration < 0 ||
      (item.test_started !== undefined &&
        typeof item.test_started !== 'boolean')
    ) {
      throw new Error('Invalid matrix result.');
    }
    const key = matrixKey(item);
    if (!expectedByKey.has(key))
      throw new Error(`Unexpected matrix result: ${key}`);
    if (resultsByKey.has(key))
      throw new Error(`Duplicate matrix result: ${key}`);
    resultsByKey.set(key, {
      ...item,
      check_run_id: parseCheckRunId(item.check_run_id),
    });
  }

  return [...expectedByKey.entries()].map(([key, item]): MatrixResult => {
    const result = resultsByKey.get(key);
    if (!result) {
      return { ...item, status: 'missing', duration: 0, test_started: false };
    }
    return {
      ...item,
      status: result.status,
      duration: result.duration,
      test_started: result.test_started,
      check_run_id: result.check_run_id,
    };
  });
}

function durationReports(combined: MatrixResult[]) {
  const timeReport: Record<
    string,
    { min: number; max: number; minEnv: string; maxEnv: string }
  > = {};
  const macosProjects = ['e2e-detox', 'e2e-expo', 'e2e-react-native'];

  combined.forEach((matrix) => {
    if (matrix.test_started === false) return;
    if (matrix.os_name === 'Linux' || macosProjects.includes(matrix.project)) {
      if (timeReport[matrix.project]) {
        if (matrix.duration > timeReport[matrix.project].max) {
          timeReport[matrix.project].max = matrix.duration;
          timeReport[matrix.project].maxEnv =
            `${matrix.os_name}, ${matrix.package_manager}`;
        }
        if (matrix.duration < timeReport[matrix.project].min) {
          timeReport[matrix.project].min = matrix.duration;
          timeReport[matrix.project].minEnv =
            `${matrix.os_name}, ${matrix.package_manager}`;
        }
      } else {
        timeReport[matrix.project] = {
          min: matrix.duration,
          max: matrix.duration,
          minEnv: `${matrix.os_name}, ${matrix.package_manager}`,
          maxEnv: `${matrix.os_name}, ${matrix.package_manager}`,
        };
      }
    }
  });

  let resultPkg = `
    \`\`\`
    | Project                        | Time                      |
    |--------------------------------|---------------------------|`;

  function mapProjectTime(proj: string, section: 'min' | 'max'): string {
    return `${humanizeDuration(timeReport[proj][section])} (${timeReport[proj][`${section}Env`]})`;
  }

  function durationIcon(proj: string, section: 'min' | 'max'): string {
    const duration = timeReport[proj][section];
    if (duration < 12 * 60) return `${section} ✅`;
    if (duration < 15 * 60) return `${section} ❗`;
    return `${section} ❌`;
  }

  Object.keys(timeReport).forEach((proj) => {
    resultPkg += `\n| ${proj.padEnd(30)} |                           |`;
    resultPkg += `\n| ${durationIcon(proj, 'min').padStart(29)} | ${mapProjectTime(proj, 'min').padEnd(25)} |`;
    resultPkg += `\n| ${durationIcon(proj, 'max').padStart(29)} | ${mapProjectTime(proj, 'max').padEnd(25)} |`;
  });
  resultPkg += `\`\`\``;

  const baselineJobs = combined.filter(
    (job) =>
      job.os_name === 'Linux' &&
      parseInt(String(job.node_version), 10) === lowestNodeLTS
  );
  const pmRows: string[] = [];
  for (const pm of new Set(baselineJobs.map((job) => job.package_manager))) {
    const jobs = baselineJobs.filter((job) => job.package_manager === pm);
    const timed = jobs.filter((job) => job.test_started !== false);
    const total = timed.reduce((sum, job) => sum + job.duration, 0);
    const time = timed.length ? humanizeDuration(total) || '0s' : 'No data';
    const count = `${timed.length}/${jobs.length}`;
    pmRows.push(
      `| ${pm.padEnd(4)} | ${count.padEnd(10)} | ${time.padEnd(11)} |`
    );
  }
  const resultPm = pmRows.length
    ? `Linux jobs on Node ${lowestNodeLTS}
       \`\`\`
       | PM   | Timed jobs | Total time  |
       |------|------------|-------------|
       ${pmRows.join('\n')}
       \`\`\``
    : `No Linux jobs on Node ${lowestNodeLTS} in the matrix.`;

  return {
    slack_proj_duration: trimSpace(resultPkg),
    slack_pm_duration: trimSpace(resultPm),
  };
}

function setOutput(key: string, value: string) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    console.warn(`GITHUB_OUTPUT not set. Skipping output for "${key}".`);
    return;
  }

  if (value.includes('\n')) {
    const delimiter = `EOF_${key}_${Date.now()}`;
    fs.appendFileSync(
      outputPath,
      `${key}<<${delimiter}\n${value}\n${delimiter}\n`
    );
  } else {
    fs.appendFileSync(outputPath, `${key}=${value}\n`);
  }
}

async function main() {
  const combinedInput = process.argv[2]
    ? process.argv[2]
    : fs.readFileSync(0, 'utf-8').trim();

  const runProblems = [
    ['Matrix preparation', process.env.PREPARE_MATRIX_RESULT],
    ['Dependency setup', process.env.PREINSTALL_RESULT],
  ]
    .filter(([, result]) => result && result !== 'success')
    .map(([job, result]) =>
      result === 'failure' ? `${job} failed.` : `${job} was ${result}.`
    );
  const matrixOutcome = process.env.E2E_RESULT;

  const combined =
    process.env.PREPARE_MATRIX_RESULT &&
    process.env.PREPARE_MATRIX_RESULT !== 'success'
      ? []
      : reconcileResults(
          JSON.parse(process.env.EXPECTED_MATRIX ?? 'null'),
          JSON.parse(combinedInput)
        );
  if (
    matrixOutcome === 'skipped' &&
    combined.every((job) => job.status === 'missing')
  ) {
    runProblems.push('No E2E jobs ran.');
  }
  const report = runProblems.length
    ? {
        status: 'failure',
        slack_message: `⚠️ Nightly incomplete. ${runProblems.join(' ')}`,
        codeowners: '',
      }
    : await formatFailureReport(combined, matrixOutcome);
  const results = { ...durationReports(combined), ...report };

  Object.entries(results).forEach(([key, value]) => {
    setOutput(key, value);
  });
}

main().catch((error) => {
  console.error('Error processing results:', error);
  process.exit(1);
});
