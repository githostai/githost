//! The machine door's `GET /tunnel` (machine_door.rs): what `gh codespace ssh` and `cp` reach
//! an agent's machine through, unmodified. gh speaks Dev Tunnels: it opens a WebSocket (subprotocol
//! `tunnel-relay-client`) to the relay githost gives it, which githost's engine passes through to
//! here byte for byte, and runs SSH over its binary messages. This side is that SSH server, as
//! gh's client (`microsoft/dev-tunnels` go/tunnels v0.2.0) expects it:
//! - user `tunnel`, "none" authentication, any host key (gh doesn't check it; ours is made per
//!   process);
//! - one `session` channel, which gh opens and never uses;
//! - the global request `RefreshPorts`, answered true, after which this side announces the ports
//!   it serves with `tcpip-forward` (it announces them as gh connects, too);
//! - gh's connections to those ports, which it opens as `forwarded-tcpip` channels:
//!   - port 16634 is gh's gRPC (tunnel_grpc.rs), served right on the channel: nothing listens on
//!     16634, so the agent's own processes can't reach it;
//!   - a port `StartRemoteServerAsync` started an sshd on (tunnel_sshd.rs) is bridged to that sshd
//!     on 127.0.0.1. gh then runs the system `ssh` or `scp` through it, with its own key;
//!   - the port it's told of when it asks for an SSH server with no key reads the creation log
//!     (tunnel_log.rs), for `gh codespace logs`, served on the channel as 16634 is;
//!   - any port the person's own programs listen on (`gh codespace ports forward`), on 127.0.0.1 or
//!     ::1. gh waits to be told of a port before it connects, so once it has asked (`RefreshPorts`)
//!     it's told of those listening, and of each that starts to while the tunnel is open: an app
//!     started after `ports forward` is reached as soon as it's up.
//!
//! githost's own ports are refused (ports.rs says which those are). Every sshd this tunnel started stops when the tunnel closes.
//!
//! russh is vendored with one change (vendor/russh/README.githost.md): a handler for global requests it
//! doesn't know, which `RefreshPorts` is.
//!
//! The door's guard has already let the request in. Nothing here prints anything of a session.

use std::collections::{BTreeMap, BTreeSet};
use std::net::TcpStream;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use russh::server::{Auth, Msg, Session};
use russh::{Channel, ChannelOpenFailure, MethodKind, MethodSet};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};

use crate::machine_door::{Door, Use};
use crate::tunnel_grpc::{CodespaceHost, Host, SshServerHost};
use crate::tunnel_sshd::Sshd;

/// gh's gRPC port inside a codespace.
pub const GRPC_PORT: u16 = 16634;
/// The WebSocket subprotocol gh's relay client asks for.
pub const SUBPROTOCOL: &str = "tunnel-relay-client";
/// The user gh's relay client signs in as.
const TUNNEL_USER: &str = "tunnel";
/// sshds one tunnel may have running at once.
const MAX_SSHD: usize = 4;
/// How often an open tunnel looks for ports that have started listening.
const LOOK: std::time::Duration = Duration::from_secs(1);
/// How many times gh is told of a listening port, a look apart. gh hands each word of a port to one of
/// its waiters, whichever port that one waits for, and drops it if none is ready at that instant
/// (go/tunnels' remoteForwardedPorts), so `ports forward 3000:3000 5173:5173` can miss a single one.
const TELL: u8 = 4;
/// How many times running a port is said in one look, each after gh has replied to the last. gh's waits
/// stand in line, and one handed another's port goes to the back: ports said once each, in the same order
/// every look, can go to each other's waits every time, and neither forward ever starts.
const SAY: usize = 4;
/// A WebSocket message, at most.
const MAX_MESSAGE: usize = 1 << 20;

/// The runtime every tunnel runs on, and every view of an app (app_view.rs): githostd is threads, and russh and
/// tonic need tokio.
pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("githostd-tunnel")
            .enable_all()
            .build()
            .expect("the tunnel's runtime")
    })
}

