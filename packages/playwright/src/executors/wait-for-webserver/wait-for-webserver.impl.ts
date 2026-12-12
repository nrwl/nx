import { getReadyUrl, type ExecutorContext } from '@nx/devkit/executors';
import { logger } from '@nx/devkit/utils';
import { HttpsProxyAgent } from 'https-proxy-agent';
import * as http from 'node:http';
import * as https from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { installedPlaywrightVersion } from '../../utils/installed-playwright';
import { installedPlaywrightReadsNpmConfigProxy } from '../../utils/npm-config-proxy';
import { installedPlaywrightSkipsProxiedTls } from '../../utils/proxied-tls-verification';
import {
  resolveProxyForUrl,
  withoutCredentials,
  type ProxyResolution,
} from './proxy';
import type { Schema } from './schema';

const DEFAULT_TIMEOUT = 60_000;
// Retry cadence mirrors Playwright's web server readiness loop: a short ramp
// up front, then a steady interval.
const RETRY_SCHEDULE = [100, 250, 500];
const FALLBACK_RETRY_DELAY = 1_000;

type Server = Schema['servers'][number];
// A probe resolves to `null` when the server is ready, or to a short
// description of why it is not, which is surfaced when the wait times out.
type ProbeFailure = string | null;
// A probe the deadline cut short before it could learn anything observed
// nothing, so it must not replace what the previous probe saw.
const NO_OBSERVATION = 'the deadline passed before the server responded';

export async function waitForWebserverExecutor(
  options: Schema,
  context: ExecutorContext
): Promise<{ success: boolean }> {
  const servers = withReadyUrl(options.servers ?? []);
  if (servers.length === 0) {
    logger.error(
      '@nx/playwright:wait-for-webserver requires at least one server to wait for.'
    );
    return { success: false };
  }
  const playwright = installedPlaywrightVersion(
    playwrightRequirePaths(context)
  );
  const skipProxiedTls = installedPlaywrightSkipsProxiedTls(playwright);
  const npmConfigProxy = installedPlaywrightReadsNpmConfigProxy(playwright);
  const problem = servers
    .map((server) => findServerProblem(server, npmConfigProxy))
    .find(Boolean);
  if (problem) {
    logger.error(`@nx/playwright:wait-for-webserver ${problem}`);
    return { success: false };
  }

  try {
    await Promise.all(
      servers.map((server) =>
        // A zero timeout means "unset" rather than "give up immediately", which
        // is how Playwright reads it (`this._options.timeout || 60 * 1e3`).
        waitForServer(
          server,
          options.timeout || server.timeout || DEFAULT_TIMEOUT,
          skipProxiedTls,
          npmConfigProxy
        )
      )
    );
    return { success: true };
  } catch (e) {
    logger.error(
      `@nx/playwright:wait-for-webserver ${
        e instanceof Error ? e.message : String(e)
      }`
    );
    return { success: false };
  }
}

export default waitForWebserverExecutor;

// The address the server task reported when it signaled readiness. It names no
// server, so it only moves the url of a gate waiting for exactly one.
function withReadyUrl(servers: Server[]): Server[] {
  const readyUrl = process.env.NX_READY_URL;
  if (!readyUrl || servers.length !== 1 || servers[0].port != null) {
    return servers;
  }
  return [{ ...servers[0], url: getReadyUrl(servers[0].url) }];
}

// A malformed URL, an out-of-range port and a proxy that cannot be used are all
// inputs that can never become valid, so they are rejected up front instead of
// being retried until the timeout and reported as a slow server. An unusable
// port is also the only input that makes `connect` throw synchronously, which
// no probe could turn into a failure.
function findServerProblem(
  server: Server,
  npmConfigProxy: boolean
): string | undefined {
  if (server.port == null && !server.url) {
    return 'requires each server to define a "port" or a "url".';
  }
  if (server.port != null && !isValidPort(server.port)) {
    return `received an invalid "port": ${server.port}.`;
  }
  if (server.url) {
    let url: URL;
    try {
      url = new URL(server.url);
    } catch {
      return `received an invalid "url": ${withoutCredentials(server.url)}.`;
    }
    // Only the address the wait starts from is checked here. A redirect can
    // cross to a protocol with its own proxy variable, which the probe reports
    // when it gets there.
    const resolution = resolveProxyForUrl(url, process.env, npmConfigProxy);
    if (resolution.kind === 'unusable') {
      return `${unusableProxyProblem(resolution)}.`;
    }
  }
}

