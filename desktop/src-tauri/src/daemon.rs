use serde_json::Value;
use std::io::{self, BufRead, BufReader};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

pub struct BundledDaemon {
    pub port: u16,
    pub token: String,
    // EOF asks the daemon to shut down and release its SQLite lock, including if the desktop dies.
    _lifetime: ChildStdin,
}

impl BundledDaemon {
    pub fn start(resource_dir: &Path, port: u16) -> io::Result<Self> {
        let root = resource_dir.join("daemon");
        let mut child = Command::new(root.join("node"))
            .arg(root.join("dist/cli.js"))
            .args(["employee", "start"])
            .arg(port.to_string())
            .env("PERPETUA_DESKTOP_CHILD", "1")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let lifetime = child.stdin.take().expect("piped daemon stdin");
        let (report, ready) = mpsc::sync_channel(1);
        let mut stdout = BufReader::new(child.stdout.take().expect("piped daemon stdout"));
        thread::spawn(move || {
            let mut line = String::new();
            let result = stdout.read_line(&mut line).and_then(|_| parse_ready(&line));
            if report.send(result).is_ok() {
                // Keep the pipe draining for the rest of the child's life.
                let _ = io::copy(&mut stdout, &mut io::sink());
            }
        });
        let (port, token) = match ready.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(ready)) => ready,
            failed => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(match failed {
                    Ok(Err(error)) => error,
                    Err(_) => io::Error::new(
                        io::ErrorKind::TimedOut,
                        "The bundled Perpetua daemon did not start",
                    ),
                    Ok(Ok(_)) => unreachable!(),
                });
            }
        };
        thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(Self {
            port,
            token,
            _lifetime: lifetime,
        })
    }
}

fn parse_ready(line: &str) -> io::Result<(u16, String)> {
    let invalid = || {
        io::Error::new(io::ErrorKind::InvalidData, "Missing bundled daemon startup receipt. Check the daemon log and close any other Perpetua instance using the same database.")
    };
    let value: Value = serde_json::from_str(line).map_err(|_| invalid())?;
    if value["kind"].as_str() != Some("employee.listening")
        || value["address"]["address"].as_str() != Some("127.0.0.1")
    {
        return Err(invalid());
    }
    let port = value["address"]["port"]
        .as_u64()
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port != 0)
        .ok_or_else(invalid)?;
    let token = value["desktopToken"]
        .as_str()
        .filter(|token| !token.is_empty() && token.bytes().all(|byte| byte.is_ascii_graphic()))
        .ok_or_else(invalid)?;
    Ok((port, token.to_owned()))
}