/// The tunnel's SSH host key: made once per process. gh doesn't check it.
fn host_key() -> russh::keys::PrivateKey {
    static KEY: OnceLock<russh::keys::PrivateKey> = OnceLock::new();
    KEY.get_or_init(|| {
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
            .expect("an Ed25519 key")
    })
    .clone()
}

/// An SSH server's inside the tunnel: a client that got this far needs no key.
pub fn config() -> Arc<russh::server::Config> {
    Arc::new(russh::server::Config {
        methods: MethodSet::from(&[MethodKind::None][..]),
        keys: vec![host_key()],
        auth_rejection_time: Duration::from_millis(100),
        auth_rejection_time_initial: Some(Duration::ZERO),
        // The socket's life is the relay's to decide; gh keeps it busy anyway (gRPC each minute).
        inactivity_timeout: None,
        // Often, so that a person who comes back is soon known to have been cut off (ssh_shell.rs). Two minutes
        // without an answer end it.
        keepalive_interval: Some(Duration::from_secs(5)),
        keepalive_max: 24,
        nodelay: true,
        ..Default::default()
    })
}

/// What one tunnel holds: the ports it serves (and those gh has been told of), the sshds it
/// started, and what their sessions get.
struct State {
    door: Arc<Door>,
    env: Vec<(String, String)>,
    ports: Mutex<BTreeSet<u16>>,
    announced: Mutex<BTreeSet<u16>>,
    /// The person's own ports gh has been told of, and how many times; None until gh asks.
    told: Mutex<Option<BTreeMap<u16, u8>>>,
    sshds: Mutex<Vec<Sshd>>,
    ssh: OnceLock<russh::server::Handle>,
    /// What still passes bytes as githost ends this tunnel (`Passes`).
    passes: tokio::sync::watch::Sender<Passes>,
}

/// What a tunnel passes between gh and the machine: everything, until githost ends it.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Passes {
    All,
    /// Only sshd's connections, for a shell to say why it ends.
    Ssh,
    Nothing,
}

impl State {
    /// End it for `why`, which whatever is shown on it says: a person's shell by itself (ssh_shell.rs), which goes on
    /// in the machine, and a command here, which is hung up as when a terminal goes. ssh ends when sshd says what ran
    /// has ended, and gh with it. A connection that only closes ends neither: gh passes that on to ssh when ssh next
    /// sends something, and one showing a command sends nothing.
    async fn end(&self, connection: &crate::ssh_shell::Connection, why: &str) {
        let shell = self.door.end_ssh(connection, why);
        self.passes.send_replace(Passes::Ssh);
        if shell {
            tokio::time::sleep(SAYS_WHY).await;
        }
        self.hang_up(why).await;
        self.passes.send_replace(Passes::Nothing);
        tokio::time::sleep(CLOSES).await;
    }

    async fn hang_up(&self, why: &str) {
        let running = || -> Vec<u32> {
            let sshds = self.sshds.lock().unwrap();
            sshds.iter().flat_map(Sshd::running).collect()
        };
        let commands = running();
        if commands.is_empty() {
            return;
        }
        for pid in &commands {
            crate::tunnel_sshd::say(*pid, why);
            crate::tunnel_sshd::signal(*pid, libc::SIGHUP);
        }
        tokio::time::sleep(HANGS_UP).await;
        // One that goes on through a hangup would leave ssh showing it.
        for pid in running() {
            crate::tunnel_sshd::signal(pid, libc::SIGKILL);
        }
        // sshd's word of it is still on its way.
        tokio::time::sleep(CLOSES).await;
    }

