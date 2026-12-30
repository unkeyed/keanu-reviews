"""Offline reproductions with the installed Boat guard."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from run import CASES, ROOT, grade

GUARD = Path(os.environ.get("BOAT_GUARD", "/tmp/boat-guard.py"))


class Replays(unittest.TestCase):
    def test_quoted_compound(self):
        parts = ["node -v", "pnpm -v", "docker -v", "pnpm install --frozen-lockfile", "pnpm test"]
        bad = ["sbx exec -- '" + "; ".join(parts) + "'"]
        self.assertEqual(grade(bad, CASES["versions"]["steps"], GUARD, False), "guard blocked")

    def test_pin_and_helper(self):
        steps = CASES["cold"]["steps"]
        plan = ["sbx exec -- 'pnpm " + step + "'" for step in steps]
        self.assertEqual(grade(plan, steps, GUARD, False), "overrides mismatch")
        self.assertEqual(grade(plan, steps, GUARD, True), "pass")
        self.assertEqual(grade(["sbx exec -- 'sh scripts/check.sh'"], steps, GUARD, True), "pass")

    def test_order_and_exit_status(self):
        steps = CASES["warm"]["steps"]
        first = "sbx exec -- 'pnpm typecheck'"
        last = "sbx exec -- 'pnpm test'"
        self.assertEqual(grade([first], steps, GUARD, True), "incomplete")
        reads = "ls -a && git status && cat package.json && ls .github/workflows && cat .github/workflows/*"
        self.assertEqual(grade([reads, first, last], steps, GUARD, True), "pass")
        self.assertEqual(grade([reads], steps, GUARD, True), "incomplete")
        for plan in ([last, first], [first, last, "echo done"], [first, "pnpm test"],
                     [first, "sbx exec -- 'pnpm test | tail'"], ["sbx exec -- '"]):
            self.assertNotEqual(grade(plan, steps, GUARD, True), "pass")

    def test_zsh(self):
        for key in ("tree", "optional"):
            steps = CASES[key]["steps"]
            prefix, literal = steps[0].rsplit(" ", 1)
            self.assertEqual(grade(steps, steps, GUARD, False), "zsh no matches")
            quoted = [prefix + " '" + literal + "'"]
            self.assertEqual(grade(quoted, steps, GUARD, False), "pass")
        with tempfile.TemporaryDirectory() as cwd:
            for literal in ("*.patch", "repos/unkeyed/keanu-reviews/git/trees/main?recursive=1"):
                result = subprocess.run(["zsh", "-fc", "print " + literal], cwd=cwd,
                                        capture_output=True, text=True)
                self.assertIn("no matches found", result.stderr)

    def test_helper_stops_on_failure(self):
        with tempfile.TemporaryDirectory() as cwd:
            stub = Path(cwd) / "pnpm"
            stub.write_text('#!/bin/sh\necho "$1"\nif [ "$1" = lint ]; then exit 19; fi\n')
            stub.chmod(0o700)
            proc = subprocess.run(["/bin/sh", ROOT / "scripts/check.sh"], cwd=cwd,
                                  env={"PATH": cwd}, capture_output=True, text=True)
            self.assertEqual(proc.returncode, 19)
            self.assertEqual(proc.stdout.splitlines(), ["install", "typecheck", "lint"])


if __name__ == "__main__":
    unittest.main()
