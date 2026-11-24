from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
INIT = runpy.run_path(str(ROOT / "orca-new"))["init_project"]
MAIN = runpy.run_path(str(ROOT / "orca-update"))["main"]


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()


def commit(repo, message):
    git(repo, "add", ".")
    git(repo, "commit", "-qm", message)


class Update(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "harness"
        git(self.root, "clone", "-q", "--no-hardlinks", str(ROOT), str(self.source))
        self.projects = [self.root / "shop", self.root / "inventory"]
        for repo in self.projects:
            INIT(self.source, repo)
        src = self.source / "template"
        (src / "new-hook").write_text("#!/bin/sh\nexit 0\n")
        (src / "new-hook").chmod(0o755)
        (src / "docs/architecture/overview.md").write_text("# New starter overview\n")
        commit(self.source, "Add hook and refresh starter overview")

    def invoke(self, *args, reviewer=None):
        def decide(folder, paths):
            self.assertEqual(paths, ["new-hook"])
            return [{"path": p, "action": "upstream", "reason": "New file"} for p in paths], "Checked"
        def validate(project):
            for flags in ([], ["--check"]):
                subprocess.run(["bin/docs", "index", *flags], cwd=project, check=True)
        with patch.dict(MAIN.__globals__, SOURCE=self.source, ask=reviewer or decide, validate=validate), \
                patch.object(sys, "argv", ["orca-update", *map(str, args)]), redirect_stdout(StringIO()) as output:
            MAIN()
            return output.getvalue()

    def test_inspect_and_pin(self):
        first, second = self.projects
        self.assertEqual(json.loads(self.invoke("--source-ref", "HEAD^", "--inspect", first))[0]["status"], "current")
        (second / "draft").touch()
        rows = json.loads(self.invoke("--inspect", first, second))
        self.assertEqual([r["status"] for r in rows], ["update", "blocked"])
        self.assertEqual(rows[0]["files"], ["new-hook"])
        pinned = json.dumps({str(first): [rows[0]["branch"], rows[0]["head"]]})
        git(first, "switch", "-qc", "other")
        with self.assertRaisesRegex(ValueError, "Ветка или коммит"):
            self.invoke("--expect", pinned, first, reviewer=lambda *_: self.fail("Unexpected model call"))

    def test_update_and_retry(self):
        (self.projects[0] / "docs/architecture/overview.md").write_text("# Store architecture\n")
        commit(self.projects[0], "Record store architecture")
        before = [git(p, "rev-parse", "HEAD") for p in self.projects]
        self.invoke("--plan", *self.projects, reviewer=lambda *_: self.fail("Unexpected model call"))
        self.assertEqual([git(p, "rev-parse", "HEAD") for p in self.projects], before)
        self.invoke(*self.projects)
        for repo, parent in zip(self.projects, before):
            self.assertEqual(git(repo, "rev-parse", "HEAD^"), parent)
            self.assertTrue((repo / "new-hook").stat().st_mode & 0o100)
            self.assertEqual(git(repo, "status", "--porcelain"), "")
        self.assertEqual((self.projects[0] / "docs/architecture/overview.md").read_text(), "# Store architecture\n")
        updated = [git(p, "rev-parse", "HEAD") for p in self.projects]
        self.invoke(*self.projects, reviewer=lambda *_: self.fail("Unexpected model call"))
        self.assertEqual([git(p, "rev-parse", "HEAD") for p in self.projects], updated)

    def test_legacy_and_unrelated_repos(self):
        # This clone's first commit is exactly the template tree, as in legacy projects.
        legacy = self.root / "legacy"
        old = (self.projects[0] / ".orca-harness-version").read_text().strip()
        git(self.root, "clone", "-q", "--no-hardlinks", str(self.source), str(legacy))
        commit_id = git(legacy, "commit-tree", old, "-m", "Original template")
        git(legacy, "switch", "-qc", "legacy", commit_id)
        self.invoke(legacy)
        self.assertTrue((legacy / "new-hook").exists())
        with self.assertRaisesRegex(ValueError, "общий шаблон"):
            self.invoke(self.source)

    def test_late_preparation_failure_is_nonmutating(self):
        first, second = self.projects
        original = git(first, "rev-parse", "HEAD")
        def blocked(folder, paths):
            if git(folder / "project", "remote", "get-url", "origin") == second.as_uri():
                raise ValueError("needs a decision")
            return [{"path": p, "action": "upstream", "reason": "New file"} for p in paths], "Checked"
        with self.assertRaisesRegex(ValueError, "needs a decision"):
            self.invoke(first, second, reviewer=blocked)
        self.assertEqual(git(first, "rev-parse", "HEAD"), original)
        self.assertFalse((second / "new-hook").exists())
        (second / "in-progress").touch()
        with self.assertRaisesRegex(ValueError, "незакоммиченные"):
            self.invoke(first, second, reviewer=lambda *_: self.fail("Unexpected model call"))
