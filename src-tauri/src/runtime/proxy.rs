use std::env;
use tokio::process::Command;
use url::Url;

const INTERNET_SETTINGS: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

pub(super) fn inherit_system_proxy(command: &mut Command) {
    let Ok(settings) = windows_registry::CURRENT_USER.open(INTERNET_SETTINGS) else {
        return;
    };
    if settings.get_u32("ProxyEnable").unwrap_or(0) == 0 {
        return;
    }
    let Ok(servers) = settings.get_string("ProxyServer") else {
        return;
    };

    // Rust's media client already honors Windows' fixed proxy. Use the same
    // route for Node's catalog traffic, preserving explicit proxy environment settings.
    for (scheme, variable) in [("http", "HTTP_PROXY"), ("https", "HTTPS_PROXY")] {
        if env::var_os(variable).is_none() {
            if let Some(proxy) = proxy_for_scheme(&servers, scheme) {
                command.env(variable, proxy.as_str());
            }
        }
    }
    if env::var_os("NO_PROXY").is_none() {
        let exclusions = settings.get_string("ProxyOverride").unwrap_or_default();
        command.env("NO_PROXY", bypass_list(&exclusions));
    }
}

fn proxy_for_scheme(servers: &str, scheme: &str) -> Option<Url> {
    let mut entries = servers.split(';').map(str::trim);
    let endpoint = entries
        .clone()
        .filter_map(|entry| entry.split_once('='))
        .find_map(|(name, endpoint)| name.trim().eq_ignore_ascii_case(scheme).then_some(endpoint))
        .or_else(|| entries.find(|entry| !entry.is_empty() && !entry.contains('=')))?
        .trim();
    let proxy = if endpoint.contains("://") {
        Url::parse(endpoint).ok()?
    } else {
        Url::parse(&format!("http://{endpoint}")).ok()?
    };
    (matches!(proxy.scheme(), "http" | "https")
        && proxy.host().is_some()
        && proxy.path() == "/"
        && proxy.query().is_none()
        && proxy.fragment().is_none())
    .then_some(proxy)
}

fn bypass_list(exclusions: &str) -> String {
    // Node's proxy matcher uses a comma-separated list. Keep the loopback
    // services local even when Windows' list doesn't mention them explicitly.
    ["localhost", "127.0.0.1", "[::1]"]
        .into_iter()
        .chain(
            exclusions
                .split(';')
                .map(str::trim)
                .filter(|entry| !entry.is_empty() && !entry.eq_ignore_ascii_case("<local>")),
        )
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_fixed_proxy_for_each_protocol() {
        assert_eq!(
            proxy_for_scheme("127.0.0.1:8080", "https")
                .unwrap()
                .as_str(),
            "http://127.0.0.1:8080/"
        );
        assert_eq!(
            proxy_for_scheme(
                "http=localhost:8081; HTTPS=https://proxy.example:8082",
                "https"
            )
            .unwrap()
            .as_str(),
            "https://proxy.example:8082/"
        );
        assert!(proxy_for_scheme("http=localhost:8081; socks=localhost:8083", "https").is_none());
        assert!(proxy_for_scheme("socks5://localhost:8083", "http").is_none());
        assert!(proxy_for_scheme("http://localhost:8080/unexpected", "http").is_none());
    }

    #[test]
    fn keeps_local_services_out_of_the_proxy() {
        assert_eq!(
            bypass_list("<local>; *.example.test; ;example.org"),
            "localhost,127.0.0.1,[::1],*.example.test,example.org"
        );
    }
}
