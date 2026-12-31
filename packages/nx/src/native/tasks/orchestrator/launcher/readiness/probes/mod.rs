use once_cell::sync::OnceCell;
use std::collections::HashMap;
use std::ffi::OsString;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use hickory_resolver::TokioResolver;
use hickory_resolver::config::LookupIpStrategy;
use reqwest::{Certificate, Client, ClientBuilder, Url};
use rustls::RootCertStore;
use rustls::pki_types::CertificateDer;
use rustls::pki_types::pem::PemObject;
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
use crate::native::pseudo_terminal::process_killer::kill_process_group_and_strays;
#[cfg(windows)]
use crate::native::pseudo_terminal::process_killer::kill_process_tree_internal;

const DEFAULT_INTERVAL: Duration = Duration::from_millis(250);
// Killed processes exit at once; past this, waiting for them would only hang
const REAP_MS: u64 = 1000;

/// Exactly one of `url`, `port` or `command` is set.
#[napi(object)]
pub struct ReadinessProbeConfig {
    pub url: Option<String>,
    pub port: Option<u32>,
    pub host: Option<String>,
    pub command: Option<String>,
    /// The whole environment of `command`. Without it the command inherits this process's.
    pub env: Option<HashMap<String, String>>,
    pub timeout: u32,
    pub interval: Option<u32>,
}

enum Probe {
    Url {
        url: Url,
        direct: bool,
        // Chosen on the first attempt, within the probe's deadline
        client: OnceCell<Client>,
    },
    Port {
        port: u16,
        host: PortHost,
    },
    Command {
        command: String,
        cwd: String,
        env: Option<HashMap<String, String>>,
    },
}

enum PortHost {
    Loopback,
    Ip(IpAddr),
    // Resolved in-process: getaddrinfo reads the environment while JS may write it
    Name(String, Box<TokioResolver>),
}

impl PortHost {
    fn parse(host: Option<&str>) -> anyhow::Result<Self> {
        Ok(match host {
            None => Self::Loopback,
            Some(host) => match unbracketed(host).parse::<IpAddr>() {
                Ok(ip) => Self::Ip(ip),
                Err(_) => Self::Name(host.to_string(), Box::new(system_resolver()?)),
            },
        })
    }
}

fn system_resolver() -> anyhow::Result<TokioResolver> {
    let mut builder = TokioResolver::builder_tokio()?;
    builder.options_mut().ip_strategy = LookupIpStrategy::Ipv4AndIpv6;
    Ok(builder.build())
}

impl Probe {
    fn from_config(
        config: &ReadinessProbeConfig,
        cwd: String,
        env: impl Fn(&str) -> Option<OsString>,
    ) -> anyhow::Result<Self> {
        match (&config.url, config.port, &config.command) {
            (Some(url), None, None) => {
                let url = connect_url(url)?;
                load_extra_roots(env("NODE_EXTRA_CA_CERTS"));
                Ok(Self::Url {
                    direct: no_proxy_matches(&no_proxy_env(&env), &url),
                    url,
                    client: OnceCell::new(),
                })
            }
            (None, Some(port), None) => Ok(Self::Port {
                port: u16::try_from(port)?,
                host: PortHost::parse(config.host.as_deref())?,
            }),
            (None, None, Some(command)) => Ok(Self::Command {
                command: command.clone(),
                cwd,
                env: config.env.clone(),
            }),
            _ => anyhow::bail!("A readiness probe needs exactly one of url, port or command"),
        }
    }

    // Each probe owns its cancellation: a dropped command probe would leave
    // its process tree running
    async fn run(&self, deadline: Instant, token: &CancellationToken) -> anyhow::Result<bool> {
        Ok(match self {
            Self::Url {
                url,
                direct,
                client,
            } => token
                .run_until_cancelled(async {
                    let client = match client.get() {
                        Some(client) => client,
                        None => {
                            let built = http_client(url, *direct, deadline).await?;
                            client.get_or_init(|| built)
                        }
                    };
                    anyhow::Ok(probe_url(client, url, deadline).await)
                })
                .await
                .transpose()?
                .unwrap_or(false),
            Self::Port { port, host } => token
                .run_until_cancelled(probe_port(*port, host, deadline))
                .await
                .unwrap_or(false),
            Self::Command { command, cwd, env } => {
                probe_command(command, cwd, env.as_ref(), deadline, token).await
            }
        })
    }
}

