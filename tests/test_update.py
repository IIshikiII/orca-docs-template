from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import runpy
import shutil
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
        with patch.dict(MAIN.__globals__, SOURCE=self.source, resolve=lambda _: "gpt-6.10-astra",
                        ask=lambda f, p, model: (reviewer or decide)(f, p), validate=validate), \
                patch.object(sys, "argv", argv), redirect_stdout(StringIO()) as output:
            MAIN()
            return output.getvalue()

    def test_resolve_once_after_preflight_and_fail_without_stamping(self):
        first, second = self.projects
        report = self.root / "resolution"
        heads = [git(repo, "rev-parse", "HEAD") for repo in self.projects]
        def resolve(efforts):
            self.assertEqual(efforts, {"high"})
            calls.append("discovery")
            raise ValueError("No verified Astra")
        calls = []
        with patch.dict(MAIN.__globals__, SOURCE=self.source, resolve=resolve):
            for flag in ("--plan", "--inspect"):
                with patch.object(sys, "argv", ["orca-update", flag, str(first)]), redirect_stdout(StringIO()):
                    MAIN()
            self.assertEqual(calls, [])
            with patch.object(sys, "argv", ["orca-update", "--report", str(report), str(first), str(second)]), \
                    redirect_stdout(StringIO()), self.assertRaisesRegex(ValueError, "No verified Astra"):
                MAIN()
        self.assertEqual(calls, ["discovery"])
        self.assertEqual([git(repo, "rev-parse", "HEAD") for repo in self.projects], heads)
        self.assertIn("No verified Astra", json.loads(report.read_text())["message"])

    def test_role_migration_preserves_override_and_comments(self):
        for side in ("before", "project", "after"):
            (self.root / side).mkdir()
        old = "reviewers:\n  critical: {model: inherited, effort: high}\n"
        (self.root / "before/docs-map.yaml").write_text(old)
        (self.root / "after/docs-map.yaml").write_text(old.replace("model: inherited", "family: astra"))
        for pinned in (False, True):
            config = old.replace("high", "xhigh") + "# custom\ngrade_rules: {'docs/**': critical}\n"
            if pinned:
                config = config.replace("inherited", "custom")
            (self.root / "project/docs-map.yaml").write_text(config)
            choice = dict(path="docs-map.yaml", action="upstream")
            MODULE["preserve"](self.root, [choice])
            MODULE["apply_choices"](self.root / "project", self.root / "after", [choice])
            self.assertEqual((self.root / "project/docs-map.yaml").read_text(),
                             config.replace("model: inherited", "family: astra"))

    def test_conflicting_project_policy_cannot_be_discarded(self):
        for side, body in [("before", "before"), ("project", "keep local"), ("after", "after")]:
            (self.root / side).mkdir()
            (self.root / side / "AGENTS.md").write_text(body)
        with self.assertRaisesRegex(ValueError, "локальные"):
            MODULE["preserve"](self.root, [dict(path="AGENTS.md", action="adapt", content="after")])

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

    def test_unchanged_pristine_paths_block_the_stamp(self):
        project = self.root / "other-format"
        shutil.copytree(self.projects[0], project, ignore=shutil.ignore_patterns(".git"))
        other_format = "sha256" if git(self.source, "rev-parse", "--show-object-format") == "sha1" else "sha1"
        git(project, "init", "-qb", "main", f"--object-format={other_format}")
        commit(project, "Install template in an independent repository")
        src = self.source / "template"
        reviewer = "tools/docs/reviewer.py"
        with (src / reviewer).open("a") as file:
            file.write("\n# New review behavior\n")
        (src / "AGENTS.md").unlink()
        (src / "docs-map.yaml").chmod(0o755)
        commit(self.source, "Modify, delete and change a file mode")
        def skip(folder, paths):
            choices = [dict(path=p, action="keep", content="", reason="Keep local") for p in paths]
            for choice in choices:
                if choice["path"] == reviewer:
                    choice.update(action="adapt", content=(folder / "before" / reviewer).read_text())
            return choices, "Simulated incomplete integration"
        head = git(project, "rev-parse", "HEAD")
        with self.assertRaisesRegex(ValueError, "Пропущены изменения шаблона") as error:
            self.invoke(project, reviewer=skip)
        for path in [reviewer, "AGENTS.md", "docs-map.yaml", "new-hook"]:
            self.assertIn(path, str(error.exception))
        self.assertEqual(git(project, "rev-parse", "HEAD"), head)
        self.assertEqual(git(self.source, "for-each-ref", "refs/orca/releases"), "")

    def test_local_equivalents_can_be_kept_and_new_files_adapted(self):
        project = self.projects[0]
        (project / "docs-map.yaml").chmod(0o755)
        commit(project, "Customize file mode")
        with (self.source / "template/docs-map.yaml").open("a") as file:
            file.write("\n# Upstream revision\n")
        commit(self.source, "Update the map")
        def integrate(folder, paths):
            return [dict(path="docs-map.yaml", action="keep", reason="Local equivalent"),
                    dict(path="new-hook", action="adapt", content="#!/bin/sh\necho ready\n", reason="Local hook")], "Integrated"
        self.invoke(project, reviewer=integrate)
        self.assertNotIn("Upstream revision", (project / "docs-map.yaml").read_text())
        self.assertTrue((project / "docs-map.yaml").stat().st_mode & 0o100)
        self.assertEqual((project / "new-hook").read_text(), "#!/bin/sh\necho ready\n")
        self.assertEqual(json.loads(self.invoke("--inspect", project))[0]["status"], "current")

    def test_warns_only_for_a_dirty_default_source_and_keeps_json_clean(self):
        (self.source / "template/draft").write_text("uncommitted\n")
        with redirect_stderr(StringIO()) as warnings:
            rows = json.loads(self.invoke("--inspect", self.projects[0]))
        self.assertIn("незакоммиченные", warnings.getvalue())
        self.assertIn(git(self.source, "rev-parse", "HEAD")[:12], warnings.getvalue())
        self.assertNotIn("draft", rows[0]["files"])
        with redirect_stderr(StringIO()) as warnings:
            self.invoke("--source-ref", "HEAD", "--plan", self.projects[0])
        self.assertEqual(warnings.getvalue(), "")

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
        report = self.root / "report.json"
        def blocked(folder, paths):
            if git(folder / "project", "remote", "get-url", "origin") == second.as_uri():
                raise ValueError("needs a decision")
            return [{"path": p, "action": "upstream", "reason": "New file"} for p in paths], "Checked"
        with self.assertRaisesRegex(ValueError, "needs a decision"):
            self.invoke(first, second, reviewer=blocked, report=report)
        rows = json.loads(report.read_text())["projects"]
        self.assertEqual([row["status"] for row in rows], ["skipped", "failed"])
        self.assertIn("подготовлен", rows[0]["reason"])
        self.assertEqual(rows[1]["reason"], "needs a decision")
        self.assertEqual(git(self.source, "for-each-ref", "refs/orca/releases"), "")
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
        def decide(folder, paths):
            rows = json.loads(report.read_text())["projects"]
            active = [row for row in rows if row.get("stage") == "Astra подбирает изменения"]
            self.assertEqual(len(active), 1)
            self.assertEqual((active[0]["stepsDone"], active[0]["stepsTotal"]), (1, 4))
            return [dict(path=p, action="upstream", reason="New file") for p in paths], "Checked"
        self.invoke(*self.projects, report=report, reviewer=decide)
        data = json.loads(report.read_text())
        self.assertEqual(data["state"], "done")
        self.assertEqual({r["model"] for r in data["projects"]}, {"gpt-6.10-astra"})
        self.assertTrue(all(row["stepsDone"] == row["stepsTotal"] == 4 for row in data["projects"]))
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
        self.assertEqual([row["status"] for row in data["projects"]], ["skipped", "failed"])
        self.assertIn("до подготовки", data["projects"][0]["reason"])
        self.assertIn("незакоммиченные", data["projects"][1]["reason"])

    def test_late_apply_failure_keeps_applied_commits_and_marks_waiting_projects(self):
        first, second = self.projects
        third = self.root / "third"
        git(self.root, "clone", "-q", str(first), str(third))
        old = git(second, "rev-parse", "HEAD")
        third_head = git(third, "rev-parse", "HEAD")
        # Clean ignores this local file, but the final merge must preserve it.
        with (second / ".git/info/exclude").open("a") as file:
            file.write("\nnew-hook\n")
        (second / "new-hook").write_text("local file\n")
        report = self.root / "report.json"
        with self.assertRaises(ValueError):
            self.invoke(first, second, third, report=report)
        result = json.loads(report.read_text())
        self.assertEqual(result["state"], "failed")
        rows = result["projects"]
        self.assertEqual([row["status"] for row in rows], ["updated", "failed", "skipped"])
        self.assertEqual(rows[0]["commit"], git(first, "rev-parse", "HEAD"))
        self.assertIn("new-hook", rows[1]["reason"])
        self.assertIn("подготовлен", rows[2]["reason"])
        self.assertEqual(git(second, "rev-parse", "HEAD"), old)
        self.assertEqual(git(third, "rev-parse", "HEAD"), third_head)
        self.assertEqual((second / "new-hook").read_text(), "local file\n")
        new = git(self.source, "rev-parse", "HEAD:template")
        self.assertEqual(git(self.source, "rev-parse", f"refs/orca/releases/{new}"), git(self.source, "rev-parse", "HEAD"))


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
                          ["bin/docs", "review", "--plan", "--all"],
                          ["bin/docs", "review", "--plan", "--base", "HEAD"]])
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
