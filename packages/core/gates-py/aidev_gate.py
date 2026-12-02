"""Helper for writing aidev gates in Python (B-040). Standard library only, Python >= 3.8.

    from aidev_gate import run, Finding

    def check(ctx):
        for f in ctx.changed_files(suffix=".py"):
            for n, line in ctx.added_lines(f):
                if "print(" in line:
                    yield Finding(f, n, "minor", "stray print()")

    run("no-debug-print", check)

`run` prints one JSON object (the gate contract) and exits 0 = pass, 1 = fail
(at least one finding), 2 = environment error (an exception in `check`, or an
unreadable context). aidev puts this directory on PYTHONPATH for gates with
`runtime: python`; nothing is copied into your repository.
"""
import json
import os
import subprocess
import sys

__all__ = ["Finding", "Context", "run", "fail", "env_error", "load_context"]

SEVERITIES = ("critical", "major", "minor")


class Finding(object):
    """One problem: file (repo-relative), line (1-based, 0 = unknown), severity, message."""

    def __init__(self, file="", line=0, severity="major", message=""):
        self.file = file
        self.line = line
        self.severity = severity if severity in SEVERITIES else "major"
        self.message = message

    def to_dict(self):
        return {"file": self.file, "line": int(self.line or 0), "severity": self.severity, "message": str(self.message)}


class Context(object):
    """Wraps the contract v2 JSON read from the file named by AIDEV_CONTEXT."""

    def __init__(self, data):
        self.data = data if isinstance(data, dict) else {}
        self.worktree = self.data.get("worktree") or os.getcwd()
        self.base_ref = self.data.get("base_ref")  # sha, or None (e.g. in a gate self-test)
        self.task = self.data.get("task") or {}
        self.stage = self.data.get("stage")
        self.iteration = self.data.get("iteration")
        self.plan = self.data.get("plan")
        self.review = self.data.get("review")
        self.previous_results = self.data.get("previous_results") or []

    def changed_files(self, suffix=None):
        """Paths of files changed in this iteration, optionally only those ending with `suffix`
        (a string or a tuple of strings)."""
        out = []
        for item in self.data.get("changed_files") or []:
            path = item.get("path") if isinstance(item, dict) else item
            if isinstance(path, str) and (suffix is None or path.endswith(suffix)):
                out.append(path)
        return out

    def added_lines(self, file):
        """Yield (line_number, text) for each line added to `file`.

        Uses `git diff <base_ref> -- <file>` in the worktree. When base_ref is null (self-test, no history)
        the current content of the file is used, so every line counts as added. A file that does not exist
        (deleted) yields nothing.
        """
        if not self.base_ref:
            full = os.path.join(self.worktree, file)
            if not os.path.isfile(full):
                return
            with open(full, "r", encoding="utf-8", errors="replace") as fh:
                for n, text in enumerate(fh.read().splitlines(), 1):
                    yield n, text
            return
        proc = subprocess.run(
            ["git", "diff", "--no-color", "--no-ext-diff", "-U0", str(self.base_ref), "--", file],
            cwd=self.worktree, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if proc.returncode != 0:
            raise RuntimeError("git diff failed: " + proc.stderr.decode("utf-8", "replace").strip())
        n = 0
        for raw in proc.stdout.decode("utf-8", "replace").splitlines():
            if raw.startswith("@@"):
                # @@ -a,b +c,d @@
                plus = raw.split("+", 1)[1].split(" ", 1)[0]
                n = int(plus.split(",")[0])
            elif raw.startswith("+++") or raw.startswith("---") or raw.startswith("\\"):
                continue
            elif raw.startswith("+"):
                yield n, raw[1:]
                n += 1


def load_context(env=None):
    """Read the context file named by AIDEV_CONTEXT; raises RuntimeError if unset or unreadable."""
    path = (env if env is not None else os.environ).get("AIDEV_CONTEXT")
    if not path:
        raise RuntimeError("AIDEV_CONTEXT is not set (was this gate started by aidev?)")
    with open(path, "r", encoding="utf-8") as fh:
        return Context(json.load(fh))


def _emit(name, status, summary, findings):
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # Windows consoles
    except Exception:
        pass
    sys.stdout.write(json.dumps({
        "gate": name, "status": status, "summary": summary,
        "findings": [f.to_dict() for f in findings],
    }, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def fail(name, summary, findings=()):
    """Print a failing result and exit 1."""
    _emit(name, "fail", summary, list(findings))
    sys.exit(1)


def env_error(name, summary):
    """Print an environment-error result (the gate could not run, not a code problem) and exit 2."""
    _emit(name, "error", summary, [])
    sys.exit(2)


def run(name, check, context=None):
    """Run `check(ctx)` (returns/yields Findings) and exit 0 (none) or 1 (some); any exception -> exit 2."""
    try:
        ctx = context if context is not None else load_context()
        findings = list(check(ctx) or [])
        for f in findings:
            if not isinstance(f, Finding):
                raise TypeError("check must yield Finding objects, got %r" % (f,))
    except Exception as exc:  # contract: any failure of the gate itself is an environment error
        env_error(name, "%s: %s" % (type(exc).__name__, exc))
        return
    if findings:
        fail(name, "%d finding(s)" % len(findings), findings)
    _emit(name, "pass", "ok", [])
    sys.exit(0)