// The verifying clients are built once per process: loading the system
// certificate store takes about 100 ms. A loopback client never verifies, so
// it loads no store and is built per probe, pinned to the checked addresses
// so the request cannot go where a later resolution points. It skips proxies
// too, so the request cannot leave the machine
async fn http_client(url: &Url, direct: bool, deadline: Instant) -> anyhow::Result<Client> {
    static VERIFYING: OnceCell<Client> = OnceCell::new();
    static VERIFYING_DIRECT: OnceCell<Client> = OnceCell::new();
    Ok(match loopback_addrs(url, deadline).await {
        Some(addrs) => {
            build_http_client(Route::Loopback(url.host_str().unwrap_or_default(), &addrs))?
        }
        None if direct => verifying_client(&VERIFYING_DIRECT, Route::Direct).await?,
        None => verifying_client(&VERIFYING, Route::FromEnv).await?,
    })
}

// Off the runtime's thread, which runs the orchestrator too
async fn verifying_client(
    client: &'static OnceCell<Client>,
    route: Route<'static>,
) -> anyhow::Result<Client> {
    if let Some(client) = client.get() {
        return Ok(client.clone());
    }
    let built = tokio::task::spawn_blocking(move || build_http_client(route)).await??;
    Ok(client.get_or_init(|| built).clone())
}

// The order reqwest reads them in
fn no_proxy_env(env: &impl Fn(&str) -> Option<OsString>) -> String {
    let read = |name| env(name).and_then(|value| value.into_string().ok());
    read("NO_PROXY")
        .or_else(|| read("no_proxy"))
        .unwrap_or_default()
}

// reqwest's own NO_PROXY match misses `*.domain`, `host:port` and `*` for an IP
// address. CIDR ranges are left to it
fn no_proxy_matches(no_proxy: &str, url: &Url) -> bool {
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        return false;
    };
    let ip = unbracketed(host).parse::<IpAddr>().ok();
    no_proxy.split(',').map(str::trim).any(|entry| {
        let (pattern, entry_port) = split_port(entry);
        if entry_port.is_some_and(|entry_port| entry_port != port) {
            return false;
        }
        if pattern == "*" {
            return true;
        }
        match ip {
            Some(ip) => unbracketed(pattern)
                .parse::<IpAddr>()
                .is_ok_and(|entry_ip| entry_ip == ip),
            None => match pattern.strip_prefix("*.") {
                Some(domain) => is_subdomain(host, domain),
                None => {
                    let domain = pattern.strip_prefix('.').unwrap_or(pattern);
                    host.eq_ignore_ascii_case(domain) || is_subdomain(host, domain)
                }
            },
        }
    })
}

// An unbracketed IPv6 address has no port: its last group would read as one
fn split_port(entry: &str) -> (&str, Option<u16>) {
    match entry.rsplit_once(':') {
        Some((host, port)) if host.starts_with('[') || !host.contains(':') => match port.parse() {
            Ok(port) => (host, Some(port)),
            Err(_) => (entry, None),
        },
        _ => (entry, None),
    }
}

fn is_subdomain(host: &str, domain: &str) -> bool {
    let (host, domain) = (host.to_ascii_lowercase(), domain.to_ascii_lowercase());
    !domain.is_empty()
        && host
            .strip_suffix(&domain)
            .is_some_and(|rest| rest.ends_with('.'))
}

// An IP literal is loopback by its value. Only `localhost` and `*.localhost`
// names are resolved, in-process and without a DNS query (RFC 6761), and count
// when every address is loopback: a hosts file can point such a name
// anywhere. Any other name gets the verifying client without a lookup or a
// resolver, so a proxied request never waits on local DNS and a literal needs
// no DNS configuration at all.
async fn loopback_addrs(url: &Url, deadline: Instant) -> Option<Vec<IpAddr>> {
    let host = unbracketed(url.host_str()?);
    if let Ok(ip) = host.parse::<IpAddr>() {
        return ip_is_loopback(ip).then(|| vec![ip]);
    }
    let name = host.trim_end_matches('.');
    if name != "localhost" && !name.ends_with(".localhost") {
        return None;
    }
    let resolver = system_resolver().ok()?;
    let lookup = tokio::time::timeout_at(deadline.into(), resolver.lookup_ip(host))
        .await
        .ok()?
        .ok()?;
    let addrs: Vec<IpAddr> = lookup.iter().collect();
    (!addrs.is_empty() && addrs.iter().all(|ip| ip_is_loopback(*ip))).then_some(addrs)
}

fn ip_is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback(),
        IpAddr::V6(ip) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

#[cfg(test)]
static SETUP_DELAY_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

enum Route<'a> {
    // Through the proxy the environment configures, if any
    FromEnv,
    Direct,
    Loopback(&'a str, &'a [IpAddr]),
}

