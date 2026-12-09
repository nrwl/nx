import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { MatrixResult } from './process-result';

const execFileAsync = promisify(execFile);
const slackSummaryBudget = 2700;
const missingJobConclusions = new Map([
  ['success', 'GitHub job passed.'],
  ['failure', 'GitHub job failed.'],
  ['cancelled', 'GitHub job was cancelled.'],
  ['timed_out', 'GitHub job timed out.'],
  ['skipped', 'GitHub job was skipped.'],
]);
// Entries are project names or exact matrix job names, e.g. "Linux/npm/22 e2e-plugin".
const mutedFailures = new Set<string>();

interface Job {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  conclusion: string;
  check_run_url?: string;
  steps?: { name: string; status: string; conclusion: string | null }[];
}

interface Evidence {
  tasks?: string[];
  detail?: string;
}

function slackText(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function inlineCode(text: string) {
  const excerpt = text.length > 180 ? text.slice(0, 177) + '...' : text;
  return '`' + slackText(excerpt.replaceAll('`', "'")) + '`';
}

function graphStartupFailure(lines: string[], project: string): Evidence {
  const command = lines.findIndex(
    (line) =>
      /^(?:\w+=\S+\s+)*pnpm nx run (\S+):e2e-(?:macos-)?local$/.exec(
        line.trim()
      )?.[1] === project
  );
  if (command < 0) return {};
  const header = lines
    .slice(0, command)
    .findLast((line) => line.startsWith('##['));
  if (!header?.startsWith('##[group]Run ')) return {};
  const start = lines.indexOf('##[endgroup]', command);
  if (start < 0) return {};
  const end = lines.findIndex((line, i) => i > start && line.startsWith('##['));
  if (lines[end] !== '##[error]Process completed with exit code 1.') return {};

  const output = lines
    .slice(start + 1, end)
    .map((line) => line.trim())
    .filter(Boolean);
  // Nested Nx commands can emit the same graph error after a test has started.
  const first = output.findIndex((line) =>
    /^(?:NX\s|> nx |FAIL\s|PASS\s)/.test(line)
  );
  if (
    output[first] !== 'NX   Failed to process project graph.' ||
    output.at(-1) !== 'Pass --verbose to see the stacktraces.'
  )
    return {};

  const response = output
    .slice(first + 1)
    .join('\n')
    .match(
      /^> Could not (?:GET|HEAD) 'https?:\/\/([\w.-]+)(?::\d+)?\/[^'\n]*'\. Received status code (\d{3}) from server:/m
    );
  let detail = 'E2E tests did not start. Nx could not build the project graph.';
  if (response) detail += ` ${response[1]} returned HTTP ${response[2]}.`;
  return { detail };
}

