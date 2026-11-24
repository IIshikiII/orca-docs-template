from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
INSTALL = runpy.run_path(str(ROOT / "orca-update"))["install_hooks"]


def git(repo, *args, check=True):
    run = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)
    if check and run.returncode:
        raise AssertionError(run.stderr or run.stdout)
    return run


class Hooks(unittest.TestCase):
    """The installed guards refuse rewrites that would drop a released version from history."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name) / "harness"
        self.repo.mkdir()
        shutil.copytree(ROOT / "hooks", self.repo / "hooks")
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "config", "user.name", "Test")
        git(self.repo, "config", "user.email", "test@example.org")
        self.write("template/one", "1\n")
        self.commit("Base")
        self.parent = self.head()
        self.write("template/one", "2\n")
        self.commit("Release")
        self.release = git(self.repo, "rev-parse", "HEAD:template").stdout.strip()
        git(self.repo, "update-ref", f"refs/orca/releases/{self.release}", "HEAD")
        self.notice = INSTALL(self.repo)

    def write(self, path, value):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(value)

    def commit(self, message):
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", message)

    def head(self):
        return git(self.repo, "rev-parse", "HEAD").stdout.strip()

    def test_install_is_idempotent_and_shared(self):
        self.assertIn("установлена", self.notice)
        for name in ("pre-rebase", "pre-commit"):
            target = self.repo / ".git/hooks" / name
            self.assertTrue(target.stat().st_mode & 0o100, name)
        self.assertFalse((self.repo / ".git/hooks").is_symlink())
        self.assertIsNone(INSTALL(self.repo))

    def test_ordinary_commit_and_merge_allowed(self):
        self.write("template/three", "3\n")
        self.commit("Next")
        git(self.repo, "switch", "-qc", "side")
        self.write("template/four", "4\n")
        self.commit("Side")
        git(self.repo, "switch", "-q", "main")
        git(self.repo, "merge", "-q", "--no-edit", "side")
        self.assertIn("Side", git(self.repo, "log", "-1", "--format=%s").stdout)

    def test_amend_that_changes_template_is_refused(self):
        self.write("template/one", "changed\n")
        git(self.repo, "add", ".")
        run = git(self.repo, "commit", "--amend", "-qm", "Rewritten", check=False)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn(self.release, run.stderr)
        self.assertEqual(git(self.repo, "log", "-1", "--format=%s").stdout.strip(), "Release")

    def test_message_only_amend_is_allowed(self):
        git(self.repo, "commit", "--amend", "-qm", "Renamed")
        self.assertEqual(git(self.repo, "log", "-1", "--format=%s").stdout.strip(), "Renamed")

    def test_rebase_over_release_is_refused(self):
        self.write("template/three", "3\n")
        self.commit("Next")
        # A plain rebase onto an ancestor is a no-op; force it to replay the released commit.
        run = git(self.repo, "rebase", "--force-rebase", self.parent, check=False)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn(self.release, run.stdout + run.stderr)
        self.assertEqual(git(self.repo, "rev-list", "--count", "HEAD").stdout.strip(), "3")

    def test_rebase_without_released_commits_is_allowed(self):
        git(self.repo, "switch", "-qc", "topic", self.parent)
        self.write("template/side", "side\n")
        self.commit("Side")
        git(self.repo, "rebase", "main")
        self.assertEqual(git(self.repo, "log", "-1", "--format=%s").stdout.strip(), "Side")

    def test_foreign_hook_is_reported_not_replaced(self):
        target = self.repo / ".git/hooks/pre-commit"
        target.write_text("#!/bin/sh\n# mine\nexit 0\n")
        notice = INSTALL(self.repo)
        self.assertIn("pre-commit", notice)
        self.assertIn("# mine", target.read_text())


if __name__ == "__main__":
    unittest.main()
