use super::*;
use std::net::TcpListener;

fn probe(config: ReadinessProbeConfig) -> ReadinessProbe {
    ReadinessProbe::new(config, std::env::temp_dir().to_string_lossy().to_string()).unwrap()
}

fn port_config(port: u16, host: Option<&str>, timeout: u32) -> ReadinessProbeConfig {
    ReadinessProbeConfig {
        url: None,
        port: Some(port.into()),
        host: host.map(String::from),
        command: None,
        timeout,
        env: None,
        interval: None,
    }
}

#[tokio::test]
async fn only_loopback_literals_and_localhost_names_on_loopback_are_loopback() {
    let deadline = Instant::now() + Duration::from_secs(10);
    for url in [
        "https://localhost:4200/",
        "https://localhost./",
        "https://app.localhost/",
        "https://127.0.0.1:4200/",
        "https://127.1.2.3/",
        "https://[::1]:4200/",
        "https://[::ffff:127.0.0.1]/",
    ] {
        let found = loopback_addrs(&Url::parse(url).unwrap(), deadline).await;
        assert!(
            found
                .as_ref()
                .is_some_and(|a| !a.is_empty() && a.iter().all(|ip| ip_is_loopback(*ip))),
            "{url}: {found:?}"
        );
    }
    for url in [
        "https://health.example.com/status",
        "https://app.localhost.invalid/",
        "https://127.0.0.1.nip.io/",
        "https://10.0.0.1/",
        "https://[::ffff:10.0.0.1]/",
    ] {
        assert!(
            loopback_addrs(&Url::parse(url).unwrap(), deadline)
                .await
                .is_none(),
            "{url}"
        );
    }
}

#[tokio::test]
async fn url_localhost_name_connects_to_the_pinned_loopback_address() {
    // Nothing resolves `app.localhost` for the connection: the client is
    // pinned to the checked loopback address under the url's own port
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            // Read the request head before answering
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while std::io::Read::read(&mut stream, &mut byte).is_ok_and(|n| n == 1) {
                request.push(byte[0]);
                if request.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            let _ = std::io::Write::write_all(
                &mut stream,
                b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
            );
        }
    });
    let config = ReadinessProbeConfig {
        url: Some(format!("http://app.localhost:{port}/")),
        port: None,
        host: None,
        command: None,
        timeout: 2000,
        env: None,
        interval: None,
    };
    let started = Instant::now();
    assert!(probe(config).wait().await.unwrap());
    assert!(
        started.elapsed() < Duration::from_millis(1500),
        "{:?}",
        started.elapsed()
    );
}

#[test]
fn rejects_a_config_without_exactly_one_probe() {
    assert!(ReadinessProbe::new(port_config(1, None, 1), String::new()).is_ok());
    let mut both = port_config(1, None, 1);
    both.command = Some("true".into());
    assert!(ReadinessProbe::new(both, String::new()).is_err());
    let mut none = port_config(1, None, 1);
    none.port = None;
    assert!(ReadinessProbe::new(none, String::new()).is_err());
}