    /// The person's own ports to tell gh of now; none until it has asked.
    fn to_tell(&self, listening: &[u16]) -> Vec<u16> {
        let mut told = self.told.lock().unwrap();
        let Some(told) = told.as_mut() else {
            return Vec::new();
        };
        // One that stopped is told of afresh when it's back.
        told.retain(|p, _| listening.contains(p));
        listening
            .iter()
            .copied()
            .filter(|p| {
                let n = told.entry(*p).or_insert(0);
                *n += 1;
                *n <= TELL
            })
            .collect()
    }
}

/// The ports gh may be told of now, Claude Code's among them, since it reaches only one it's been told of.
/// Read off the runtime's threads.
async fn listening() -> Vec<u16> {
    tokio::task::spawn_blocking(crate::ports::open)
        .await
        .unwrap_or_default()
}

/// Tell gh of ports that start listening while the tunnel is open.
async fn tell_of_new(state: Arc<State>) {
    loop {
        tokio::time::sleep(LOOK).await;
        if state.told.lock().unwrap().is_none() {
            continue;
        }
        let Some(ssh) = state.ssh.get() else { continue };
        for port in said(&state.to_tell(&listening().await)) {
            let _ = ssh.forward_tcpip("127.0.0.1".into(), u32::from(port)).await;
        }
    }
}

/// What gh is told in one look, in order: each port `SAY` times running.
fn said(ports: &[u16]) -> impl Iterator<Item = u16> + '_ {
    ports.iter().flat_map(|p| std::iter::repeat_n(*p, SAY))
}

impl Host for State {
    fn activity(&self) {
        self.door.note(Use::Sign);
    }

    async fn start_ssh(&self, key: String) -> Result<(u16, String), String> {
        self.door.note(Use::Sign);
        if self.sshds.lock().unwrap().len() >= MAX_SSHD {
            return Err("this connection has started as many SSH servers as it may".into());
        }
        let user = crate::tunnel_sshd::user().ok_or("githost-runner's user has no name")?;
        // gh sends no key to read the creation log (`logs`), and to learn only the user (`ssh --config`).
        let port = if key.trim().is_empty() {
            crate::tunnel_log::PORT
        } else {
            let cloning = self.door.cloning();
            let (sshd, _left_out) =
                crate::tunnel_sshd::start(&key, &user, &self.env, cloning).await?;
            let port = sshd.port;
            self.sshds.lock().unwrap().push(sshd);
            port
        };
        self.ports.lock().unwrap().insert(port);
        // Announce the port before answering, waiting for gh's reply: gh records the port before it
        // replies, so it knows it before it asks to wait for it. Told only after its RefreshPorts,
        // gh can miss the announcement and wait for ever (go/tunnels' WaitForForwardedPort drops a
        // notification nobody is receiving at that instant).
        if let Some(h) = self.ssh.get()
            && h.forward_tcpip("127.0.0.1".into(), u32::from(port))
                .await
                .is_ok()
        {
            self.announced.lock().unwrap().insert(port);
        }
        Ok((port, user))
    }
}

/// A forwarded channel as tonic's server takes a connection.
struct GrpcIo(russh::ChannelStream<Msg>);

impl tonic::transport::server::Connected for GrpcIo {
    type ConnectInfo = ();
    fn connect_info(&self) -> Self::ConnectInfo {}
}

