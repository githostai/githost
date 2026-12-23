//! Asking githost to save a codespace's whole disk now, for what its person shouldn't have to do twice if
//! the machine dies before its next save: a sign-in to Claude, a repository's setup (githost/program#474).
//!
//! githost saves it from outside while everything here goes on working. A full disk takes minutes, so an ask
//! waits far longer than that (`LIMIT`) and never holds up the caller. What's asked for during a save is in the
//! next one, since that save may have begun before it.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long after a save that failed it's asked for again.
const AGAIN: Duration = Duration::from_secs(60);

/// How long an answer is waited for. A connection that went silent would otherwise count as a save under way for as
/// long as githostd runs, and none would be asked for again.
const LIMIT: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
struct State {
    wanted: bool,
    going: bool,
    not_before: Option<Instant>,
}

pub struct DiskSave {
    /// None where the machine is no codespace: nothing is saved from here.
    url: Option<String>,
    again: Duration,
    limit: Duration,
    state: Arc<Mutex<State>>,
}

impl DiskSave {
    /// `gateway`: where a codespace's githostd reaches githost.
    pub fn new(gateway: Option<&str>) -> Self {
        Self {
            url: gateway.map(|g| format!("{}/saved-disk", g.trim_end_matches('/'))),
            again: AGAIN,
            limit: LIMIT,
            state: Arc::default(),
        }
    }

    /// Something was written that has to last. `tick` asks for the save.
    pub fn want(&self) {
        self.state.lock().unwrap().wanted = self.url.is_some();
    }

    /// Ask githost now, if a save is wanted, none is under way and the last one didn't just fail.
    pub fn tick(&self) {
        let Some(url) = self.url.clone() else { return };
        {
            let mut s = self.state.lock().unwrap();
            if !s.wanted || s.going || s.not_before.is_some_and(|at| Instant::now() < at) {
                return;
            }
            (s.wanted, s.going) = (false, true);
        }
        let (state, again, limit) = (self.state.clone(), self.again, self.limit);
        std::thread::spawn(move || {
            let http: ureq::Agent = ureq::Agent::config_builder()
                .timeout_connect(Some(Duration::from_secs(30)))
                .timeout_global(Some(limit))
                .build()
                .into();
            let saved = http.post(&url).send_empty();
            if let Err(e) = &saved {
                eprintln!("githostd: the disk wasn't saved, asking again: {e}");
            }
            let mut s = state.lock().unwrap();
            s.going = false;
            s.wanted |= saved.is_err();
            s.not_before = saved.is_err().then(|| Instant::now() + again);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_save_that_never_answers_is_asked_for_again() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let mut d = DiskSave::new(Some(&format!("http://{}", server.server_addr())));
        (d.again, d.limit) = (Duration::from_millis(50), Duration::from_millis(300));
        d.want();
        d.tick();
        // Taken, and never answered: held open to the end of the test.
        let _silent = server
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
        let again = (0..200).find_map(|_| {
            d.tick();
            server.recv_timeout(Duration::from_millis(25)).unwrap()
        });
        assert!(again.is_some(), "never asked again");
    }

    #[test]
    fn a_save_is_asked_for_once_again_for_what_came_during_it_and_after_a_failure() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let mut d = DiskSave::new(Some(&format!("http://{}/", server.server_addr())));
        d.again = Duration::from_millis(50);
        let next = |ms| server.recv_timeout(Duration::from_millis(ms)).unwrap();
        // Ticks until something is asked, as the runner does.
        let asked = || {
            (0..200).find_map(|_| {
                d.tick();
                next(25)
            })
        };
        d.tick();
        assert!(next(50).is_none(), "nothing is wanted yet");
        d.want();
        d.want();
        let first = asked().unwrap();
        assert_eq!(
            (first.method().as_str(), first.url()),
            ("POST", "/saved-disk")
        );
        // Wanted while it's being saved: not asked beside it, and asked after it.
        d.want();
        d.tick();
        assert!(next(50).is_none());
        first.respond(tiny_http::Response::empty(200)).unwrap();
        let second = asked().unwrap();
        second.respond(tiny_http::Response::empty(503)).unwrap();
        let third = asked().unwrap();
        third.respond(tiny_http::Response::empty(200)).unwrap();
        for _ in 0..4 {
            d.tick();
            assert!(next(50).is_none(), "saved, so not asked again");
        }
        // An agent's own machine has its home saved another way.
        let none = DiskSave::new(None);
        none.want();
        none.tick();
        assert!(!none.state.lock().unwrap().wanted);
    }
}