#[tokio::test]
async fn port_without_host_accepts_either_loopback() {
    // Some CI kernels have no IPv6 loopback
    let listener = match TcpListener::bind("[::1]:0") {
        Ok(listener) => listener,
        Err(e) if e.kind() == std::io::ErrorKind::AddrNotAvailable => return,
        Err(e) => panic!("{e}"),
    };
    let port = listener.local_addr().unwrap().port();
    assert!(probe(port_config(port, None, 2000)).wait().await.unwrap());
    assert!(
        !probe(port_config(port, Some("127.0.0.1"), 300))
            .wait()
            .await
            .unwrap()
    );
    assert!(
        !probe(port_config(port, Some("0.0.0.0"), 300))
            .wait()
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn port_resolves_a_host_name() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(
        probe(port_config(port, Some("localhost"), 2000))
            .wait()
            .await
            .unwrap()
    );
}

#[test]
fn a_wildcard_connects_to_loopback_of_the_same_family() {
    // Linux and macOS remap a wildcard destination themselves, so only
    // the mapping shows the Windows behavior
    for (host, destination) in [
        ("0.0.0.0", "127.0.0.1"),
        ("::", "::1"),
        ("::ffff:0.0.0.0", "127.0.0.1"),
        ("::ffff:127.0.0.1", "::ffff:127.0.0.1"),
        ("10.0.0.1", "10.0.0.1"),
        ("fd00::1", "fd00::1"),
    ] {
        assert_eq!(
            connect_destination(host.parse().unwrap()),
            destination.parse::<IpAddr>().unwrap(),
            "{host}"
        );
    }
    for (url, requested) in [
        ("https://0.0.0.0:4200/a?b", "https://127.0.0.1:4200/a?b"),
        ("http://[::]:4200/", "http://[::1]:4200/"),
        (
            "http://[::ffff:7f00:1]:4200/",
            "http://[::ffff:7f00:1]:4200/",
        ),
        ("http://localhost:4200/", "http://localhost:4200/"),
    ] {
        let config = ReadinessProbeConfig {
            url: Some(url.into()),
            port: None,
            host: None,
            command: None,
            timeout: 1,
            env: None,
            interval: None,
        };
        let Probe::Url { url: built, .. } =
            Probe::from_config(&config, String::new(), |_| None).unwrap()
        else {
            panic!("{url}");
        };
        assert_eq!(built.as_str(), requested);
    }
}

#[test]
fn port_host_may_be_a_bracketed_ipv6_address() {
    let config = port_config(4200, Some("[::1]"), 1);
    assert!(matches!(
        Probe::from_config(&config, String::new(), |_| None).unwrap(),
        Probe::Port { host: PortHost::Ip(ip), .. } if ip == Ipv6Addr::LOCALHOST
    ));
}

#[cfg(not(windows))]
#[tokio::test]
async fn command_attempt_may_use_the_whole_remaining_timeout() {
    let config = ReadinessProbeConfig {
        url: None,
        port: None,
        host: None,
        command: Some("sleep 1.2".into()),
        timeout: 3000,
        env: None,
        interval: Some(50),
    };
    assert!(probe(config).wait().await.unwrap());
}

// Regular arg quoting would hand cmd.exe `\"a\"`, so the comparison fails
#[cfg(windows)]
#[tokio::test]
async fn command_reaches_cmd_with_its_inner_quotes() {
    let config = ReadinessProbeConfig {
        url: None,
        port: None,
        host: None,
        command: Some(r#"if "a"=="a" (exit 0) else (exit 1)"#.into()),
        timeout: 2000,
        env: None,
        interval: Some(50),
    };
    assert!(probe(config).wait().await.unwrap());
}

#[cfg(not(windows))]
#[tokio::test]
async fn command_runs_with_only_the_given_env() {
    let config = ReadinessProbeConfig {
        url: None,
        port: None,
        host: None,
        command: Some(r#"test "$NX_READINESS_GIVEN" = yes && test -z "$HOME""#.into()),
        timeout: 2000,
        env: Some(HashMap::from([
            ("NX_READINESS_GIVEN".into(), "yes".into()),
            ("PATH".into(), std::env::var("PATH").unwrap()),
        ])),
        interval: Some(50),
    };
    assert!(probe(config).wait().await.unwrap());
}

#[cfg(not(windows))]
#[tokio::test]
async fn command_tree_is_killed_on_cancel_even_when_it_ignores_sigterm() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("marker");
    let config = ReadinessProbeConfig {
        url: None,
        port: None,
        host: None,
        command: Some(format!(
            "sh -c 'trap \"\" TERM; sleep 0.5; touch {}' & wait",
            marker.display()
        )),
        timeout: 10_000,
        env: None,
        interval: None,
    };
    let probe = ReadinessProbe::new(config, dir.path().to_string_lossy().to_string()).unwrap();
    let token = probe.token.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        token.cancel();
    });
    assert!(!probe.wait().await.unwrap());
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(!marker.exists());
}

#[tokio::test]
async fn cancel_interrupts_an_attempt_that_never_answers() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (received, request_in) = tokio::sync::oneshot::channel();
    let (release, hold) = std::sync::mpsc::channel::<()>();
    // Reads the whole request and never answers, holding the attempt open
    std::thread::spawn(move || {
        use std::io::Read;
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = Vec::new();
        let mut buf = [0u8; 1024];
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0, "connection closed before the request arrived");
            request.extend_from_slice(&buf[..n]);
        }
        let _ = received.send(());
        let _ = hold.recv();
    });
    let probe = probe(ReadinessProbeConfig {
        url: Some(format!("http://127.0.0.1:{port}/")),
        port: None,
        host: None,
        command: None,
        timeout: 5_000,
        env: None,
        interval: None,
    });
    let token = probe.token.clone();
    let cancelled = tokio::spawn(async move {
        request_in.await.unwrap();
        token.cancel();
        Instant::now()
    });
    assert!(!probe.wait().await.unwrap());
    let cancelled_at = cancelled.await.unwrap();
    assert!(cancelled_at.elapsed() < Duration::from_millis(2000));
    drop(release);
}