// Left unpunctuated because a probe failure is also quoted mid-sentence when
// the wait times out.
function unusableProxyProblem(
  resolution: Extract<ProxyResolution, { kind: 'unusable' }>
): string {
  return `cannot use the proxy configured in ${resolution.variable}: ${resolution.value} ${resolution.reason}`;
}

// 0 is not a connectable port, so it is rejected rather than probed.
function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// The directories the task's Playwright install resolves from: the project
// root, where `playwright test` runs, then the workspace root.
function playwrightRequirePaths(context: ExecutorContext): string[] {
  if (context.root == null) {
    return [];
  }
  const projectRoot =
    context.projectName != null
      ? context.projectsConfigurations?.projects?.[context.projectName]?.root
      : undefined;
  return projectRoot != null
    ? [join(context.root, projectRoot), context.root]
    : [context.root];
}

async function waitForServer(
  server: Server,
  timeout: number,
  skipProxiedTls: boolean,
  npmConfigProxy: boolean
): Promise<void> {
  // Named the way it is probed: a port wins over a url when both are set.
  const label =
    server.port != null
      ? `port ${server.port}`
      : redactedHref(serverUrl(server));
  const deadline = Date.now() + timeout;
  const schedule = [...RETRY_SCHEDULE];
  let lastObserved: string | undefined;

  while (true) {
    const failure = await probeServer(
      server,
      deadline,
      skipProxiedTls,
      npmConfigProxy
    );
    if (failure === null) {
      return;
    }
    if (failure !== NO_OBSERVATION) {
      lastObserved = failure;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeout}ms waiting for the E2E web server at ${label} to be ready. Last observation: ${
          lastObserved ?? failure
        }. If the server now listens at a different address, run "nx reset" so the gate is re-inferred from the Playwright config. If a configuration-scoped env file (".env.<target>.<configuration>") sets the address, the gate is inferred without it; set "waitForWebServer" to false on @nx/playwright/plugin instead.`
      );
    }
    const delay = schedule.shift() ?? FALLBACK_RETRY_DELAY;
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
  }
}

// Probe the way Playwright does: connect to the port on both loopback
// addresses, or poll the URL for a status from 200 to 403, through whatever
// proxy the environment configures for it. A port is always probed directly,
// because Playwright checks one with a raw socket too.
function probeServer(
  server: Server,
  deadline: number,
  skipProxiedTls: boolean,
  npmConfigProxy: boolean
): Promise<ProbeFailure> {
  return server.port != null
    ? probePort(server.port, deadline)
    : probeUrl(
        serverUrl(server),
        server.ignoreHTTPSErrors ?? false,
        deadline,
        skipProxiedTls,
        npmConfigProxy
      );
}

// findServerProblem rejects a server with neither a port nor a url.
function serverUrl(server: Server): string {
  if (!server.url) {
    throw new Error('requires each server to define a "port" or a "url".');
  }
  return server.url;
}

function probePort(port: number, deadline: number): Promise<ProbeFailure> {
  // Silence for the retry-delay window is the probe's observation; clamp it so
  // a connect that hangs (e.g. a firewalled port) cannot run past the
  // readiness deadline. Floored at 1ms because setTimeout(0) disables the
  // socket's idle timeout instead.
  const timeout = Math.max(
    1,
    Math.min(FALLBACK_RETRY_DELAY, deadline - Date.now())
  );
  const canConnect = (host: string) =>
    new Promise<ProbeFailure>((resolve) => {
      const address = host.includes(':')
        ? `[${host}]:${port}`
        : `${host}:${port}`;
      const socket = connect({ port, host });
      const settle = (failure: ProbeFailure) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(failure);
      };
      socket.setTimeout(timeout);
      socket.once('connect', () => settle(null));
      socket.once('timeout', () => settle(`${address} timed out`));
      socket.once('error', (error: NodeJS.ErrnoException) =>
        settle(`${address} ${error.code ?? error.message}`)
      );
    });

  return new Promise<ProbeFailure>((resolve) => {
    const failures: string[] = [];
    let pending = 2;
    const onResult = (failure: ProbeFailure) => {
      if (failure === null) {
        resolve(null);
      } else {
        failures.push(failure);
        if (--pending === 0) {
          resolve(failures.join('; '));
        }
      }
    };
    void canConnect('127.0.0.1').then(onResult);
    void canConnect('::1').then(onResult);
  });
}

async function probeUrl(
  url: string,
  ignoreHTTPSErrors: boolean,
  deadline: number,
  skipProxiedTls: boolean,
  npmConfigProxy: boolean
): Promise<ProbeFailure> {
  // Validated before any server is probed, so this cannot throw.
  const parsedUrl = new URL(url);

  let response = await requestStatus(
    parsedUrl,
    ignoreHTTPSErrors,
    deadline,
    skipProxiedTls,
    npmConfigProxy
  );
  if (response.status === 404 && parsedUrl.pathname === '/') {
    const indexUrl = new URL(parsedUrl);
    indexUrl.pathname = '/index.html';
    response = await requestStatus(
      indexUrl,
      ignoreHTTPSErrors,
      deadline,
      skipProxiedTls,
      npmConfigProxy
    );
  }
  if (response.status >= 200 && response.status < 404) {
    return null;
  }
  return (
    response.failure ??
    `${redactedHref(response.href)} responded with status ${
      response.status
    }${viaProxy(response.via)}`
  );
}

// The one place the phrase is written, so a failure the probe words and one the
// request words cannot drift apart.
function viaProxy(via: string | undefined): string {
  return via ? ` via the proxy at ${via}` : '';
}

// Probe failures reach the task log, so a URL's credentials come off before it
// enters one. Callers only pass URLs that already round-tripped through `URL`.
function redactedHref(href: string): string {
  const url = new URL(href);
  if (!url.username && !url.password) {
    return href;
  }
  url.username = '***';
  url.password = '';
  return url.href;
}

interface UrlResponse {
  // The URL that produced the response, which is the redirect destination when
  // the chain was followed.
  href: string;
  status: number;
  failure?: string;
  // The proxy the status came back through, if any.
  via?: string;
}

function requestStatus(
  url: URL,
  ignoreHTTPSErrors: boolean,
  deadline: number,
  skipProxiedTls: boolean,
  npmConfigProxy: boolean,
  redirects = 0
): Promise<UrlResponse> {
  // A chain that ran out of budget still told us the server is answering, so it
  // is a real observation rather than silence, whether the budget ran out
  // between hops or inside the last one.
  const redirectFailure =
    redirects > 0
      ? `${redactedHref(url.href)} redirected ${redirects} times without resolving`
      : undefined;
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return Promise.resolve({
      href: url.href,
      status: 0,
      failure: redirectFailure ?? NO_OBSERVATION,
    });
  }

  // Resolved per URL rather than once per probe so a redirect that changes
  // protocol re-selects the way Playwright's own recursion does.
  const resolution = resolveProxyForUrl(url, process.env, npmConfigProxy);
  if (resolution.kind === 'unusable') {
    return Promise.resolve({
      href: url.href,
      status: 0,
      failure: `${redactedHref(url.href)} ${unusableProxyProblem(resolution)}`,
    });
  }

  const via = resolution.kind === 'proxy' ? resolution.proxy.host : undefined;
  const describe = (detail: string) =>
    `${redactedHref(url.href)} ${detail}${viaProxy(via)}`;

  return new Promise((resolve) => {
    const requestOptions: https.RequestOptions = {
      method: 'GET',
      headers: { Accept: '*/*' },
      rejectUnauthorized: !ignoreHTTPSErrors,
    };

    let request: http.ClientRequest | undefined;
    let settled = false;
    // Until the agent finishes `CONNECT` the request holds no socket, so
    // destroying it cannot reach the connection to the proxy. Aborting is what
    // closes that leg; without it a proxy that never answers leaves a live
    // socket nothing else can reach.
    const connecting = new AbortController();
    // Declared ahead of the settle it is cleared by, which the timer's own
    // callback in turn calls.
    let budget: NodeJS.Timeout;
    const settle = (response: UrlResponse | Promise<UrlResponse>) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(budget);
      request?.destroy();
      connecting.abort();
      resolve(response);
    };

    // The rest of the readiness budget bounds the request in wall-clock time. A
    // request arms its own idle timeout only once it holds a socket, and one
    // waiting on a proxy that accepted the connection but never answered
    // `CONNECT` never gets that far. Unreferenced because it is a bound rather
    // than work of its own: it still fires while a request is in flight, and
    // cannot hold the process open once nothing else does.
    budget = setTimeout(() => {
      // Silence for the window the port probe allows is an observation of the
      // server. A request cut off with less budget than that only means the
      // deadline arrived mid-flight, and must not displace what an earlier
      // probe saw.
      settle({
        href: url.href,
        status: 0,
        failure:
          redirectFailure ??
          (remaining >= FALLBACK_RETRY_DELAY
            ? describe('did not respond')
            : NO_OBSERVATION),
      });
    }, remaining).unref();

    const onResponse = (response: http.IncomingMessage) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      response.resume();
      // Follow redirects like Playwright and evaluate the final
      // destination, so a redirect to an unavailable page is not read as
      // ready. The readiness deadline bounds the chain instead of a hop
      // count, which would fail a long chain Playwright follows to a
      // ready server. Treat a malformed chain as not ready.
      if (status >= 300 && status < 400 && location) {
        let redirectUrl: URL;
        try {
          redirectUrl = new URL(location, url);
        } catch {
          settle({
            href: url.href,
            status: 0,
            // Node's header parser passes tab and the C1 controls through, and
            // the value reaches a terminal from here. Unparseable for URL, so
            // credentials come off with the string-based treatment.
            failure: describe(
              `redirected to an invalid location "${withoutCredentials(
                location.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
              )}"`
            ),
          });
          return;
        }
        if (
          redirectUrl.protocol !== 'http:' &&
          redirectUrl.protocol !== 'https:'
        ) {
          // Classified like an unparseable location rather than followed into
          // `http.request`, which would throw synchronously and fail the wait
          // outright. A boot-time redirect can still settle into a ready
          // server within the budget.
          settle({
            href: url.href,
            status: 0,
            failure: describe(
              `redirected to "${redactedHref(
                redirectUrl.href
              )}", which is not an http or https url`
            ),
          });
          return;
        }
        settle(
          requestStatus(
            redirectUrl,
            ignoreHTTPSErrors,
            deadline,
            skipProxiedTls,
            npmConfigProxy,
            redirects + 1
          )
        );
        return;
      }
      settle({ href: url.href, via, status });
    };

    switch (resolution.kind) {
      case 'direct':
        // `localhost` can resolve to ::1 first while the server listens on
        // 127.0.0.1 only; Happy Eyeballs tries both families the way
        // Playwright's probe agent does, on every Node line regardless of the
        // process-wide default.
        // The cast is needed because @types/node's RequestOptions omits the
        // option; Node forwards request options to socket.connect, which
        // honors it.
        request = (url.protocol === 'https:' ? https : http).request(
          url,
          {
            ...requestOptions,
            autoSelectFamily: true,
          } as https.RequestOptions,
          onResponse
        );
        break;
      case 'proxy':
        request = proxiedRequest(
          url,
          resolution.proxy,
          requestOptions,
          skipProxiedTls,
          connecting.signal,
          onResponse
        );
        break;
      default: {
        // Both kinds that reach here route the request somewhere; a new one has
        // to say where.
        const unhandled: never = resolution;
        throw new Error(
          `Unhandled proxy resolution ${JSON.stringify(unhandled)}`
        );
      }
    }

    // Not `once`: aborting the connection raises a second error on a request
    // that has already been settled, and an emitter left without a listener
    // would throw it at the process.
    request.on('error', (error: NodeJS.ErrnoException) => {
      const detail = error.code ?? error.message;
      settle({
        href: url.href,
        status: 0,
        failure: describe(
          redirects > 0 ? `${detail} after ${redirects} redirects` : detail
        ),
      });
    });
    request.end();
  });
}