function extractEvidence(raw: string, project: string): Evidence {
  // Stripping takes quadratic time on unterminated OSC codes (ESC ]), so a
  // crafted log could hang the report. Cutting the lines that have one bounds it.
  const lines = raw
    .split(/\r?\n/)
    .map((line) =>
      stripVTControlCharacters(
        line.includes('\u001b]') ? line.slice(0, 1000) : line
      ).replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '')
    );
  const summary = lines.findLastIndex(
    (line) =>
      /^\s*NX\s+Running target e2e-(?:macos-)?local for project (\S+) (?:.* )?failed\s*$/.exec(
        line
      )?.[1] === project
  );
  if (summary < 0) return graphStartupFailure(lines, project);
  let marker = summary + 1;
  while (marker < lines.length && lines[marker] !== 'Failed tasks:') {
    if (/^(?:##\[|\s*NX\s)/.test(lines[marker])) return {};
    marker++;
  }
  let i = marker + 1;
  while (i < lines.length && !lines[i].trim()) i++;
  const tasks: string[] = [];
  while (i < lines.length && /^- [^\s]+$/.test(lines[i].trim())) {
    tasks.push(lines[i++].trim().slice(2));
  }
  if (tasks.length !== 1) return { tasks };
  const task = tasks[0];
  const findHeader = (header: string) =>
    lines.findLastIndex(
      (line, index) =>
        index < summary && line.replaceAll('"', '').trim() === header
    );
  // Nx can stream the requested task under a plain header with no group.
  // Nested Nx runs in its output close their own groups and can print errors.
  const groupStart = findHeader(`##[group]❌ > nx run ${task}`);
  const start = groupStart >= 0 ? groupStart : findHeader(`> nx run ${task}`);
  if (start < 0) return { tasks };
  const grouped = start === groupStart;
  const end = grouped ? lines.indexOf('##[endgroup]', start) : -1;
  const output = lines.slice(
    start + 1,
    end < 0 ? summary : Math.min(end, summary)
  );
  // Jest prints suite headers at column 0 or 1 and failed-test headings at two
  // spaces. Deeper lines are test results, messages or console output.
  const jestFailure = output.findIndex(
    (line) => /^ ?FAIL\s+(\S+)\s+/.exec(line)?.[1] === project
  );
  if (jestFailure >= 0) {
    const file = /^ ?FAIL\s+\S+\s+(\S+)/.exec(output[jestFailure])?.[1];
    const testOutput = output.slice(jestFailure + 1);
    const nextFile = testOutput.findIndex((line) =>
      /^ ?(?:FAIL|PASS)\s+/.test(line)
    );
    const block = nextFile < 0 ? testOutput : testOutput.slice(0, nextFile);
    const test = block.findIndex(
      (line) => /^ {2}● /.test(line) && line.trim() !== '● Console'
    );
    const reason =
      test < 0
        ? ''
        : block
            .slice(test + 1)
            .find((line) => line.trim())
            ?.trim();
    const title = test < 0 ? '' : block[test].trim().slice(2);
    // E2E utils run recorded commands through cast-tee.cjs, so this error names
    // the wrapper and not the command that failed.
    const cause = /^Command failed: .*cast-tee\.cjs"$/.test(reason ?? '')
      ? ''
      : reason;
    const location = title ? `${file} › ${title}` : file;
    // The cause leads, so a long test name cannot push it out of the excerpt.
    const detail = cause ? `${file}: ${cause} (${title})` : location;
    if (file) return { tasks, detail };
  }
  if (!grouped) return { tasks };
  const error =
    output.find((line) => /\berror TS\d+:/.test(line)) ??
    output.findLast((line) => /^Caused by:/.test(line.trimStart())) ??
    output.find((line) =>
      /^(?:Error:|\[ERROR\] Failed to execute goal )/.test(line.trimStart())
    );
  return { tasks, detail: error?.trim() };
}

function ghStderr(error: Error) {
  return 'stderr' in error && typeof error.stderr === 'string'
    ? error.stderr
    : '';
}

function httpStatus(error: Error) {
  return /(?:^gh: |\()HTTP (\d{3})\b/m.exec(ghStderr(error))?.[1];
}

// gh's error text can quote a request URL and its query string, so warnings
// name a known error instead of copying the text.
const ghErrorKinds: [RegExp, string][] = [
  [/rate limit/i, 'rate limit'],
  [/\bstream error: stream ID \d+; CANCEL\b/, 'HTTP/2 stream cancelled'],
  [/\bstream error: stream ID \d+; /, 'HTTP/2 stream error'],
  [
    /connection reset by peer|unexpected EOF|: EOF$|sent GOAWAY/m,
    'connection closed',
  ],
  [
    /i\/o timeout|TLS handshake timeout|Client\.Timeout exceeded|context deadline exceeded/,
    'network timeout',
  ],
  [/^error connecting to |connection refused/m, 'connection failed'],
  // gh parses REST JSON only from error responses, so these mean GitHub sent
  // an error status with an empty, cut-off or non-JSON body.
  [
    /unexpected end of JSON input|^invalid character /m,
    'unreadable error response',
  ],
];

function ghErrorKind(stderr: string) {
  return ghErrorKinds.find(([pattern]) => pattern.test(stderr))?.[1];
}

function lookupFailureReason(error: unknown, withErrorKind = false): string {
  if (!(error instanceof Error)) return 'unexpected error';
  if (error instanceof SyntaxError) return 'invalid JSON';
  if (error.name === 'AbortError' || error.name === 'TimeoutError')
    return 'lookup deadline reached';
  if ('code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return 'response exceeded the size limit';
  if ('killed' in error && error.killed) return 'command timed out';
  const status = httpStatus(error);
  if (status) return `HTTP ${status}`;
  if ('code' in error && typeof error.code === 'number') {
    const kind = withErrorKind && ghErrorKind(ghStderr(error));
    return `gh exited with code ${error.code}${kind ? `: ${kind}` : ''}`;
  }
  return 'unexpected error';
}

function isRetryable(error: unknown) {
  if (!(error instanceof Error)) return false;
  if (!('code' in error) || typeof error.code !== 'number') return false;
  const status = httpStatus(error);
  if (status !== undefined) {
    const code = Number(status);
    return code === 408 || code >= 500;
  }
  // A rate limit asks for a wait that can outlast the deadline. gh omits the
  // status for some error bodies, so its message is the only sign of one.
  return ghErrorKind(ghStderr(error)) !== 'rate limit';
}

function isRateLimited(error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = httpStatus(error);
  // A 403 without rate-limit text can come from the storage that serves a log.
  return (
    status === '429' ||
    ((!status || status === '403') &&
      ghErrorKind(ghStderr(error)) === 'rate limit')
  );
}

function isRefused(error: unknown) {
  if (isRateLimited(error)) return true;
  const status = error instanceof Error ? httpStatus(error) : undefined;
  return status === '401' || status === '403';
}

function findFailedStep(job?: Job) {
  return job?.steps?.find((step) => step.conclusion === 'failure');
}

async function runnerFailureDetail(
  job: Job,
  repository: string,
  signal: AbortSignal
) {
  const checkRunId = /\/check-runs\/(\d+)$/.exec(job.check_run_url ?? '')?.[1];
  if (!checkRunId) return;

  // Read public annotations anonymously to avoid granting the workflow checks: read.
  const response = await fetch(
    `https://api.github.com/repos/${repository}/check-runs/${checkRunId}/annotations`,
    {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    }
  );
  if (!response.ok) {
    console.warn(
      `Check annotations unavailable for ${job.name} (HTTP ${response.status}).`
    );
    await response.body?.cancel();
    return;
  }
  const annotations: unknown = await response.json();
  if (!Array.isArray(annotations)) return;

  for (const annotation of annotations) {
    if (
      annotation?.annotation_level !== 'failure' ||
      annotation.path !== '.github' ||
      typeof annotation.message !== 'string'
    ) {
      continue;
    }

    if (
      annotation.message.startsWith(
        'The hosted runner lost communication with the server.'
      )
    ) {
      const step = job.steps?.find((step) => step.status === 'in_progress');
      return step
        ? `Hosted runner lost communication. Active step was ${step.name}.`
        : 'Hosted runner lost communication.';
    }

    if (
      /^(?:Unhandled exception\. )?System\.IO\.IOException: No space left on device : '[^'\r\n]+\/_diag\/Worker_/m.test(
        annotation.message
      )
    ) {
      return 'Hosted runner ran out of disk space.';
    }
  }
}

async function getJobDetails(rows: MatrixResult[]) {
  const jobs = new Map<string, Job>();
  const evidence = new Map<string, Evidence>();
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
  if (
    !rows.length ||
    !GITHUB_REPOSITORY ||
    !GITHUB_RUN_ID ||
    !GITHUB_RUN_ATTEMPT
  )
    return { jobs, evidence };

  // Enrichment must leave time to deliver the result even when many jobs fail.
  const signal = AbortSignal.timeout(90_000);
  const api = async (args: string[]) =>
    (
      await execFileAsync('gh', ['api', ...args], {
        signal,
        timeout: 20_000,
        maxBuffer: 10 * 1024 * 1024,
      })
    ).stdout;
  // GitHub ends requests that take over 10 seconds. 100-job pages come close.
  const listJobs = () =>
    api([
      `repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=50`,
      '--paginate',
      '--slurp',
    ]);
  try {
    const data = await listJobs().catch(async (error: unknown) => {
      if (!isRetryable(error)) throw error;
      console.warn(
        `Retrying the job lookup (${lookupFailureReason(error, true)}).`
      );
      await delay(1000, undefined, { signal });
      return listJobs();
    });
    for (const page of JSON.parse(data) as { jobs: Job[] }[]) {
      for (const job of page.jobs) jobs.set(job.name, job);
    }
  } catch (error) {
    console.warn(
      `Job details unavailable for this run attempt (${lookupFailureReason(error, true)}).`
    );
    // Log requests use the same token, and GitHub can ban clients that keep
    // sending requests while rate limited.
    if (isRefused(error)) return { jobs, evidence };
  }

  const pending = rows.filter(
    (row) =>
      row.status === 'failure' &&
      jobs.get(row.job_name)?.conclusion === 'failure'
  );
  const missingWithoutFailedStep = rows.filter((row) => {
    if (row.status !== 'missing') return false;
    const job = jobs.get(row.job_name);
    return (
      job?.conclusion === 'failure' &&
      !!job.check_run_url &&
      !findFailedStep(job)
    );
  });
  pending.push(...missingWithoutFailedStep.slice(0, 4));
  // Jobs found by check-run ID go last, so no listed job waits behind them.
  pending.push(
    ...rows.filter(
      (row) =>
        row.status === 'failure' &&
        !jobs.has(row.job_name) &&
        row.check_run_id !== undefined
    )
  );
  // The ID comes from a file the job wrote, and GitHub does not document that a
  // check-run ID is a job ID. Use it only if GitHub says it is this run's job.
  const findJob = async (row: MatrixResult) => {
    const job: Job = JSON.parse(
      await api([`repos/${GITHUB_REPOSITORY}/actions/jobs/${row.check_run_id}`])
    );
    if (
      job.name !== row.job_name ||
      String(job.run_id) !== GITHUB_RUN_ID ||
      String(job.run_attempt) !== GITHUB_RUN_ATTEMPT
    ) {
      console.warn(
        `Job ${row.check_run_id} does not belong to ${row.job_name}.`
      );
      return;
    }
    jobs.set(job.name, job);
    return job;
  };
  let rateLimited = false;
  const worker = async () => {
    while (!signal.aborted && pending.length) {
      const row = pending.shift()!;
      const name = row.job_name;
      try {
        if (row.status === 'missing') {
          const detail = await runnerFailureDetail(
            jobs.get(name)!,
            GITHUB_REPOSITORY,
            signal
          );
          if (detail) evidence.set(name, { detail });
        } else if (!rateLimited) {
          const job = jobs.get(name) ?? (await findJob(row));
          // Another worker can hit the rate limit during the lookup.
          if (rateLimited || job?.conclusion !== 'failure') continue;
          const raw = await api([
            `repos/${GITHUB_REPOSITORY}/actions/jobs/${job.id}/logs`,
            '--allow-escape-sequences',
          ]);
          evidence.set(name, extractEvidence(raw, row.project));
        }
      } catch (error) {
        const source =
          row.status === 'missing' ? 'Check annotations' : 'Job log';
        console.warn(
          `${source} unavailable for ${name} (${lookupFailureReason(error)}).`
        );
        // Annotation lookups send no token, so they continue after a rate limit.
        if (isRateLimited(error)) rateLimited = true;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(4, pending.length) }, worker)
  );
  return { jobs, evidence };
}

function isMuted(row: MatrixResult) {
  return (
    row.status === 'failure' &&
    (mutedFailures.has(row.project) || mutedFailures.has(row.job_name))
  );
}

function count(n: number, singular: string) {
  return `${n} ${singular}${n === 1 ? '' : 's'}`;
}

export async function formatFailureReport(
  combined: MatrixResult[],
  matrixOutcome?: string
) {
  const problems = combined
    .filter((row) => row.status !== 'success')
    .sort(
      (a, b) =>
        a.project.localeCompare(b.project) ||
        a.job_name.localeCompare(b.job_name)
    );
  const totalJobs = count(combined.length, 'job');
  const passed = combined.length - problems.length;
  if (!problems.length) {
    if (matrixOutcome && matrixOutcome !== 'success') {
      const outcome = matrixOutcome === 'failure' ? 'failed' : matrixOutcome;
      return {
        status: 'failure',
        slack_message: `⚠️ ${passed === 1 ? '' : 'All '}${count(passed, 'E2E job')} reported success. GitHub marked the matrix as ${outcome}.`,
        codeowners: '',
      };
    }
    return {
      status: 'success',
      slack_message: `✅ ${passed === 1 ? '' : 'All '}${totalJobs} passed.`,
      codeowners: '',
    };
  }

  const failures = problems.filter((row) => row.status === 'failure');
  const cancelled = problems.filter((row) => row.status === 'cancelled').length;
  const missing = problems.filter((row) => row.status === 'missing').length;
  const incomplete = cancelled > 0 || missing > 0;
  const outcomes = [`${passed} passed`];
  if (failures.length) outcomes.push(`${failures.length} failed`);
  if (cancelled) {
    outcomes.push(`${cancelled} ${cancelled === 1 ? 'was' : 'were'} cancelled`);
  }
  const breakdown = new Intl.ListFormat('en-US').format(outcomes);
  const scheduledJobs = count(combined.length, 'scheduled job');
  const headline = [
    incomplete ? '⚠️ Nightly incomplete.' : '❌',
    missing === combined.length
      ? `No results were available for ${scheduledJobs}.`
      : `Of ${incomplete ? scheduledJobs : totalJobs}, ${breakdown}.`,
  ];
  if (missing > 0 && missing < combined.length) {
    headline.push(
      `${count(missing, 'result')} ${missing === 1 ? 'is' : 'are'} missing.`
    );
  }
  if (failures.length > 1) {
    const projects = new Set(failures.map((row) => row.project));
    headline.push(`Failures affected ${count(projects.size, 'project')}.`);
  }
  if (matrixOutcome === 'success') {
    headline.push('GitHub marked the matrix as successful.');
  }

  const visible = problems.filter((row) => !isMuted(row));
  const muted = problems.length - visible.length;
  if (muted) {
    headline.push(
      `${count(muted, 'failure')} ${muted === 1 ? 'is' : 'are'} muted. See the workflow run for details.`
    );
  }
  const { jobs, evidence } = await getJobDetails(visible);
  function failurePriority(row: MatrixResult): number {
    if (row.status === 'failure') return 2;
    const conclusion = jobs.get(row.job_name)?.conclusion;
    return conclusion === 'failure' || conclusion === 'timed_out' ? 1 : 0;
  }

  // A timed-out job can appear cancelled. Alert the team that owns all the
  // incomplete results even when GitHub gives no reason.
  const incompleteOwners = new Set(
    visible
      .filter((row) => row.status !== 'failure')
      .map((row) => row.codeowners)
  );
  const owners = new Set<string>();
  for (const row of visible) {
    if (failurePriority(row) > 0 || incompleteOwners.size === 1) {
      owners.add(row.codeowners);
    }
  }
  const runUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  let message = headline.join(' ');

  visible.sort((a, b) => failurePriority(b) - failurePriority(a));
  for (const [index, row] of visible.entries()) {
    const name = row.job_name;
    const job = jobs.get(name);
    const failedStep = findFailedStep(job);
    const result = evidence.get(name);
    const label = slackText(
      `${row.project} (${row.os_name}/${row.package_manager}/${row.node_version})`
    );
    let entry = job ? `<${runUrl}/job/${job.id}|${label}>` : label;
    if (row.status === 'missing') entry += ' (result missing)';
    if (row.status === 'cancelled') entry += ' (cancelled)';

    if (result?.tasks?.length) {
      const label = result.tasks.length === 1 ? 'Failed task' : 'Failed tasks';
      entry += `\n  ${label} ${inlineCode(result.tasks.join(', '))}`;
    } else if (failedStep && !result?.detail) {
      entry += `\n  Failed step ${inlineCode(failedStep.name)}`;
    }
    if (result?.detail) entry += `\n  ${inlineCode(result.detail)}`;
    else if (row.status === 'missing' && job && !failedStep) {
      const conclusion = missingJobConclusions.get(job.conclusion);
      if (conclusion) entry += `\n  ${conclusion}`;
    }

    if (message.length + 2 + entry.length > slackSummaryBudget) {
      message += `\nSee the workflow run for ${count(visible.length - index, 'more job')}.`;
      break;
    }
    message += '\n\n' + entry;
  }
  return {
    status: 'failure',
    slack_message: message,
    codeowners: [...owners].join(','),
  };
}