#[test]
fn reads_no_proxy_through_the_env_it_is_given() {
    let config = ReadinessProbeConfig {
        url: Some("http://example.test/".to_string()),
        port: None,
        host: None,
        command: None,
        env: None,
        timeout: 0,
        interval: None,
    };
    for (env, direct) in [
        (vec![("no_proxy", "example.test")], true),
        (
            vec![("NO_PROXY", "other.test"), ("no_proxy", "example.test")],
            false,
        ),
        (vec![], false),
    ] {
        let read = |name: &str| {
            env.iter()
                .find(|(k, _)| *k == name)
                .map(|(_, v)| OsString::from(v))
        };
        let probe = Probe::from_config(&config, String::new(), read).unwrap();
        assert!(
            matches!(probe, Probe::Url { direct: d, .. } if d == direct),
            "{env:?}"
        );
    }
}

#[test]
fn no_proxy_matches_wildcard_subdomains_ports_and_any_ip() {
    for (no_proxy, url, matches) in [
        ("*.example.com", "http://app.example.com/", true),
        ("localhost, *.Example.COM", "http://a.b.example.com/", true),
        ("*.example.com", "http://example.com/", false),
        ("*.example.com", "http://badexample.com/", false),
        ("app.example.com:8080", "http://app.example.com:8080/", true),
        (".example.com:8080", "http://app.example.com:8080/", true),
        ("*.example.com:8080", "http://app.example.com:9090/", false),
        ("app.example.com:443", "https://app.example.com/", true),
        ("app.example.com:80", "https://app.example.com/", false),
        ("10.0.0.5:8080", "http://10.0.0.5:8080/", true),
        ("10.0.0.5:8080", "http://10.0.0.6:8080/", false),
        ("[fd00::1]:8080", "http://[fd00::1]:8080/", true),
        ("fd00::1:2:3", "http://[fd00::1:2]:3/", false),
        ("*", "http://10.0.0.5/", true),
        ("a.test, ", "http://app.example.com./", false),
    ] {
        assert_eq!(
            no_proxy_matches(no_proxy, &Url::parse(url).unwrap()),
            matches,
            "{no_proxy} {url}"
        );
    }
}

// reqwest reads the proxy variables once per process, so each case runs in a fresh one
#[test]
fn url_skips_the_proxy_for_a_no_proxy_form_reqwest_misses() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(AtomicUsize::new(0));
    let seen = requests.clone();
    // Only the proxy can answer: the target name never resolves
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            seen.fetch_add(1, Ordering::SeqCst);
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while std::io::Read::read(&mut stream, &mut byte).is_ok_and(|n| n == 1) {
                request.push(byte[0]);
                if request.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            let _ = std::io::Write::write_all(
                &mut stream,
                b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
            );
        }
    });
    for (no_proxy, proxied) in [
        ("*.example.invalid", false),
        ("app.example.invalid:9090", true),
    ] {
        let before = requests.load(Ordering::SeqCst);
        let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--ignored",
                    "--exact",
                    "native::tasks::orchestrator::launcher::readiness::probes::tests::url_wait_with_env_proxy",
                ])
                .env("READINESS_TEST_URL", "http://app.example.invalid:8080/")
                .env("HTTP_PROXY", &proxy)
                .env("NO_PROXY", no_proxy)
                .status()
                .unwrap();
        assert!(status.success(), "{no_proxy}");
        assert_eq!(
            requests.load(Ordering::SeqCst) > before,
            proxied,
            "{no_proxy}"
        );
    }
}

#[tokio::test]
#[ignore]
async fn url_wait_with_env_proxy() {
    let config = ReadinessProbeConfig {
        url: Some(std::env::var("READINESS_TEST_URL").unwrap()),
        port: None,
        host: None,
        command: None,
        timeout: 1000,
        env: None,
        interval: None,
    };
    probe(config).wait().await.unwrap();
}

// Byte by byte, so nothing past the head is consumed
fn read_head(stream: &mut impl std::io::Read) -> bool {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while stream.read(&mut byte).is_ok_and(|n| n == 1) {
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            return true;
        }
    }
    false
}

// Counts the requests that arrive over a completed handshake
fn tls_server(served: std::sync::Arc<std::sync::atomic::AtomicUsize>) -> SocketAddr {
    use rustls::pki_types::PrivateKeyDer;
    use std::io::Write;
    let cert = CertificateDer::from_pem_slice(include_bytes!("../fixtures/server.pem")).unwrap();
    let key = PrivateKeyDer::from_pem_slice(include_bytes!("../fixtures/server.key")).unwrap();
    let config = std::sync::Arc::new(
        rustls::ServerConfig::builder_with_provider(std::sync::Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let connection = rustls::ServerConnection::new(config.clone()).unwrap();
            let mut tls = rustls::StreamOwned::new(connection, stream);
            if read_head(&mut tls) {
                served.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = tls.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
                tls.conn.send_close_notify();
                let _ = tls.flush();
            }
        }
    });
    addr
}

