//! `tasks-runner/readiness/startup-host.ts`

use std::net::{IpAddr, Ipv6Addr};

/// The hosts webpack-dev-server and the Rspack dev server resolve when they
/// start (`Server.getHostname`). A wildcard fallback means loopback to the probe.
pub fn resolve_startup_host(host: Option<&str>) -> Option<String> {
    let found = match host? {
        "local-ip" => {
            let addresses = interface_addresses();
            find_ip(&addresses, false)
                .or_else(|| find_ip(&addresses, true))
                .unwrap_or_else(|| "0.0.0.0".to_string())
        }
        "local-ipv4" => {
            find_ip(&interface_addresses(), false).unwrap_or_else(|| "0.0.0.0".to_string())
        }
        "local-ipv6" => find_ip(&interface_addresses(), true).unwrap_or_else(|| "::".to_string()),
        host => host.to_string(),
    };
    Some(found)
}

// Each address with whether it is internal (on a loopback interface)
fn find_ip(addresses: &[(IpAddr, bool)], v6: bool) -> Option<String> {
    addresses
        .iter()
        .find(|(ip, internal)| {
            !internal
                && match ip {
                    IpAddr::V4(_) => !v6,
                    IpAddr::V6(ip) => v6 && in_find_ip_v6_ranges(ip),
                }
        })
        .map(|(ip, _)| ip.to_string())
}

// The ranges `Server.findIp` accepts: unique local, IPv4-mapped, loopback
fn in_find_ip_v6_ranges(ip: &Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xfe00) == 0xfc00 || ip.to_ipv4_mapped().is_some() || ip.is_loopback()
}

/// The addresses `os.networkInterfaces()` lists, in its order
#[cfg(any(
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "dragonfly",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "illumos",
    target_os = "solaris"
))]
fn interface_addresses() -> Vec<(IpAddr, bool)> {
    use nix::net::if_::InterfaceFlags;

    let Ok(entries) = nix::ifaddrs::getifaddrs() else {
        return Vec::new();
    };
    // Node groups the addresses by interface, in the order each first appears
    let mut interfaces: Vec<(String, Vec<(IpAddr, bool)>)> = Vec::new();
    for entry in entries {
        // libuv's `uv_interface_addresses` skips interfaces that are down
        if !entry
            .flags
            .contains(InterfaceFlags::IFF_UP | InterfaceFlags::IFF_RUNNING)
        {
            continue;
        }
        let Some(address) = entry.address.as_ref() else {
            continue;
        };
        let ip = match (address.as_sockaddr_in(), address.as_sockaddr_in6()) {
            (Some(v4), _) => IpAddr::V4(v4.ip()),
            (None, Some(v6)) => IpAddr::V6(v6.ip()),
            (None, None) => continue,
        };
        let address = (ip, entry.flags.contains(InterfaceFlags::IFF_LOOPBACK));
        match interfaces
            .iter_mut()
            .find(|(name, _)| *name == entry.interface_name)
        {
            Some((_, addresses)) => addresses.push(address),
            None => interfaces.push((entry.interface_name, vec![address])),
        }
    }
    interfaces
        .into_iter()
        .flat_map(|(_, addresses)| addresses)
        .collect()
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "dragonfly",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "illumos",
    target_os = "solaris"
)))]
fn interface_addresses() -> Vec<(IpAddr, bool)> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_other_hosts_through() {
        assert_eq!(resolve_startup_host(None), None);
        assert_eq!(
            resolve_startup_host(Some("localhost")).as_deref(),
            Some("localhost")
        );
        assert_eq!(resolve_startup_host(Some("::1")).as_deref(), Some("::1"));
    }

    #[test]
    fn resolves_local_ip_to_an_address_of_its_family() {
        let v4 = resolve_startup_host(Some("local-ipv4")).unwrap();
        assert!(v4.parse::<std::net::Ipv4Addr>().is_ok(), "{v4}");
        let v6 = resolve_startup_host(Some("local-ipv6")).unwrap();
        assert!(v6.parse::<Ipv6Addr>().is_ok(), "{v6}");
        let any = resolve_startup_host(Some("local-ip")).unwrap();
        assert!(any.parse::<IpAddr>().is_ok(), "{any}");
        if v4 != "0.0.0.0" {
            assert_eq!(any, v4);
        }
    }

    #[test]
    fn finds_the_first_external_address_of_a_family() {
        let address = |ip: &str, internal| (ip.parse().unwrap(), internal);
        let addresses = [
            address("127.0.0.1", true),
            address("fe80::1", false),
            address("::1", true),
            address("fd00::5", false),
            address("192.168.1.5", false),
            address("10.0.0.1", false),
        ];
        assert_eq!(find_ip(&addresses, false).as_deref(), Some("192.168.1.5"));
        assert_eq!(find_ip(&addresses, true).as_deref(), Some("fd00::5"));
        assert_eq!(find_ip(&addresses[..3], true), None);
        assert!(in_find_ip_v6_ranges(&"::ffff:10.0.0.1".parse().unwrap()));
        assert!(!in_find_ip_v6_ranges(&"2001:db8::1".parse().unwrap()));
    }
}
