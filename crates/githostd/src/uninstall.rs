//! What takes githost-runner itself off a computer, by how it was installed: the ways docs/using/computers.md gives.

use crate::util::Real;
use std::path::Path;

/// What deletes `program`, in a sentence for the person whose home is `person`. None where none of the installers put
/// it there, as in a codespace or a build's own folder: it isn't githost-runner's to say what else is in that place.
pub fn how(program: &Path, person: &Path) -> Option<String> {
    let real = program.real().unwrap_or_else(|_| program.to_path_buf());
    // Homebrew keeps each version in its Cellar, and links to it.
    if real.components().any(|c| c.as_os_str() == "Cellar") {
        return Some("To delete it, run: brew uninstall githost-runner".into());
    }
    let is = |put: &Path| put.real().is_ok_and(|p| p == real);
    if cfg!(windows) {
        let local = std::env::var_os("LOCALAPPDATA")?;
        let put = Path::new(&local).join("Programs/githost-runner/githost-runner.exe");
        return is(&put).then(|| {
            "To delete it, uninstall githost-runner under Settings › Apps › Installed apps.".into()
        });
    }
    is(&person.join(".local/bin/githost-runner"))
        .then(|| "To delete it, run: rm ~/.local/bin/githost-runner".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::how;

    #[test]
    fn says_what_undoes_each_installer() {
        let top = std::env::temp_dir().join(format!("githostd-uninstall-{}", crate::util::uuid()));
        let (bin, cellar) = (
            top.join("ada/.local/bin"),
            top.join("brew/Cellar/githost-runner/1/bin"),
        );
        let (links, other) = (top.join("brew/bin"), top.join("build"));
        for d in [&bin, &cellar, &links, &other] {
            std::fs::create_dir_all(d).unwrap();
        }
        for d in [&bin, &cellar, &other] {
            std::fs::write(d.join("githost-runner"), "").unwrap();
        }
        let link = links.join("githost-runner");
        std::os::unix::fs::symlink(cellar.join("githost-runner"), &link).unwrap();
        let said = |p: &std::path::Path| how(p, &top.join("ada"));
        let brew = Some("To delete it, run: brew uninstall githost-runner".to_string());
        assert_eq!(said(&link), brew);
        assert_eq!(said(&cellar.join("githost-runner")), brew);
        assert_eq!(
            said(&bin.join("githost-runner")).as_deref(),
            Some("To delete it, run: rm ~/.local/bin/githost-runner")
        );
        assert_eq!(said(&other.join("githost-runner")), None);
        std::fs::remove_dir_all(&top).unwrap();
    }
}
