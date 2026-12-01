import * as fs from 'fs';
import type { MatrixItem } from './process-matrix';
import { formatFailureReport } from './analyze-failures.ts';

export interface MatrixResult extends MatrixItem {
  status: 'success' | 'failure' | 'cancelled' | 'missing';
  duration: number;
  test_started?: boolean;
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
    resultsByKey.set(key, item);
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
    };
  });
}

function durationReports(combined: MatrixResult[]) {
  const timeReport: Record<
    string,
    { min: number; max: number; minEnv: string; maxEnv: string }
  > = {};
  const pmReport = { npm: 0, yarn: 0, pnpm: 0 };
  const macosProjects = ['e2e-detox', 'e2e-expo', 'e2e-react-native'];

  combined.forEach((matrix) => {
    if (matrix.test_started === false) return;
    const nodeVersion = parseInt(matrix.node_version.toString());
    if (
      matrix.os_name === 'Linux' &&
      nodeVersion === 20 &&
      matrix.package_manager in pmReport
    ) {
      pmReport[matrix.package_manager as keyof typeof pmReport] +=
        matrix.duration;
    }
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

  let resultPm = `
    \`\`\`
    | PM   | Total time  |
    |------|-------------|`;
  Object.keys(pmReport).forEach((pm) => {
    resultPm += `\n| ${pm.padEnd(4)} | ${humanizeDuration(pmReport[pm as keyof typeof pmReport]).padEnd(11)} |`;
  });
  resultPm += `\`\`\``;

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