fn build_http_client(route: Route) -> reqwest::Result<Client> {
    #[cfg(test)]
    std::thread::sleep(Duration::from_millis(
        SETUP_DELAY_MS.load(std::sync::atomic::Ordering::Relaxed),
    ));
    let builder = Client::builder()
        // A redirect already proves the server is up, and following it would
        // let the server pick the next request's destination
        .redirect(reqwest::redirect::Policy::none());
    match route {
        Route::Loopback(host, addrs) => {
            // Port 0: the url's own port applies
            let pinned: Vec<SocketAddr> = addrs.iter().map(|ip| SocketAddr::new(*ip, 0)).collect();
            builder
                .danger_accept_invalid_certs(true)
                .tls_built_in_root_certs(false)
                .no_proxy()
                .resolve_to_addrs(host, &pinned)
        }
        Route::Direct => with_extra_roots(builder)?.no_proxy(),
        Route::FromEnv => with_extra_roots(builder)?,
    }
    .build()
}

// Node reads NODE_EXTRA_CA_CERTS once per process too
static EXTRA_ROOTS: OnceCell<Vec<CertificateDer<'static>>> = OnceCell::new();

fn with_extra_roots(builder: ClientBuilder) -> reqwest::Result<ClientBuilder> {
    EXTRA_ROOTS
        .get()
        .into_iter()
        .flatten()
        .try_fold(builder, |builder, der| {
            Ok(builder.add_root_certificate(Certificate::from_der(der)?))
        })
}

fn load_extra_roots(path: Option<OsString>) {
    EXTRA_ROOTS.get_or_init(|| {
        path.map(|path| extra_roots(Path::new(&path)))
            .unwrap_or_default()
    });
}

// A malformed PEM section ends the file. A certificate rustls cannot use is
// skipped, so the roots after it still count
fn extra_roots(path: &Path) -> Vec<CertificateDer<'static>> {
    let Ok(pem) = std::fs::read(path) else {
        return Vec::new();
    };
    // reqwest runs the same check when it builds the client, and one
    // rejected certificate fails the whole build
    let mut store = RootCertStore::empty();
    CertificateDer::pem_slice_iter(&pem)
        .map_while(Result::ok)
        .filter(|der| store.add(der.clone()).is_ok())
        .collect()
}

/// Retries a probe until it passes, the timeout elapses or `cancel` is called.
/// A failing attempt is never an error.
#[napi]
pub struct ReadinessProbe {
    probe: Probe,
    timeout: Duration,
    interval: Duration,
    token: CancellationToken,
}

impl ReadinessProbe {
    /// Reads the process env through `env`
    pub fn with_env(
        config: ReadinessProbeConfig,
        cwd: String,
        env: impl Fn(&str) -> Option<OsString>,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            probe: Probe::from_config(&config, cwd, env)?,
            timeout: Duration::from_millis(config.timeout.into()),
            interval: config
                .interval
                .map_or(DEFAULT_INTERVAL, |ms| Duration::from_millis(ms.into())),
            token: CancellationToken::new(),
        })
    }
}

#[napi]
impl ReadinessProbe {
    #[napi(constructor)]
    pub fn new(config: ReadinessProbeConfig, cwd: String) -> anyhow::Result<Self> {
        // On the JS thread, which a `process.env` write cannot race
        Self::with_env(config, cwd, |name| std::env::var_os(name))
    }

    /// False once the timeout elapses or `cancel` is called.
    #[napi]
    pub async fn wait(&self) -> anyhow::Result<bool> {
        let deadline = Instant::now() + self.timeout;
        while !self.token.is_cancelled() && Instant::now() < deadline {
            if self.probe.run(deadline, &self.token).await? {
                return Ok(true);
            }
            tokio::select! {
                _ = self.token.cancelled() => break,
                _ = tokio::time::sleep(self.interval.min(deadline.saturating_duration_since(Instant::now()))) => {}
            }
        }
        Ok(false)
    }

    #[napi]
    pub fn cancel(&self) {
        self.token.cancel();
    }
}

// Ready on a final status from 200 to 403: an auth challenge or a forbidden
// root still means the server is up. A static server may only answer at /index.html.
async fn probe_url(client: &Client, url: &Url, deadline: Instant) -> bool {
    let Some(status) = request(client, url.clone(), deadline).await else {
        return false;
    };
    if status == 404 && url.path() == "/" {
        let mut index = url.clone();
        index.set_path("/index.html");
        return request(client, index, deadline)
            .await
            .is_some_and(ready_status);
    }
    ready_status(status)
}

fn ready_status(status: u16) -> bool {
    (200..=403).contains(&status)
}

