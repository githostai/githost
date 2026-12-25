//! What `gh codespace logs` reads a creation log through, inside gh's tunnel (tunnel.rs). gh asks for an
//! SSH server with no key of its own, then runs the system `ssh` against the port it's told, to `cat` the log
//! (`tail -f` with `--follow`; cli/cli pkg/cmd/codespace/logs.go). On GitHub the person's account has a key
//! that lets it in. Here no key is needed: this server is served on the tunnel's own channel, so only the
//! person whose tunnel it is reaches it and nothing listens in the machine, and it runs those two commands
//! and no other.

use std::process::Stdio;

use russh::server::{Auth, Handle, Msg, Session};
use russh::{Channel, ChannelId};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};

use crate::devcontainer::CREATION_LOG;

/// The port gh is told of for it.
pub const PORT: u16 = 16635;

/// The program and its arguments for what gh asks to run; None for any other command.
fn command(asked: &[u8]) -> Option<(&'static str, &'static [&'static str])> {
    let asked = std::str::from_utf8(asked).ok()?.trim();
    match asked.strip_suffix(CREATION_LOG)? {
        "cat " => Some(("cat", &[])),
        "tail -f " => Some(("tail", &["-f"])),
        _ => None,
    }
}

struct Log {
    running: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Log {
    fn drop(&mut self) {
        for r in &self.running {
            r.abort();
        }
    }
}

/// Everything `program` prints of the log, then its exit.
async fn print(ssh: Handle, id: ChannelId, program: &str, args: &[&str]) {
    let child = tokio::process::Command::from(crate::sys::command(program))
        .args(args)
        .arg(CREATION_LOG)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn();
    let status = match child {
        Ok(mut child) => {
            if let Some(mut out) = child.stdout.take() {
                let mut buf = vec![0u8; 16 << 10];
                while let Ok(n) = out.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if ssh.data(id, buf[..n].to_vec()).await.is_err() {
                        return;
                    }
                }
            }
            child.wait().await.ok().and_then(|s| s.code()).unwrap_or(1)
        }
        Err(_) => 1,
    };
    end(&ssh, id, status.unsigned_abs()).await;
}

/// Its exit status, and the channel closed.
async fn end(ssh: &Handle, id: ChannelId, status: u32) {
    let _ = ssh.exit_status_request(id, status).await;
    let _ = ssh.eof(id).await;
    let _ = ssh.close(id).await;
}

impl russh::server::Handler for Log {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        id: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(id)?;
        let ssh = session.handle();
        let asked = command(data);
        self.running.push(tokio::spawn(async move {
            let why = match asked {
                None => "only the creation log is read here: use gh codespace ssh for a shell\n",
                Some(_) if !std::path::Path::new(CREATION_LOG).exists() => {
                    "this machine has no creation log: nothing has been set up in it\n"
                }
                Some((program, args)) => return print(ssh, id, program, args).await,
            };
            let _ = ssh.extended_data(id, 1, why.as_bytes().to_vec()).await;
            end(&ssh, id, 1).await;
        }));
        Ok(())
    }
}

/// Serve it on `gh`, one of gh's connections to `PORT`, until that closes.
pub async fn serve<C>(gh: C)
where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let log = Log {
        running: Vec::new(),
    };
    if let Ok(running) = russh::server::run_stream(crate::tunnel::config(), gh, log).await {
        let _ = running.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_runs_what_gh_asks_and_nothing_else() {
        let ask = |a: &str| command(a.replace("LOG", CREATION_LOG).as_bytes());
        assert_eq!(ask("cat LOG"), Some(("cat", &[][..])));
        assert_eq!(ask("tail -f LOG"), Some(("tail", &["-f"][..])));
        for other in [
            "",
            "sh",
            "cat /etc/passwd",
            "cat LOG; id",
            "id; cat LOG",
            "cat /etc/passwd LOG",
        ] {
            assert_eq!(ask(other), None, "{other}");
        }
    }

    struct Anyone;
    impl russh::client::Handler for Anyone {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _key: &russh::keys::PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    /// What a client is told that runs `asked` with no key: its error output and its exit status.
    async fn told(asked: &str) -> (String, Option<u32>) {
        let (ours, theirs) = tokio::io::duplex(64 << 10);
        tokio::spawn(serve(theirs));
        let mut ssh = russh::client::connect_stream(Default::default(), ours, Anyone)
            .await
            .unwrap();
        assert!(ssh.authenticate_none("agent").await.unwrap().success());
        let mut channel = ssh.channel_open_session().await.unwrap();
        channel.exec(true, asked).await.unwrap();
        let (mut said, mut status) = (Vec::new(), None);
        while let Some(m) = channel.wait().await {
            match m {
                russh::ChannelMsg::Data { data } | russh::ChannelMsg::ExtendedData { data, .. } => {
                    said.extend_from_slice(&data);
                }
                russh::ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                _ => {}
            }
        }
        (String::from_utf8(said).unwrap(), status)
    }

    #[tokio::test]
    async fn a_client_with_no_key_is_let_in_and_hears_how_it_went() {
        let (said, status) = told("id").await;
        assert!(said.contains("gh codespace ssh"), "{said}");
        assert_eq!(status, Some(1));
        let (said, status) = told(&format!("cat {CREATION_LOG}")).await;
        // Whichever machine the test runs on has a log or it doesn't.
        assert_eq!(
            status == Some(0),
            !said.contains("no creation log"),
            "{said}"
        );
    }
}