impl tokio::io::AsyncRead for GrpcIo {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for GrpcIo {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

/// One tunnel's SSH server.
struct Tunnel {
    state: Arc<State>,
    grpc: tokio::sync::mpsc::Sender<std::io::Result<GrpcIo>>,
}

impl Tunnel {
    /// Tell gh about each port served here it hasn't been told of. It waits for a port's
    /// announcement before it connects to it. A port is announced once: announcing one again would
    /// take the notification a waiter needs for another (see `start_ssh`).
    fn announce(&self, session: &mut Session) -> Result<(), russh::Error> {
        let ports: Vec<u16> = {
            let mut told = self.state.announced.lock().unwrap();
            let all = self.state.ports.lock().unwrap();
            all.iter().copied().filter(|p| told.insert(*p)).collect()
        };
        for p in ports {
            session.tcpip_forward("127.0.0.1", u32::from(p), None)?;
        }
        Ok(())
    }
}

impl russh::server::Handler for Tunnel {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<Auth, Self::Error> {
        Ok(if user == TUNNEL_USER {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_succeeded(&mut self, session: &mut Session) -> Result<(), Self::Error> {
        self.announce(session)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        // gh opens it and reads from it, and nothing more is said on it.
        reply.accept().await;
        Ok(())
    }

    async fn global_request(
        &mut self,
        name: &str,
        _payload: &[u8],
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        if name != "RefreshPorts" {
            return Ok(false);
        }
        self.state.door.note(Use::Sign);
        self.announce(session)?;
        self.state.told.lock().unwrap().get_or_insert_default();
        for port in self.state.to_tell(&listening().await) {
            session.tcpip_forward("127.0.0.1", u32::from(port), None)?;
        }
        Ok(true)
    }

    async fn channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        _host: &str,
        port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.state.door.note(Use::Sign);
        let Ok(port) = u16::try_from(port) else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        let served = self.state.ports.lock().unwrap().contains(&port);
        if !served
            && tokio::task::spawn_blocking(move || crate::ports::is_githosts(port))
                .await
                .unwrap_or(true)
        {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        if port == GRPC_PORT {
            reply.accept().await;
            let _ = self.grpc.send(Ok(GrpcIo(channel.into_stream()))).await;
            return Ok(());
        }
        if served && port == crate::tunnel_log::PORT {
            reply.accept().await;
            tokio::spawn(crate::tunnel_log::serve(channel.into_stream()));
            return Ok(());
        }
        // Some servers listen on ::1 alone (Vite's, where `localhost` is IPv6 first).
        let tcp = match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            Ok(tcp) => Ok(tcp),
            Err(_) if !served => tokio::net::TcpStream::connect(("::1", port)).await,
            Err(e) => Err(e),
        };
        let Ok(tcp) = tcp else {
            if served {
                reply.reject(ChannelOpenFailure::ConnectFailed).await;
            } else {
                // The app is down, perhaps restarting. gh gives up every port it forwards when one
                // connection is refused, so this one is taken and closed: the browser's to try again.
                reply.accept().await;
            }
            return Ok(());
        };
        reply.accept().await;
        let door = self.state.door.clone();
        let mut passes = self.state.passes.subscribe();
        tokio::spawn(async move {
            let _ = tcp.set_nodelay(true);
            let last = if served { Passes::Ssh } else { Passes::All };
            tokio::select! {
                () = bridge(channel.into_stream(), tcp) => {}
                _ = passes.wait_for(|p| *p > last) => {}
            }
            door.note(Use::Sign);
        });
        Ok(())
    }
}

/// Pass bytes both ways between gh's channel and the app's connection, until the app closes its side. gh
/// closing its own first leaves the app to finish its answer.
///
/// Both are dropped then, which closes the channel once all the app said has gone. An end-of-data mark alone
/// isn't enough: gh passes that on to nobody and goes on taking what the browser sends. A server closes a
/// connection it has kept idle (Node's, after 5 s), and the browser's next request on it would wait for ever,
/// such as the changed file of a live update. On a closed channel gh drops the browser's connection at that
/// request, and the browser asks again on a new one.
async fn bridge<C, T>(gh: C, app: T)
where
    C: AsyncRead + AsyncWrite,
    T: AsyncRead + AsyncWrite,
{
    let (mut from_gh, mut to_gh) = tokio::io::split(gh);
    let (mut from_app, mut to_app) = tokio::io::split(app);
    let there = async {
        let _ = tokio::io::copy(&mut from_gh, &mut to_app).await;
        let _ = to_app.shutdown().await;
        std::future::pending::<()>().await;
    };
    let back = async {
        let _ = tokio::io::copy(&mut from_app, &mut to_gh).await;
        let _ = to_gh.shutdown().await;
    };
    tokio::select! {
        () = there => {}
        () = back => {}
    }
}

/// Serve a tunnel on `stream`, which the door has answered 101 on; `read` is what the door read of
/// it past the request's head. Returns when the tunnel closes.
pub fn serve(door: Arc<Door>, stream: TcpStream, read: Vec<u8>, env: Vec<(String, String)>) {
    runtime().block_on(run(door, stream, read, env));
}

async fn run(door: Arc<Door>, stream: TcpStream, read: Vec<u8>, mut env: Vec<(String, String)>) {
    let connection = crate::ssh_shell::Connection::open();
    env.push(connection.env());
    if stream.set_nonblocking(true).is_err() {
        return;
    }
    let Ok(tcp) = tokio::net::TcpStream::from_std(stream) else {
        return;
    };
    let _ = tcp.set_nodelay(true);
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let ws = tokio_tungstenite::WebSocketStream::from_partially_read(
        tcp,
        read,
        Role::Server,
        Some(ws_config),
    )
    .await;
    let (mut ws_out, mut ws_in) = ws.split();
    // SSH's bytes between the socket's binary messages and russh.
    let (ssh_side, pump_side) = tokio::io::duplex(256 << 10);
    let (mut from_ssh, mut to_ssh) = tokio::io::split(pump_side);

    let state = Arc::new(State {
        door: door.clone(),
        env,
        ports: Mutex::new(BTreeSet::from([GRPC_PORT])),
        announced: Mutex::new(BTreeSet::new()),
        told: Mutex::new(None),
        sshds: Mutex::new(Vec::new()),
        ssh: OnceLock::new(),
        passes: tokio::sync::watch::Sender::new(Passes::All),
    });
    let (grpc_tx, grpc_rx) = tokio::sync::mpsc::channel(8);
    let (stop_grpc, grpc_stopped) = tokio::sync::oneshot::channel::<()>();
    let grpc = tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(CodespaceHost(state.clone()))
            .add_service(SshServerHost(state.clone()))
            .serve_with_incoming_shutdown(tokio_stream_of(grpc_rx), async move {
                let _ = grpc_stopped.await;
            }),
    );

