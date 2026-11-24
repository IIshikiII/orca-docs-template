from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest


class Project(unittest.TestCase):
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