async fn request(client: &Client, url: Url, deadline: Instant) -> Option<u16> {
    client
        .get(url)
        .timeout(deadline.saturating_duration_since(Instant::now()))
        .send()
        .await
        .ok()
        .map(|response| response.status().as_u16())
}

// Without a host, whichever loopback address accepts first wins: a server
// bound to only one of them is still ready.
async fn probe_port(port: u16, host: &PortHost, deadline: Instant) -> bool {
    match host {
        PortHost::Loopback => {
            let v4 = connects(Ipv4Addr::LOCALHOST.into(), port, deadline);
            let v6 = connects(Ipv6Addr::LOCALHOST.into(), port, deadline);
            tokio::pin!(v4, v6);
            tokio::select! {
                ok = &mut v4 => ok || v6.await,
                ok = &mut v6 => ok || v4.await,
            }
        }
        PortHost::Ip(ip) => connects(*ip, port, deadline).await,
        PortHost::Name(name, resolver) => {
            let Ok(Ok(lookup)) =
                tokio::time::timeout_at(deadline.into(), resolver.lookup_ip(name.as_str())).await
            else {
                return false;
            };
            for ip in lookup {
                if connects(ip, port, deadline).await {
                    return true;
                }
            }
            false
        }
    }
}

async fn connects(ip: IpAddr, port: u16, deadline: Instant) -> bool {
    tokio::time::timeout_at(
        deadline.into(),
        TcpStream::connect((connect_destination(ip), port)),
    )
    .await
    .is_ok_and(|result| result.is_ok())
}

// A wildcard means loopback of its own family, as on Linux and macOS and in
// Node on Windows. Windows itself rejects it as a destination.
fn connect_destination(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V4(v4) if v4.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
        IpAddr::V6(v6) if v6.is_unspecified() => Ipv6Addr::LOCALHOST.into(),
        _ => ip,
    }
}

// Rewriting the host, not only the connection, gives a wildcard url the
// loopback client
fn connect_url(url: &str) -> anyhow::Result<Url> {
    let mut url = Url::parse(url)?;
    if let Some(Ok(ip)) = url
        .host_str()
        .map(|host| unbracketed(host).parse::<IpAddr>())
    {
        url.set_ip_host(connect_destination(ip))
            .map_err(|()| anyhow::anyhow!("Cannot set the host of {url}"))?;
    }
    Ok(url)
}

fn unbracketed(host: &str) -> &str {
    host.trim_start_matches('[').trim_end_matches(']')
}

// On overrun or cancel the command's group is killed, then each process under
// the shell that left the group. The shell's own kill leaves both running.
async fn probe_command(
    command: &str,
    cwd: &str,
    env: Option<&HashMap<String, String>>,
    deadline: Instant,
    token: &CancellationToken,
) -> bool {
    let mut cmd = if cfg!(windows) {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/s", "/c"]);
        // Appended as written, the way Node's `shell: true` does: `/s` strips
        // the outer quotes, and regular arg quoting would escape every inner
        // `"` as `\"`, which cmd.exe hands on to the program
        #[cfg(windows)]
        cmd.raw_arg(format!("\"{command}\""));
        cmd
    } else {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", command]);
        // Its own group: a group kill also reaches a child forked mid-kill,
        // which a walk of the tree misses. A signal sent to nx's group misses it,
        // so one nx does not handle, such as SIGKILL, leaves the command running
        #[cfg(unix)]
        cmd.process_group(0);
        cmd
    };
    if let Some(env) = env {
        cmd.env_clear().envs(env);
    }
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let exited = tokio::select! {
        status = child.wait() => Some(status.is_ok_and(|status| status.success())),
        _ = tokio::time::sleep_until(deadline.into()) => None,
        _ = token.cancelled() => None,
    };
    if let Some(ready) = exited {
        return ready;
    }
    if let Some(pid) = child.id() {
        // Killing blocks. The shell stays unreaped until the wait below, so its
        // pid, which is the group's id, cannot be reused before then
        let _ = tokio::task::spawn_blocking(move || kill_command(pid as i32)).await;
    }
    // The kill can fail; the shell itself must still die or the wait below
    // never returns
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(REAP_MS), child.wait()).await;
    false
}

#[cfg(unix)]
fn kill_command(shell_pid: i32) {
    kill_process_group_and_strays(shell_pid, Instant::now() + Duration::from_millis(REAP_MS));
}

#[cfg(windows)]
fn kill_command(shell_pid: i32) {
    kill_process_tree_internal(shell_pid, Some("SIGKILL"));
}

#[cfg(test)]
mod tests;
