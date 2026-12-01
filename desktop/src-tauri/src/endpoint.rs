use std::io;

pub const CONTROL_PORT_ENV: &str = "PERPETUA_CONTROL_PORT";
pub const DEFAULT_CONTROL_PORT: u16 = 7431;

pub fn control_port(value: Option<&str>) -> io::Result<u16> {
    let Some(value) = value else {
        return Ok(DEFAULT_CONTROL_PORT);
    };
    if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
        if let Ok(port) = value.parse::<u16>() {
            if port != 0 {
                return Ok(port);
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("{CONTROL_PORT_ENV} must be a decimal port between 1 and 65535"),
    ))
}

pub fn owns_origin(
    port: u16,
    scheme: &str,
    host: Option<&str>,
    effective_port: Option<u16>,
    user: &str,
    password: Option<&str>,
) -> bool {
    scheme == "http"
        && host == Some("127.0.0.1")
        && effective_port == Some(port)
        && user.is_empty()
        && password.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn employee_default_and_numeric_overrides() {
        assert_eq!(control_port(None).unwrap(), 7431);
        assert_eq!(control_port(Some("17431")).unwrap(), 17431);
        assert_eq!(control_port(Some("80")).unwrap(), 80);
        for value in ["0", "-1", "+80", " 80", "", "65536", "localhost:7431"] {
            assert!(control_port(Some(value)).is_err(), "{value}");
        }
    }

    #[test]
    fn navigation_only_accepts_the_configured_local_origin() {
        let port = 17431;
        assert!(owns_origin(port, "http", Some("127.0.0.1"), Some(port), "", None));
        for (scheme, host, effective_port, user, password) in [
            ("https", Some("127.0.0.1"), Some(port), "", None),
            ("http", Some("localhost"), Some(port), "", None),
            ("http", Some("127.0.0.1.example.test"), Some(port), "", None),
            ("http", Some("127.0.0.1"), Some(7431), "", None),
            ("http", Some("127.0.0.1"), Some(port), "user", None),
            ("http", Some("127.0.0.1"), Some(port), "", Some("secret")),
            ("file", None, None, "", None),
        ] {
            assert!(!owns_origin(port, scheme, host, effective_port, user, password));
        }
    }
}
