//! Whether a person's codespace stands by for their agents, as githostd keeps it (program#474).
//!
//! githost's record decides, and has a number that goes up with each choice. One made here is said to
//! githost with the number it saw, and githost takes it only if that's still the number. So a disk brought
//! back from before a press on the page can't undo the press with a choice it never got to say. Every
//! answer has the choice as it stands, and this machine does that.
//!
//! A choice is owed until githost answers, and is kept on the disk meanwhile. One githost may have had
//! already, its answer lost, is said again before the next: otherwise the next would name a number that's
//! gone, and be refused though it's the newest.

use serde::{Deserialize, Serialize};

/// The choice as githost has it, with its number.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stands {
    pub on: bool,
    pub choice: u64,
}

/// A choice made here, as it's said: `saw` is the number of the one before it.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Chose {
    pub on: bool,
    pub saw: u64,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq, Eq)]
#[serde(default)]
pub struct Choice {
    /// What this machine does: the last thing chosen here, or what githost has said since.
    pub on: bool,
    /// The number githost last gave.
    number: u64,
    /// Made here and not answered, oldest first: two at most.
    owed: Vec<bool>,
    /// The first of them has been said at least once.
    sent: bool,
}

impl Choice {
    /// Its person chose, here and now.
    pub fn choose(&mut self, on: bool) {
        self.on = on;
        self.owed.truncate(usize::from(self.sent));
        self.owed.push(on);
    }

    pub fn owes(&self) -> bool {
        !self.owed.is_empty()
    }

    /// What to say to githost now. Kept on the disk as said before it is.
    pub fn say(&mut self) -> Option<Chose> {
        let on = *self.owed.first()?;
        self.sent = true;
        Some(Chose {
            on,
            saw: self.number,
        })
    }

    /// githost's answer to what was said. `again`: refused, the newest is worth saying once more, since it
    /// was made just now by somebody in front of it. Whether there's more to say.
    pub fn answered(&mut self, stands: Stands, again: bool) -> bool {
        let taken =
            self.owed.first() == Some(&stands.on) && stands.choice == self.number.wrapping_add(1);
        let newest = self.owed.last().copied();
        self.number = stands.choice;
        self.sent = false;
        if newest.is_none_or(|on| on == stands.on) {
            self.owed.clear();
        } else if taken {
            self.owed.remove(0);
        } else if again {
            self.owed.drain(..self.owed.len() - 1);
        } else {
            self.owed.clear();
        }
        if !self.owes() {
            self.on = stands.on;
        }
        self.owes()
    }

    /// The choice as it stands, heard with nothing said: older word than what's known changes nothing, and
    /// neither does any while a choice made here is owed.
    pub fn heard(&mut self, stands: Stands) {
        if !self.owes() && stands.choice >= self.number {
            (self.on, self.number) = (stands.on, stands.choice);
        }
    }

    /// githost keeps no choice for this one, so what was chosen here stands.
    pub fn alone(&mut self) {
        self.owed.clear();
        self.sent = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// githost's side, as its queue has it (apps/repo's codespace/standing-by.ts).
    struct Githost(Stands);
    impl Githost {
        fn new(on: bool, choice: u64) -> Githost {
            Githost(Stands { on, choice })
        }
        fn press(&mut self, on: bool) {
            self.0 = Stands {
                on,
                choice: self.0.choice + 1,
            };
        }
        fn take(&mut self, c: Chose) -> Stands {
            if c.saw == self.0.choice && c.on != self.0.on {
                self.press(c.on);
            }
            self.0
        }
    }
    /// Say everything owed, as `Runner::report` does.
    fn settle(c: &mut Choice, g: &mut Githost, live: bool) {
        let mut again = live;
        while let Some(said) = c.say() {
            let refused_once = again;
            if !c.answered(g.take(said), refused_once) {
                break;
            }
            again = false;
        }
    }
    fn knowing(on: bool, number: u64) -> Choice {
        let mut c = Choice::default();
        c.heard(Stands { on, choice: number });
        c
    }

    #[test]
    fn a_choice_is_taken_and_owes_nothing_after() {
        let (mut c, mut g) = (knowing(false, 0), Githost::new(false, 0));
        c.choose(true);
        settle(&mut c, &mut g, true);
        assert!(c.on && !c.owes());
        assert_eq!(
            g.0,
            Stands {
                on: true,
                choice: 1
            }
        );
    }

    #[test]
    fn one_whose_answer_was_lost_is_said_again_and_the_next_still_counts() {
        let (mut c, mut g) = (knowing(true, 4), Githost::new(true, 4));
        c.choose(false);
        g.take(c.say().unwrap()); // taken as 5, and the answer never came
        c.choose(true);
        // Kept over a restart, so nobody is in front of it.
        let mut c: Choice = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        settle(&mut c, &mut g, false);
        assert_eq!(
            g.0,
            Stands {
                on: true,
                choice: 6
            }
        );
        assert!(c.on && !c.owes());
    }

    #[test]
    fn two_made_before_either_was_said_are_one() {
        let (mut c, mut g) = (knowing(true, 4), Githost::new(true, 4));
        c.choose(false);
        c.choose(true);
        settle(&mut c, &mut g, false);
        assert_eq!(
            g.0,
            Stands {
                on: true,
                choice: 4
            }
        );
    }

    #[test]
    fn a_stop_an_old_disk_brings_back_loses_to_a_later_press() {
        let (mut c, mut g) = (knowing(true, 1), Githost::new(true, 1));
        c.choose(false);
        g.press(false);
        g.press(true);
        settle(&mut c, &mut g, false);
        assert_eq!(
            g.0,
            Stands {
                on: true,
                choice: 3
            }
        );
        assert!(c.on && !c.owes());
    }

    #[test]
    fn one_made_just_now_is_said_once_more_with_the_number_it_was_answered() {
        let (mut c, mut g) = (knowing(true, 1), Githost::new(true, 1));
        g.press(false); // which this machine hasn't heard
        c.choose(true);
        settle(&mut c, &mut g, true);
        assert_eq!(
            g.0,
            Stands {
                on: true,
                choice: 3
            }
        );
        // Refused twice, the page won in between.
        c.choose(false);
        c.say();
        assert!(c.answered(
            Stands {
                on: true,
                choice: 5
            },
            true
        ));
        c.say();
        assert!(!c.answered(
            Stands {
                on: true,
                choice: 6
            },
            false
        ));
        assert!(c.on && !c.owes());
    }

    #[test]
    fn older_word_changes_nothing() {
        let mut c = knowing(true, 5);
        c.heard(Stands {
            on: false,
            choice: 4,
        });
        assert!(c.on);
        c.heard(Stands {
            on: false,
            choice: 6,
        });
        assert!(!c.on);
        c.choose(true);
        c.heard(Stands {
            on: false,
            choice: 7,
        });
        assert!(
            c.on && c.owes(),
            "what's owed is said before anything is heard"
        );
    }
}
