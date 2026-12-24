use napi::bindgen_prelude::Either;

/// `parseMaxCacheSize`: a number with an optional unit (KB, MB, GB). A number
/// counts as JS's string for it, as `toString()` makes one
#[napi]
pub fn parse_max_cache_size(max_cache_size: Either<f64, String>) -> napi::Result<f64> {
    let text = match max_cache_size {
        Either::A(n) => nx_js_value::number_to_string(n),
        Either::B(s) => s,
    };
    let invalid = |why: String| {
        napi::Error::from_reason(format!(
            "Invalid max cache size specified in nx.json: {text}{why}"
        ))
    };
    // /^(?<size>[\d|.]+)\s?((?<unit>[KMG]?B)?)$/
    let size_len = text
        .find(|c: char| !(c.is_ascii_digit() || c == '|' || c == '.'))
        .unwrap_or(text.len());
    let (size, rest) = text.split_at(size_len);
    let rest = rest
        .strip_prefix(nx_js_value::is_js_whitespace)
        .unwrap_or(rest);
    let unit = ["KB", "MB", "GB", "B", ""].into_iter().find(|u| *u == rest);
    let (true, Some(unit)) = (!size.is_empty(), unit) else {
        return Err(invalid(
            ". Must be a number followed by an optional unit (KB, MB, GB)".into(),
        ));
    };
    if size.matches('.').count() > 1 {
        return Err(invalid(" (multiple decimal points in size)".into()));
    }
    // parseFloat reads up to the first `|`
    let number = size.split('|').next().unwrap_or_default();
    let Ok(number) = number.parse::<f64>() else {
        return Err(invalid(format!(" ({size} is not a number)")));
    };
    Ok(match unit {
        "KB" => number * 1024.0,
        "MB" => number * 1024.0 * 1024.0,
        "GB" => number * 1024.0 * 1024.0 * 1024.0,
        _ => number,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Result<f64, String> {
        parse_max_cache_size(Either::B(text.into())).map_err(|e| e.reason)
    }

    #[test]
    fn parses_as_parse_max_cache_size_does() {
        assert_eq!(parse("0"), Ok(0.0));
        assert_eq!(parse("1KB"), Ok(1024.0));
        assert_eq!(parse("1.5 MB"), Ok(1.5 * 1024.0 * 1024.0));
        assert_eq!(parse("2GB"), Ok(2.0 * 1024.0 * 1024.0 * 1024.0));
        assert_eq!(parse("7B"), Ok(7.0));
        assert_eq!(parse(".5"), Ok(0.5));
        assert_eq!(parse("1|2"), Ok(1.0));
        // `\s` takes U+FEFF but not U+0085
        assert_eq!(parse("1\u{feff}KB"), Ok(1024.0));
        assert!(parse("1\u{85}KB").is_err());
        assert_eq!(
            parse_max_cache_size(Either::A(1024.0)).map_err(|e| e.reason),
            Ok(1024.0)
        );
        assert_eq!(
            parse("1TB"),
            Err("Invalid max cache size specified in nx.json: 1TB. Must be a number followed by an optional unit (KB, MB, GB)".into())
        );
        assert_eq!(
            parse("1.2.3"),
            Err("Invalid max cache size specified in nx.json: 1.2.3 (multiple decimal points in size)".into())
        );
        assert_eq!(
            parse("|1"),
            Err("Invalid max cache size specified in nx.json: |1 (|1 is not a number)".into())
        );
        assert_eq!(
            parse_max_cache_size(Either::A(-1.0)).map_err(|e| e.reason),
            Err("Invalid max cache size specified in nx.json: -1. Must be a number followed by an optional unit (KB, MB, GB)".into())
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn resolves_nx_json_s_value_as_resolve_max_cache_size_does() {
        use crate::native::cache::cache::resolve_max_cache_size;
        use serde_json::json;
        if std::env::var_os("NX_MAX_CACHE_SIZE").is_some() {
            return;
        }
        let resolve =
            |v: serde_json::Value| resolve_max_cache_size(Some(&v), "/").map_err(|e| e.reason);
        assert_eq!(resolve(json!("2KB")), Ok(2048));
        assert_eq!(resolve(json!(512)), Ok(512));
        assert_eq!(resolve(json!(["10KB"])), Ok(10240));
        assert_eq!(
            resolve(json!(true)),
            Err("Invalid max cache size specified in nx.json: true. Must be a number followed by an optional unit (KB, MB, GB)".into())
        );
    }
}
