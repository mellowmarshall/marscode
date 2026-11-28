// The stage stamper (PLAYBOOK §14): each line a judged CI step prints, stdout and stderr in one
// pipe, as `  +SSSS.sss | <line>`, so the CI run judge can measure its suites. A port of the
// legacy sq_ci_stamp.py, run with the host's python3 (a base tool) next to the step.

/** The stamper program for `python3 -c STAMP_PY -- CMD...`; its exit status is CMD's. */
export const STAMP_PY = `import os, signal, subprocess, sys, threading, time
t0 = time.monotonic(); out = sys.stdout.buffer; lock = threading.Lock()
def line(raw):
    with lock:
        out.write(("  +%9.3f | " % (time.monotonic() - t0)).encode() + raw + (b"" if raw.endswith(b"\\n") else b"\\n")); out.flush()
cmd = sys.argv[2:] if sys.argv[1:2] == ["--"] else sys.argv[1:]
try:
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, close_fds=False)
except OSError as e:
    line(("stamp: cannot run %s: %s" % (cmd[0] if cmd else "", e)).encode()); sys.exit(127)
ending = threading.Event()
def end_after_cmd():
    p.wait(); time.sleep(1.0)
    with lock: out.flush()
    os._exit(128 - p.returncode if p.returncode < 0 else p.returncode)
def forward(n, _f):
    try: p.send_signal(n)
    except OSError: pass
    if not ending.is_set():
        ending.set(); threading.Thread(target=end_after_cmd, daemon=True).start()
for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP): signal.signal(s, forward)
for raw in iter(p.stdout.readline, b""): line(raw)
rc = p.wait()
sys.exit(128 - rc if rc < 0 else rc)
`;

/** A local argv run under the stamper. */
export function stampedArgv(argv: ReadonlyArray<string>): ReadonlyArray<string> {
  return ["python3", "-c", STAMP_PY, "--", ...argv];
}
