use url::{Host, Url};

pub fn parse(value: &str) -> Result<Url, &'static str> {
    let url = Url::parse(value).map_err(|_| "La URL de VALA no es válida")?;
    let loopback = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };

    if (url.scheme() != "https" && !(url.scheme() == "http" && loopback))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Usa la raíz del origen, sin credenciales ni parámetros");
    }

    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn accepts_https_and_http_loopback() {
        for value in [
            "https://vala.example",
            "http://127.0.0.1:8087",
            "http://[::1]:8087",
        ] {
            assert!(parse(value).is_ok(), "{value}");
        }
    }

    #[test]
    fn rejects_insecure_or_ambiguous_destinations() {
        for value in [
            "http://vala.example",
            "http://127.0.0.1.vala.example",
            "https://user:password@vala.example",
            "https://vala.example/app/",
            "https://vala.example/?server=elsewhere",
            "https://vala.example/#route",
            "file:///index.html",
        ] {
            assert!(parse(value).is_err(), "{value}");
        }
    }
}