// An http target is named in the request line and the request itself goes to
// the proxy, which is what Playwright does. An https target cannot be named
// that way, so the agent opens a tunnel with `CONNECT` and TLS runs over it.
// Proxy credentials travel differently on the two routes, on the URL for the
// first and as `Proxy-Authorization` for the second, and both match Playwright.
function proxiedRequest(
  url: URL,
  proxy: URL,
  options: https.RequestOptions,
  skipProxiedTls: boolean,
  signal: AbortSignal,
  onResponse: (response: http.IncomingMessage) => void
): http.ClientRequest {
  if (url.protocol === 'https:') {
    const agent = new HttpsProxyAgent(proxy);
    // The agent dials the proxy itself, so this is the only handle on that
    // connection. A signal in the request options does not reach it.
    agent.connectOpts.signal = signal;
    return https.request(
      url,
      {
        ...options,
        // Playwright before 1.59.0 never verifies the origin certificate on
        // this route, whatever the caller asked for.
        // TODO(v25): drop once minSupportedPlaywrightVersion reaches 1.59.0 (NXC-5153).
        ...(skipProxiedTls ? { rejectUnauthorized: false } : {}),
        agent,
      },
      onResponse
    );
  }
  // Playwright's Happy Eyeballs agent also dials the proxy on this route (its
  // CONNECT route above drops it, so that one stays default). Same cast as the
  // direct probe: @types/node's RequestOptions omits the option.
  return (proxy.protocol === 'https:' ? https : http).request(
    proxy,
    {
      ...options,
      path: url.href,
      autoSelectFamily: true,
    } as https.RequestOptions,
    onResponse
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
