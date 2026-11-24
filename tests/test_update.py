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
MODULE = runpy.run_path(str(ROOT / "orca-update"))
MAIN = MODULE["main"]
ENTRY = MODULE["entry"]
VALIDATE = MODULE["validate"]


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

    def invoke(self, *args, reviewer=None, report=None):
        def decide(folder, paths):
            self.assertEqual(paths, ["new-hook"])
            return [{"path": p, "action": "upstream", "reason": "New file"} for p in paths], "Checked"
        def validate(project):
            for flags in ([], ["--check"]):
                subprocess.run(["bin/docs", "index", *flags], cwd=project, check=True)
        argv = ["orca-update", *map(str, args)]
        if report is not None:
            argv += ["--report", str(report)]
        with patch.dict(MAIN.__globals__, SOURCE=self.source, ask=reviewer or decide, validate=validate), \
                patch.object(sys, "argv", argv), redirect_stdout(StringIO()) as output:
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

    def test_released_version_survives_rewritten_history(self):
        first, second = self.projects
        self.invoke(first, second)
        released = git(self.source, "for-each-ref", "--format=%(refname:strip=3)", "refs/orca/releases").split()
        self.assertEqual(len(released), 2, released)
        # Replace the harness history with an unrelated root commit, as a rewrite would.
        git(self.source, "checkout", "-q", "--orphan", "rewritten")
        (self.source / "template/fresh").write_text("fresh\n")
        commit(self.source, "Rewritten history")
        before = [git(p, "rev-parse", "HEAD") for p in self.projects]
        def take(folder, paths):
            self.assertEqual(paths, ["fresh"])
            return [{"path": p, "action": "upstream", "reason": "Fresh"} for p in paths], "Checked"
        self.invoke("--source-ref", "rewritten", first, second, reviewer=take)
        for repo, parent in zip(self.projects, before):
            self.assertEqual(git(repo, "rev-parse", "HEAD^"), parent)
            self.assertTrue((repo / "fresh").exists())

    def test_report_records_progress_and_results(self):
        report = self.root / "report.json"
        self.invoke(*self.projects, report=report)
        data = json.loads(report.read_text())
        self.assertEqual(data["state"], "done")
        self.assertEqual([row["status"] for row in data["projects"]], ["updated", "updated"])
        self.assertEqual([row["name"] for row in data["projects"]], ["shop", "inventory"])
        self.assertTrue(all(len(row["commit"]) == 40 for row in data["projects"]))

    def test_report_records_failure(self):
        (self.projects[1] / "draft").touch()
        report = self.root / "report.json"
        argv = ["orca-update", "--report", str(report), *map(str, self.projects)]
        with patch.dict(MAIN.__globals__, SOURCE=self.source, ask=lambda *_: self.fail("Unexpected model call"),
                        validate=lambda *_: self.fail("Unexpected validation")), \
                patch.object(sys, "argv", argv), redirect_stdout(StringIO()):
            with self.assertRaises(SystemExit):
                ENTRY()
        data = json.loads(report.read_text())
        self.assertEqual(data["state"], "failed")
        self.assertIn("незакоммиченные", data["message"])
        self.assertEqual([row["status"] for row in data["projects"]], ["failed", "failed"])


class Validation(unittest.TestCase):
    def test_validation_exercises_review_selection(self):
        calls = []
        def run(command, **options):
            calls.append((command, options))
            return subprocess.CompletedProcess(command, 0, "", "")
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / ".git").mkdir()
            with patch.object(subprocess, "run", run):
                VALIDATE(project)
        commands = [command for command, _ in calls]
        self.assertEqual([c[c.index("bin/docs"):] for c in commands],
                         [["bin/docs", "index"], ["bin/docs", "index", "--check"],
                          ["bin/docs", "review", "--plan", "--all"]])
        self.assertTrue(all("--unshare-all" in c for c in commands))
        self.assertTrue(all("docs-review.lock" in " ".join(c) for c in commands))

    def test_validation_surfaces_the_failing_command(self):
        def run(command, **options):
            failing = command[-3:] == ["review", "--plan", "--all"]
            return subprocess.CompletedProcess(command, 1 if failing else 0, "",
                                              "Traceback\nValueError: Устаревшие пути" if failing else "")
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / ".git").mkdir()
            with patch.object(subprocess, "run", run):
                with self.assertRaisesRegex(ValueError, "bin/docs review --plan --all: ValueError: Устаревшие пути"):
                    VALIDATE(project)
