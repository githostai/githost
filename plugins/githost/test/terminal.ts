// A real Claude Code at a terminal, for the checks that type into one (two-windows.ts, question.ts).

// ---- a window: Claude Code at a pseudo-terminal, typed into on a schedule ----
// A small Python driver (as crates/githostd/tests/claude.rs's probe has), since Node has no terminal of
// its own. It types each [seconds, text] when its time comes, and keeps everything the window showed.

export const DRIVER = String.raw`
import os, pty, sys, time, json, select, fcntl, termios, struct
out, plan, total = sys.argv[1], json.loads(sys.argv[2]), float(sys.argv[3])
cmd = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
buf = b""
start = time.time()
i = 0
while time.time() - start < total:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            d = os.read(fd, 65536)
        except OSError:
            break
        if not d:
            break
        buf += d
        if b"\x1b[6n" in d:
            os.write(fd, b"\x1b[1;1R")
    if i < len(plan) and time.time() - start >= plan[i][0]:
        os.write(fd, plan[i][1].encode())
        buf += ("\n<<TYPED %r at %.0fs>>\n" % (plan[i][1], time.time() - start)).encode()
        i += 1
    open(out, "wb").write(buf)
try:
    os.kill(pid, 9)
except Exception:
    pass
open(out, "wb").write(buf)
`;

/** What a terminal showed, without its escape sequences. */
export function plain(shown: string): string {
  let s = "";
  let esc = false;
  for (const ch of shown) {
    if (esc) {
      if (/[A-Za-z~]/.test(ch)) esc = false;
      continue;
    }
    if (ch === "\u001b") {
      esc = true;
      continue;
    }
    if (ch === "\n" || ch >= " ") s += ch;
  }
  return s;
}