// Tunnels every CONNECT to `target`, whatever host it names
fn connect_proxy(target: SocketAddr) -> String {
    use std::io::Write;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut client in listener.incoming().flatten() {
            if !read_head(&mut client) {
                continue;
            }
            let mut server = std::net::TcpStream::connect(target).unwrap();
            let _ = client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n");
            let (mut from_client, mut to_server) =
                (client.try_clone().unwrap(), server.try_clone().unwrap());
            std::thread::spawn(move || std::io::copy(&mut from_client, &mut to_server));
            std::thread::spawn(move || std::io::copy(&mut server, &mut client));
        }
    });
    proxy
}

// The proxy reaches an `https` name that no resolver knows. Each case
// runs in a fresh process: the extra roots are read once per process
#[test]
fn url_trusts_the_roots_node_extra_ca_certs_adds() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let served = Arc::new(AtomicUsize::new(0));
    let proxy = connect_proxy(tls_server(served.clone()));
    let ca = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/native/tasks/orchestrator/launcher/readiness/fixtures/ca.pem"
    );
    for trusted in [false, true] {
        let before = served.load(Ordering::SeqCst);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child
                .args([
                    "--ignored",
                    "--exact",
                    "native::tasks::orchestrator::launcher::readiness::probes::tests::url_wait_with_env_proxy",
                ])
                .env("READINESS_TEST_URL", "https://app.example.invalid/")
                .env("HTTPS_PROXY", &proxy)
                .env("NO_PROXY", "")
                .env_remove("NODE_EXTRA_CA_CERTS");
        if trusted {
            child.env("NODE_EXTRA_CA_CERTS", ca);
        }
        assert!(child.status().unwrap().success(), "trusted: {trusted}");
        assert_eq!(
            served.load(Ordering::SeqCst) > before,
            trusted,
            "trusted: {trusted}"
        );
    }
}

#[test]
fn extra_roots_stop_at_malformed_pem_and_skip_unusable_certificates() {
    let dir = tempfile::tempdir().unwrap();
    let ca = include_str!("../fixtures/ca.pem");
    let server = include_str!("../fixtures/server.pem");
    let key = include_str!("../fixtures/server.key");
    let critical_policy_ca = include_str!("../fixtures/critical-policy-ca.pem");
    let bad_base64 = "-----BEGIN CERTIFICATE-----\n!!!!\n-----END CERTIFICATE-----\n";
    let not_a_certificate = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
    for (name, content, kept) in [
        ("both.pem", Some(format!("{ca}{key}{server}")), 2),
        (
            "malformed-pem.pem",
            Some(format!("{ca}{bad_base64}{server}")),
            1,
        ),
        (
            "not-a-certificate.pem",
            Some(format!("{ca}{not_a_certificate}{server}")),
            2,
        ),
        (
            "critical-policy.pem",
            Some(format!("{critical_policy_ca}{ca}")),
            2,
        ),
        ("missing.pem", None, 0),
    ] {
        let path = dir.path().join(name);
        if let Some(content) = content {
            std::fs::write(&path, content).unwrap();
        }
        assert_eq!(extra_roots(&path).len(), kept, "{name}");
    }
}

// Runs the ignored test in a fresh process so the shared client is still unbuilt
#[test]
fn url_cold_client_setup_counts_against_the_timeout() {
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "native::tasks::orchestrator::launcher::readiness::probes::tests::cold_url_wait",
        ])
        .status()
        .unwrap();
    assert!(status.success());
}

#[tokio::test]
#[ignore]
async fn cold_url_wait() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let config = ReadinessProbeConfig {
        url: Some(format!("http://127.0.0.1:{port}/")),
        port: None,
        host: None,
        command: None,
        timeout: 500,
        env: None,
        interval: None,
    };
    SETUP_DELAY_MS.store(600, std::sync::atomic::Ordering::Relaxed);
    let started = Instant::now();
    assert!(!probe(config).wait().await.unwrap());
    let waited = started.elapsed();
    // Setup overlaps the timeout instead of adding to it: 600 ms plus the
    // client build here, 500 ms more if the budget were taken first
    assert!(
        waited < Duration::from_millis(1100),
        "waited {waited:?} with a 600 ms client setup"
    );
}
