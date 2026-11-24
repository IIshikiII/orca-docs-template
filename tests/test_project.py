import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest


class Project(unittest.TestCase):
    def test_panel_worker_registers_the_created_project_in_cli_mode(self):
        launcher = Path(__file__).resolve().parents[1] / "orca-new"
        with tempfile.TemporaryDirectory() as tmp:
            cli = Path(tmp) / "orca-ide"
            cli.write_text('#!/bin/sh\nset -eu\ntest -z "${ELECTRON_RUN_AS_NODE+x}"\n'
                           'test "$*" = "repo add --environment local --path $HOME/Work/Orca/Example"\n'
                           'test -f "$6/.orca-harness-version"\n')
            cli.chmod(0o755)
            env = dict(os.environ, HOME=tmp, PATH=f"{tmp}:{os.environ['PATH']}", ELECTRON_RUN_AS_NODE="1",
                       GIT_AUTHOR_NAME="Test", GIT_COMMITTER_NAME="Test", GIT_AUTHOR_EMAIL="test@example.org",
                       GIT_COMMITTER_EMAIL="test@example.org")
            result = subprocess.run([launcher, "Example"], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_template_creates_independent_project_and_worktree(self):
        source = Path(__file__).resolve().parents[1]
        init = runpy.run_path(str(source / "orca-new"))["init_project"]
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "Work" / "Orca" / "Example project"
            init(source, repo)
            with self.assertRaises(FileExistsError):
                init(source, repo)
            self.assertEqual(subprocess.check_output(["git", "remote"], cwd=repo), b"")
            self.assertEqual(subprocess.check_output(["git", "rev-list", "--count", "main"], cwd=repo), b"1\n")
            wt = Path(tmp) / "task"
            subprocess.run(["git", "worktree", "add", "-q", str(wt)], cwd=repo, check=True)
            subprocess.run(["bin/docs", "index", "--check"], cwd=wt, check=True)
            self.assertEqual(subprocess.check_output(["git", "status", "--porcelain"], cwd=wt), b"")
