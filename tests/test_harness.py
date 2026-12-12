"""Exercise the installed entry point against disposable, independent Git worktrees."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

TEMPLATE = Path(__file__).resolve().parents[1] / "template"


class Harness(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "repo"
        shutil.copytree(TEMPLATE, self.root)
        self.log = Path(temp.name) / "calls"
        self.env = dict(os.environ, PATH=f"{temp.name}:{os.environ['PATH']}", CALLS=str(self.log), CODEX_HOME=temp.name)
        codex = Path(temp.name) / "codex"
        codex.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys
from datetime import datetime, timezone
if sys.argv[1:3] == ["debug", "models"]:
    with open(os.environ["CALLS"]+".discover", "a") as calls:
        print("catalog", file=calls)
    models = [dict(slug="gpt-6.10-astra", visibility="list", supported_in_api=True,
                   supported_reasoning_levels=[dict(effort="high")])]
    cache = dict(models=models, fetched_at=datetime.now(timezone.utc).isoformat())
    (pathlib.Path(os.environ['CODEX_HOME']) / 'models_cache.json').write_text(json.dumps(cache))
    print(json.dumps(cache))
    sys.exit()
print("model:", sys.argv[sys.argv.index("--model")+1], file=sys.stderr)
p = json.loads(sys.stdin.read().splitlines()[-1])
with open(os.environ['CALLS'], 'a') as calls:
    calls.write(p['path'] + '\\n')
if p.get('proposed'):
    answer = dict(status='verified', reason='Confirmed')
elif p.get('audit'):
    if 'LinkToMissing' in p['document']:
        page = p['document'].replace('STALE LinkToMissing', 'Fixed') + '\\n[gone](missing.md)\\n'
        answer = dict(status='fixed', document=page, reason='Matched the source')
    elif 'DropHeader' in p['document']:
        answer = dict(status='fixed', document='# Fixed\\n', reason='Matched the source')
    else:
        answer = dict(status='fixed', document='# Fixed\\n', reason='Matched the source')
elif 'STALE' in p['document']:
    answer = dict(status='outdated', reason='Wrong topic')
else:
    answer = dict(status='current', reason='Matches source')
if answer["status"] == "fixed":
    answer["changes"] = [dict(old=p["document"], new=answer.pop("document"))]
pathlib.Path(sys.argv[sys.argv.index('-o') + 1]).write_text(json.dumps(answer))
""")
        codex.chmod(0o755)
        self.cmd("git", "init", "-qb", "main")
        self.cmd("git", "config", "user.name", "Test")
        self.cmd("git", "config", "user.email", "test@example.org")
        self.write("services/auth/src/token.py", "TTL = 1\n")
        self.write("services/auth/README.md", "# Authentication\n")
        self.write("services/pay/README.md", "# Billing\n")
        self.write("docs/login.md", "# Login\n")
        with (self.root / "docs-map.yaml").open("a") as f:
            f.write('  docs/login.md:\n    grade: high\n    also_check_when: ["services/auth/**"]\n')
        self.cmd("bin/docs", "index")
        self.cmd("git", "add", ".")
        self.cmd("git", "commit", "-qm", "test base")
        self.cmd("git", "switch", "-qc", "feature")

    def cmd(self, *args, success=True):
        proc = subprocess.run(args, cwd=self.root, env=self.env, capture_output=True, text=True)
        if success:
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return proc

    def write(self, path, value):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(value)

    def test_one_catalog_per_run_and_explicit_override(self):
        discovery = Path(str(self.log) + ".discover")
        plan = self.cmd("bin/docs", "review", "--plan", "--all").stdout
        self.assertIn("Astra (auto)", plan)
        self.assertFalse(discovery.exists())
        report = self.cmd("bin/docs", "review", "--all", "--dry-run").stderr
        self.assertGreaterEqual(report.count("gpt-6.10-astra"), 2)
        self.assertEqual(discovery.read_text().splitlines(), ["catalog"])
        config = self.root / "docs-map.yaml"
        config.write_text(config.read_text().replace("family: astra", "model: custom-reviewer"))
        report = self.cmd("bin/docs", "review", "--all", "--dry-run").stderr
        self.assertIn("custom-reviewer", report)
        self.assertEqual(discovery.read_text().splitlines(), ["catalog"])

    def test_move_uses_both_modules_and_external_link(self):
        self.cmd("git", "mv", "services/auth/src/token.py", "services/pay/token.py")
        self.cmd("git", "commit", "-qm", "move")
        plan = self.cmd("bin/docs", "review", "--plan").stdout
        for doc in ["services/auth/README.md", "services/pay/README.md", "docs/login.md"]:
            self.assertIn(doc, plan)
        self.assertNotIn("overview.md", plan)
        self.assertIn("Выбрано документов: 3", plan)
        self.assertFalse(self.log.exists())

    def test_audit_edit_confirmation_and_index(self):
        self.write("services/auth/README.md", "STALE")
        self.write("services/auth/src/token.py", "TTL = 2\n")
        self.cmd("bin/docs", "review")
        self.assertEqual(self.log.read_text().splitlines().count("services/auth/README.md"), 3)
        self.assertEqual(self.log.read_text().splitlines().count("docs/login.md"), 1)
        self.assertEqual((self.root / "services/auth/src/token.py").read_text(), "TTL = 2\n")
        self.assertEqual((self.root / "services/auth/README.md").read_text(), "# Fixed\n")
        self.assertNotIn("DOCS_INDEX.md", self.cmd("bin/docs", "review", "--all", "--plan").stdout)

    def test_new_file_exact_grade_and_ignored_file(self):
        self.write(".gitignore", "ignored/\n")
        self.write("ignored/no.md", "Ignored")
        self.write("docs/architecture/data [v1].MDX", "New")
        self.assertNotEqual(self.cmd("bin/docs", "index", "--check", success=False).returncode, 0)
        self.cmd("bin/docs", "index")
        self.cmd("bin/docs", "index", "--check")
        index = (self.root / "DOCS_INDEX.md").read_text()
        self.assertIn("data%20%5Bv1%5D.MDX) — critical", index)
        self.assertNotIn("ignored", index)
        self.assertNotIn("DOCS_INDEX.md", self.cmd("bin/docs", "review", "--plan").stdout)

    def test_fix_that_links_to_a_missing_file_is_not_written(self):
        text = "# Auth\n\nSTALE LinkToMissing\n" + "[Token](src/token.py)\n" * 30
        self.write("services/auth/README.md", text)
        result = self.cmd("bin/docs", "review", success=False)
        self.assertIn("Не проверен", result.stdout)
        self.assertIn("missing.md", result.stdout)
        self.assertEqual((self.root / "services/auth/README.md").read_text(), text)

    def test_dry_run_patch_applies_to_dirty_pages_and_stale_index(self):
        tracked = "services/auth/README.md"
        self.write(tracked, "Staged text\n")
        self.cmd("git", "add", tracked)
        original = b"STALE in worktree\r\nMissing final newline"
        (self.root / tracked).write_bytes(original)
        new = 'services/auth/Guide "v2"\té.md'
        self.write(new, "STALE")
        (self.root / new).chmod(0o755)
        index = (self.root / "DOCS_INDEX.md").read_bytes()
        staged = self.cmd("git", "diff", "--cached").stdout

        result = subprocess.run(["bin/docs", "review", "--all", "--dry-run"], cwd=self.root, env=self.env,
                                capture_output=True, check=True)
        self.assertIn("Предложена правка", result.stderr.decode())
        self.assertTrue(result.stdout.startswith(b"diff --git "))
        self.assertNotIn("Выбрано".encode(), result.stdout)
        self.assertEqual((self.root / tracked).read_bytes(), original)
        self.assertEqual((self.root / new).read_bytes(), b"STALE")
        self.assertEqual((self.root / "DOCS_INDEX.md").read_bytes(), index)
        self.assertEqual(self.cmd("git", "diff", "--cached").stdout, staged)
        calls = self.log.read_bytes()
        patch = self.root.parent / "review.patch"
        patch.write_bytes(result.stdout)
        self.cmd("git", "apply", "--check", str(patch))
        self.cmd("git", "apply", str(patch))
        self.assertEqual((self.root / tracked).read_bytes(), b"# Fixed\n")
        self.assertEqual((self.root / new).read_bytes(), b"# Fixed\n")
        self.assertTrue((self.root / new).stat().st_mode & 0o100)
        self.assertEqual(self.cmd("git", "diff", "--cached").stdout, staged)
        self.cmd("bin/docs", "index", "--check")
        self.assertEqual(self.log.read_bytes(), calls)

    def test_dry_run_missing_index_and_unchecked_page(self):
        index = self.root / "DOCS_INDEX.md"
        index.unlink()
        page = "services/auth/README.md"
        self.write(page, "STALE LinkToMissing")
        result = self.cmd("bin/docs", "review", "--dry-run", success=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing.md", result.stderr)
        self.assertNotIn("missing.md", result.stdout)
        self.assertFalse(index.exists())
        patch = self.root.parent / "review.patch"
        patch.write_text(result.stdout)
        self.cmd("git", "apply", str(patch))
        self.cmd("bin/docs", "index", "--check")
        self.assertEqual((self.root / page).read_text(), "STALE LinkToMissing")
        self.write(page, "Current")
        self.assertEqual(self.cmd("bin/docs", "review", "--dry-run").stdout, "")

    def test_fix_that_drops_frontmatter_is_not_written(self):
        text = "---\nname: billing\ndescription: Billing guide\n---\n\nSTALE DropHeader\n"
        self.write("services/pay/README.md", text)
        self.write("services/pay/token.py", "LIMIT = 1\n")
        result = self.cmd("bin/docs", "review", success=False)
        self.assertIn("frontmatter", result.stdout)
        self.assertEqual((self.root / "services/pay/README.md").read_text(), text)

    def test_symlink_and_stale_map(self):
        (self.root / "link.md").symlink_to("services/auth/src/token.py")
        result = self.cmd("bin/docs", "review", success=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Не проверен", result.stdout)
        self.assertFalse(self.log.exists())
        (self.root / "docs/login.md").unlink()
        self.assertIn("docs/login.md", self.cmd("bin/docs", "index", success=False).stderr)


if __name__ == "__main__":
    unittest.main()