    let inbound = async {
        while let Some(Ok(m)) = ws_in.next().await {
            door.note(Use::Sign);
            connection.heard();
            match m {
                Message::Binary(b) => {
                    if to_ssh.write_all(&b).await.is_err() {
                        break;
                    }
                }
                Message::Text(t) => {
                    if let Some(why) = ending(&t) {
                        state.end(&connection, &why).await;
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = to_ssh.shutdown().await;
    };
    let outbound = async {
        let mut buf = vec![0u8; 64 << 10];
        loop {
            match from_ssh.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if ws_out
                        .send(Message::Binary(buf[..n].to_vec().into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
        let _ = ws_out.send(Message::Close(None)).await;
        let _ = ws_out.close().await;
    };
    let handler = Tunnel {
        state: state.clone(),
        grpc: grpc_tx,
    };
    let ssh_state = state.clone();
    let ssh = async move {
        if let Ok(running) = russh::server::run_stream(config(), ssh_side, handler).await {
            let _ = ssh_state.ssh.set(running.handle());
            let _ = running.await;
        }
    };
    let telling = tokio::spawn(tell_of_new(state.clone()));
    let _held = door.hold();
    let leaving = async {
        let why = door.left().await;
        state.end(&connection, why).await;
    };
    // Whichever ends first ends the tunnel: the socket, SSH, or the machine.
    tokio::select! {
        () = leaving => {}
        _ = async { tokio::join!(inbound, outbound) } => {}
        _ = ssh => {}
    }
    telling.abort();
    let _ = stop_grpc.send(());
    grpc.abort();
    // Every sshd this tunnel started stops, and its files go.
    state.sshds.lock().unwrap().clear();
}

/// Why githost is about to end this tunnel, in the one text message it sends a tunnel (githost/githost#845): the
/// access it was opened with is over, so nothing more comes from the person. gh's own messages are binary.
fn ending(text: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Ending {
        ending: String,
    }
    Some(serde_json::from_str::<Ending>(text).ok()?.ending)
}

/// How long a shell has to say why it ends. githost closes the tunnel two seconds after it asks.
const SAYS_WHY: Duration = Duration::from_secs(1);
/// How long a command has to end once it's hung up.
const HANGS_UP: Duration = Duration::from_millis(200);
/// How long the end of each connection has to reach gh.
const CLOSES: Duration = Duration::from_millis(300);

/// The channel's receiving end as the stream tonic's server takes connections from.
fn tokio_stream_of<T: Send + 'static>(
    mut rx: tokio::sync::mpsc::Receiver<T>,
) -> impl futures_util::Stream<Item = T> + Send + 'static {
    futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// gh's waits (go/tunnels' WaitForForwardedPort), in line: each word goes to the first, which is done if
    /// it's the port it waits for and goes to the back if not. Answers those still waiting.
    fn still_waiting(line: &[u16], told: impl Iterator<Item = u16>) -> Vec<u16> {
        let mut line = std::collections::VecDeque::from(line.to_vec());
        for port in told {
            if let Some(first) = line.pop_front()
                && first != port
            {
                line.push_back(first);
            }
        }
        line.into()
    }

    #[test]
    fn every_port_gh_waits_for_is_heard_however_its_waits_stand() {
        // Said once each, look after look, two waits standing the other way round hear only each other's.
        let once = [5173, 5174].repeat(usize::from(TELL));
        assert_eq!(still_waiting(&[5174, 5173], once.into_iter()).len(), 2);
        for line in [[5173, 5174, 3000], [5174, 5173, 3000], [3000, 5174, 5173]] {
            assert!(still_waiting(&line, said(&[3000, 5173, 5174])).is_empty());
        }
        // One whose app isn't up yet keeps waiting, and doesn't keep the other from hearing.
        assert_eq!(still_waiting(&[5174, 5173], said(&[5173])), [5174]);
    }

    #[test]
    fn an_app_closing_ends_the_channel_and_gh_closing_leaves_it_to_answer() {
        runtime().block_on(async {
            // The app answers, then closes an idle connection: gh hasn't closed its side, and the bridge ends.
            let (mut gh, channel) = tokio::io::duplex(1024);
            let (mut app, tcp) = tokio::io::duplex(1024);
            let bridged = tokio::spawn(bridge(channel, tcp));
            gh.write_all(b"ask").await.unwrap();
            let mut asked = [0u8; 3];
            app.read_exact(&mut asked).await.unwrap();
            app.write_all(b"answer").await.unwrap();
            drop(app);
            let mut said = Vec::new();
            gh.read_to_end(&mut said).await.unwrap();
            assert_eq!(said, b"answer");
            tokio::time::timeout(Duration::from_secs(5), bridged)
                .await
                .expect("the bridge ends when the app closes")
                .unwrap();
            assert!(
                gh.write_all(b"more").await.is_err(),
                "the channel is still open"
            );

            // gh ends its side first: the app hears it, and what it still answers arrives.
            let (mut gh, channel) = tokio::io::duplex(1024);
            let (mut app, tcp) = tokio::io::duplex(1024);
            let bridged = tokio::spawn(bridge(channel, tcp));
            gh.write_all(b"ask").await.unwrap();
            gh.shutdown().await.unwrap();
            let mut asked = Vec::new();
            app.read_to_end(&mut asked).await.unwrap();
            assert_eq!(asked, b"ask");
            app.write_all(b"late").await.unwrap();
            drop(app);
            let mut said = Vec::new();
            gh.read_to_end(&mut said).await.unwrap();
            assert_eq!(said, b"late");
            bridged.await.unwrap();
        });
    }
}
