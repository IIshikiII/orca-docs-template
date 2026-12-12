"""Exercise retrieval and write guards without network access or real account state."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "template/tools/docs"))
import astra
from catalog import Catalog
from evidence import Evidence, verify
import reviewer


def model(version, level="high", visibility="list"):
    return dict(slug=f"gpt-{version}-astra", visibility=visibility, supported_in_api=True,
                supported_reasoning_levels=[dict(effort=level)])


class Resolution(unittest.TestCase):
    def test_numeric_supported_public_versions_only(self):
        entries = [model("6.2"), model("6.3"), model("6.9"), model("6.10"),
                   model("7", "low"), model("9", visibility="hide"), model("10-preview"),
                   dict(model("11"), supported_in_api=False)]
        self.assertEqual(astra.choose(entries, {"high"}), "gpt-6.10-astra")
        self.assertEqual(astra.choose(entries + [model("7")], {"high"}), "gpt-7-astra")
        with self.assertRaises(ValueError):
            astra.choose([model("6.2")], {"high"})
        with self.assertRaises(ValueError):
            astra.verify_model("model: gpt-6.2-astra\n", "gpt-6.3-astra")

    def test_unverified_discovery_stops(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, CODEX_HOME=tmp):
            cache = Path(tmp) / "models_cache.json"
            catalog = dict(models=[model("6.3")], fetched_at=datetime.now(timezone.utc).isoformat())
            with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(
                    [], 0, json.dumps(catalog), "")):
                for overrides in (None, dict(models=[]), dict(models=[model("6.4")]),
                                  dict(fetched_at="2020-01-01T00:00:00Z")):
                    if overrides is not None:
                        cache.write_text(json.dumps({**catalog, **overrides}))
                    with self.assertRaisesRegex(ValueError, "codex debug models"):
                        astra.resolve({"high"})
                cache.write_text(json.dumps(catalog))
                self.assertEqual(astra.resolve({"high"}), "gpt-6.3-astra")
            with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("codex", 30)):
                with self.assertRaisesRegex(ValueError, "codex debug models"):
                    astra.resolve({"high"})


class Retrieval(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        subprocess.run(["git", "init", "-q"], check=True)
        for name in ("docs-map.yaml", "docs/architecture/overview.md", "docs/maintenance/documentation.md",
                     "bin/docs", "tools/docs/review.py", ".agents/skills/docs-review/SKILL.md"):
            self.write(name, (ROOT / "template" / name).read_text())
        self.page = "apps/art/drawing/paper.md"
        self.write(self.page, "Press **Терминал**.")
        self.write("apps/art/drawing/paper.py", "x = 1\n" * 14000 + "def open_canvas(): pass\n")
        self.write("apps/art/tests/test_paper.py", "assert canvas\n")
        for i in range(20):
            self.write(f"apps/art/a{i}.py", "noise" * 5000)

    def write(self, name, value):
        path = Path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)

    def test_sibling_test_launcher_and_redirect(self):
        self.write("CLAUDE.md", "@AGENTS.md\n")
        self.write("AGENTS.md", "English documentation.")
        catalog = Catalog()
        def sources(doc):
            return reviewer.context(catalog, doc, [], None, "")["sources"]
        self.assertEqual(list(sources(self.page))[:2],
                         ["apps/art/drawing/paper.py", "apps/art/tests/test_paper.py"])
        self.assertIn("tools/docs/review.py", sources(".agents/skills/docs-review/SKILL.md"))
        self.assertIn("AGENTS.md", sources("CLAUDE.md"))

    def test_redirect_requires_a_real_nonempty_registered_target(self):
        self.write("Alias.md", "@Guide.md")
        for target in (None, "", "@Alias.md", "Repository guide"):
            if target is not None:
                self.write("Guide.md", target)
            with patch.object(reviewer, "ask", side_effect=AssertionError("No model needed")):
                result = reviewer.review(Catalog(), "Alias.md", [], None, "")
            self.assertEqual(result[0], "current" if target == "Repository guide" else "unknown")

    def test_explicit_fallback_reports_both_models_without_retrying_refusals(self):
        fallback = dict(model="gpt-6.10-astra", effort="high")
        for error in (reviewer.Unavailable("timeout"), ValueError("provider rejection")):
            with patch.object(reviewer, "ask", side_effect=[error, dict(status="current", reason="Checked")]) as calls:
                status, reason = reviewer.review(Catalog(), self.page, [], None, "", fallback=fallback)
            if isinstance(error, reviewer.Unavailable):
                self.assertEqual(status, "current")
                for value in ("timeout", "gpt-6-luna", fallback["model"]):
                    self.assertIn(value, reason)
                self.assertEqual(calls.call_args.args[0], fallback)
            else:
                self.assertEqual(status, "unknown")
                self.assertEqual(calls.call_count, 1)

    def test_ranges_search_isolation_and_stale_evidence(self):
        self.write(".gitignore", "ignored.py\n")
        for path in ["ignored.py", "private/credentials.json", ".env.py", "secret.txt", "binary.py"]:
            self.write(path, "forbidden" + ("\0" if "binary" in path else ""))
        Path("link.py").symlink_to("ignored.py")
        pool = Evidence(Catalog(), self.page, "Paper", set())
        def read(path="", query="", line=1):
            return pool.retrieve([dict(path=path, query=query, line=line)])
        for path in ("link.py", "../ignored.py", "/etc/passwd", ".git/config", "ignored.py", "binary.py"):
            self.assertEqual(read(path), {})
        self.assertEqual(read(query="forbidden"), {})
        self.assertIn("open_canvas", str(read(query="OPEN_CANVAS")))
        source = "apps/art/drawing/paper.py"
        self.assertIn("open_canvas", str(read(source, line=13998)))
        self.write(source, "changed")
        with self.assertRaisesRegex(ValueError, "изменились"):
            verify(pool.used)

    def test_directory_links_are_evidence_without_reading_directory_contents(self):
        Path("apps/art/drawing/alias").symlink_to("../tests", target_is_directory=True)
        links = Catalog().links(self.page, "[Suite](../tests/) [Alias](alias/) [Absent](unknown/)")
        self.assertEqual([item["exists"] for item in links], [True, False, False])
        self.assertFalse(any("summary" in item for item in links))

    def test_self_review_filters_keys_without_hiding_the_filter(self):
        self.write("tools/docs/evidence.py", (ROOT / "template/tools/docs/evidence.py").read_text())
        self.write("tools/docs/keys.py", "-----BEGIN OPENSSH PRIVATE KEY-----\n")
        packet = reviewer.context(Catalog(), "docs/maintenance/documentation.md", [], None, "")
        self.assertIn("class Evidence", packet["sources"]["tools/docs/evidence.py"])
        self.assertNotIn("tools/docs/keys.py", packet["sources"])

    def test_table_records_beyond_prefix_are_checked(self):
        self.write("refs/evidence.tsv", "evidence\n" * 10000 + "https://example.org/page#topic\n")
        self.write("refs/guide.md", "[Title](https://example.org/page#topic)")
        packet = reviewer.context(Catalog(), "refs/guide.md", [], None, "")
        self.assertEqual(packet["urls_found_in_local_tables"]["unmatched_count"], 0)
        self.assertNotIn("https://", packet["sources"]["refs/evidence.tsv"])

    def test_rejects_replacing_unique_details_with_nearby_repetition(self):
        old = "Retime keeps drawing identity. The moved key keeps selection and type."
        new = old.replace("selection and type", "drawing identity")
        self.assertIn("дублирует", reviewer.defects(self.page, old, new))

    def test_unknown_recovery_and_exhaustion(self):
        query = dict(status="request", requests=[dict(path="", query="open_canvas", line=1)], reason="Read")
        def answer(_, instructions, packet, schema):
            if schema is reviewer.LOOKUP:
                return query
            if not packet["retrieved"]:
                return dict(status="unknown", reason="Missing source")
            self.assertIn("open_canvas", str(packet["retrieved"]))
            return dict(status="current", reason="Verified implementation")
        with patch.object(reviewer, "ask", answer):
            self.assertEqual(reviewer.review(Catalog(), self.page, [], None, "")[0], "current")
        with patch.object(reviewer, "ask", return_value=query) as calls:
            self.assertEqual(reviewer.review(Catalog(), self.page, [], None, "")[0], "unknown")
            self.assertEqual(calls.call_count, 4)

    def test_rejects_lost_inbound_section_patch_and_startup_details(self):
        self.write("README.md", "[Shot](apps/art/README.md#make-a-shot)")
        self.write("docs/delivery.md", "[Shot](../apps/art/README.md#make-a-shot)")
        page = "apps/art/README.md"
        original = "# Workspace\n\n### Make a shot\n\n[Native patch](start.patch)\n\n" + "Start with a profile. " * 40
        self.write(page, original)
        for old, new in (("### Make a shot", "### Shot"), ("[Native patch](start.patch)", "Native patch"),
                         (original, "# Workspace\n### Make a shot\n[Native patch](start.patch)\n")):
            responses = [dict(status="outdated", reason="Update"),
                         dict(status="fixed", reason="Updated", changes=[dict(old=old, new=new)])]
            with patch.object(reviewer, "ask", side_effect=responses):
                self.assertEqual(reviewer.review(Catalog(), page, [], None, "")[0], "unknown")
                self.assertEqual(Path(page).read_text(), original)

    def test_rejected_edit_and_retries_do_not_write_or_leak(self):
        responses = [dict(status="outdated", reason="Update"),
                     dict(status="fixed", changes=[dict(old="Press", new="Open")]),
                     dict(status="unknown", reason="Unsupported")]
        with patch.object(reviewer, "ask", side_effect=responses):
            self.assertEqual(reviewer.review(Catalog(), self.page, [], None, "")[0], "unknown")
        self.assertEqual(Path(self.page).read_text(), "Press **Терминал**.")
        failure = subprocess.CompletedProcess([], 1, "", "ERROR: 503 confidential prompt")
        with patch.object(subprocess, "run", return_value=failure) as calls:
            with self.assertRaises(ValueError) as exc:
                reviewer.ask(dict(model="test", effort="low"), "", {"document": "Test"}, reviewer.AUDIT)
            self.assertEqual(calls.call_count, 2)
            self.assertNotIn("confidential", str(exc.exception))
