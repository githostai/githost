//! A machine door on a folder of this machine, for trying the codespace page against a real door:
//! `GITHOSTD_DOOR_KEY=k cargo run -p githostd --example door -- <folder> <port>`. `FIRST` is typed
//! into a person's first terminal, and `KEEPS` is a folder for what they haven't saved.
use std::path::PathBuf;

struct Here(PathBuf);

impl githostd::machine_door::Machine for Here {
    fn folder(&self, _session: Option<&str>) -> Result<PathBuf, String> {
        Ok(self.0.clone())
    }
    fn env(&self, _session: Option<&str>) -> Result<Vec<(String, String)>, String> {
        Ok(vec![
            ("TERM".into(), "xterm-256color".into()),
            ("HOME".into(), std::env::var("HOME").unwrap_or_default()),
            ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
            ("GH_HOST".into(), "githost.ai".into()),
        ])
    }
    fn keeps(&self) -> Option<PathBuf> {
        std::env::var_os("KEEPS").map(PathBuf::from)
    }
    fn first(&self) -> Option<String> {
        std::env::var("FIRST").ok()
    }
}

fn main() {
    githostd::machine_door::take_key();
    let mut a = std::env::args().skip(1);
    let folder = PathBuf::from(a.next().expect("folder"));
    let port: u16 = a.next().map_or(7703, |p| p.parse().expect("port"));
    let door = githostd::machine_door::Door::new(githostd::machine_door::key(), Here(folder))
        .expect("a key in GITHOSTD_DOOR_KEY");
    let bound = githostd::machine_door::serve(door, std::net::Ipv4Addr::LOCALHOST.into(), port)
        .expect("serve");
    eprintln!("door on 127.0.0.1:{bound}");
    loop {
        std::thread::park();
    }
}
