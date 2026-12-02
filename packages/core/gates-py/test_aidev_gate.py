import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import aidev_gate as g  # noqa: E402


def run_gate(name, check, ctx):
    buf = io.StringIO()
    code = None
    with redirect_stdout(buf):
        try:
            g.run(name, check, context=g.Context(ctx))
        except SystemExit as e:
            code = e.code
    return code, json.loads(buf.getvalue())


class RunTest(unittest.TestCase):
    def test_pass(self):
        code, out = run_gate("x", lambda c: [], {})
        self.assertEqual(code, 0)
        self.assertEqual(out["status"], "pass")

    def test_fail_with_findings(self):
        code, out = run_gate("x", lambda c: [g.Finding("a.py", 3, "minor", "m")], {})
        self.assertEqual(code, 1)
        self.assertEqual(out["findings"], [{"file": "a.py", "line": 3, "severity": "minor", "message": "m"}])

    def test_generator_check_and_bad_severity(self):
        def check(c):
            yield g.Finding("a", 1, "bogus", "m")
        code, out = run_gate("x", check, {})
        self.assertEqual((code, out["findings"][0]["severity"]), (1, "major"))

    def test_exception_is_env_error(self):
        def check(c):
            raise ValueError("boom")
        code, out = run_gate("x", check, {})
        self.assertEqual(code, 2)
        self.assertEqual(out["status"], "error")
        self.assertIn("boom", out["summary"])

    def test_changed_files_suffix(self):
        ctx = g.Context({"changed_files": [{"path": "a.py"}, {"path": "b.ts"}, {"path": "c.py"}]})
        self.assertEqual(ctx.changed_files(suffix=".py"), ["a.py", "c.py"])
        self.assertEqual(len(ctx.changed_files()), 3)

    def test_missing_context_env(self):
        with self.assertRaises(RuntimeError):
            g.load_context({})


class AddedLinesTest(unittest.TestCase):
    def git(self, *a):
        subprocess.run(["git"] + list(a), cwd=self.dir, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def write(self, text):
        with open(os.path.join(self.dir, "a.py"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.git("init", "-q")
        self.git("config", "user.email", "t@t")
        self.git("config", "user.name", "t")
        self.git("config", "commit.gpgsign", "false")
        self.write("one\ntwo\nthree\n")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.dir).decode().strip()

    def tearDown(self):
        self._tmp.cleanup()

    def test_added_lines_since_base(self):
        self.write("one\nNEW é\ntwo\nthree\nlast\n")
        self.git("commit", "-qam", "change")
        ctx = g.Context({"worktree": self.dir, "base_ref": self.base})
        self.assertEqual(list(ctx.added_lines("a.py")), [(2, "NEW é"), (5, "last")])

    def test_null_base_ref_all_lines(self):
        ctx = g.Context({"worktree": self.dir, "base_ref": None})
        self.assertEqual(list(ctx.added_lines("a.py")), [(1, "one"), (2, "two"), (3, "three")])
        self.assertEqual(list(ctx.added_lines("missing.py")), [])


if __name__ == "__main__":
    unittest.main()
