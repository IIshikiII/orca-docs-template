from collections import defaultdict
from functools import lru_cache
import os
import posixpath
import re
from pathlib import Path, PurePosixPath
import subprocess
from urllib.parse import quote, unquote, urlsplit

import yaml

INDEX = "DOCS_INDEX.md"
OVERVIEW = "docs/architecture/overview.md"
MARKDOWN = {".md", ".markdown", ".mdx"}


def git(*args):
    return subprocess.check_output(["git", *args])


def names(*args):
    return {os.fsdecode(p) for p in git(*args).split(b"\0") if p}


def markdown(path):
    return Path(path).suffix.lower() in MARKDOWN


def regular(path):
    p = Path(path)
    return not p.is_absolute() and p.resolve() == Path.cwd() / p and p.is_file()


def matches(path, patterns):
    return any(PurePosixPath(path).full_match(pattern) for pattern in patterns)


def contents(path):
    if not regular(path):
        raise ValueError(f"Требуется обычный файл внутри worktree: {path}")
    return Path(path).read_bytes()


def link_paths(doc, text, limit=None):
    targets = re.findall(r"\]\(([^\s()]+)\)", text)
    for target in dict.fromkeys(targets[:limit]):
        url = urlsplit(target)
        if url.scheme or url.netloc or not url.path or url.path.startswith("/"):
            continue
        path = posixpath.normpath(posixpath.join(posixpath.dirname(doc), unquote(url.path)))
        if path != ".." and not path.startswith("../"):
            yield path


def link_exists(path):
    # A review produces the index even when its creation is only part of a preview patch.
    target = Path(path)
    directory = not target.is_absolute() and target.resolve() == Path.cwd() / target and target.is_dir()
    return path == INDEX or directory or regular(path)


class Catalog:
    def __init__(self):
        self.files = sorted(names("ls-files", "--cached", "--others", "--exclude-standard", "-z"))
        self.docs = sorted({p for p in self.files if markdown(p) and os.path.lexists(p)} | {INDEX})
        self.document_paths = set(self.docs)
        self.overview = ""
        if regular(OVERVIEW):
            with open(OVERVIEW, "rb") as file:
                self.overview = file.read(2400).decode("utf-8", "replace")
        self.config = yaml.safe_load(contents("docs-map.yaml"))
        self.documents = self.config.get("documents") or {}
        stale = self.documents.keys() - set(self.docs)
        if stale:
            raise ValueError(f"Устаревшие пути в docs-map.yaml: {', '.join(sorted(stale))}")
        for grade in [self.config["default_grade"], *self.config.get("grade_rules", {}).values(),
                      *(meta["grade"] for meta in self.documents.values() if "grade" in meta)]:
            reviewer = self.config["reviewers"][grade]
            if not (reviewer.get("model") or reviewer.get("family") == "astra") or not reviewer["effort"]:
                raise ValueError(f"Не задан исполнитель для {grade}")

    @lru_cache(maxsize=None)
    def link_info(self, path):
        exists = link_exists(path)
        result = {"path": path, "exists": exists}
        if exists and path in self.document_paths:
            if path == INDEX:
                result["summary"] = f"Generated documentation index with {len(self.docs)} entries."
            else:
                with open(path, "rb") as file:
                    result["summary"] = file.read(600).decode("utf-8", "replace")
        return result

    def links(self, doc, text):
        return [self.link_info(path) for path in link_paths(doc, text, limit=30)]

    def grade(self, doc):
        grade = self.config["default_grade"]
        for pattern, value in self.config.get("grade_rules", {}).items():
            if matches(doc, [pattern]):
                grade = value
        return self.documents.get(doc, {}).get("grade", grade)

    @lru_cache(maxsize=None)
    def module(self, path):
        parents = PurePosixPath(path).parents
        for parent in parents:
            if matches(str(parent), self.config["module_roots"]):
                return str(parent)
        # src/, tests/ and docs/ at the root belong to a single application.
        top = path.split("/")[0]
        if len(parents) == 1 or top in {"src", "tests", "test", "docs", "lib"}:
            return "."
        return top

    def related(self, doc, source):
        patterns = self.documents.get(doc, {}).get("also_check_when", [])
        if matches(source, patterns):
            return True
        # Central guides get explicit cross-module links. Root README describes a single app.
        if doc.startswith("docs/") and self.module(doc) == ".":
            return False
        return self.module(doc) == self.module(source)

    def select(self, changed, all_docs):
        by_module = defaultdict(list)
        code = sorted(p for p in changed if not markdown(p))
        for source in code:
            by_module[self.module(source)].append(source)
        selected = {}
        for doc in self.docs:
            if doc == INDEX:
                continue
            module = self.module(doc)
            local = [] if doc.startswith("docs/") and module == "." else by_module[module]
            rules = self.documents.get(doc, {}).get("also_check_when", [])
            external = [p for p in code if matches(p, rules)] if rules else []
            if all_docs or doc in changed or local or external:
                selected[doc] = sorted(set(local).union(external))
        return selected

    def index(self):
        lines = ["# Documentation index", "", "Generated by `docs index`.", ""]
        seen = set()
        def label(value):
            return value.replace("\\", "\\\\").replace("[", r"\[").replace("]", r"\]").replace("\n", r"\n").replace("<", "&lt;")
        for path in self.docs:
            parts = path.split("/")
            for depth in range(1, len(parts)):
                prefix = tuple(parts[:depth])
                if prefix not in seen:
                    lines.append("  " * (depth-1) + "- " + label(prefix[-1]) + "/")
                    seen.add(prefix)
            grade = "generated" if path == INDEX else self.grade(path)
            lines.append("  " * (len(parts)-1) + f"- [{label(parts[-1])}]({quote(path)}) — {grade}")
        return "\n".join(lines) + "\n"


def base_ref(explicit):
    if explicit:
        return explicit
    # Orca records the start ref on its worktree. Also works from a plain terminal.
    if Path(git("rev-parse", "--git-dir").decode().strip()).resolve() != Path(git("rev-parse", "--git-common-dir").decode().strip()).resolve():
        try:
            import json
            info = subprocess.run(["orca-ide", "worktree", "current", "--json"], capture_output=True, timeout=3)
            if info.returncode == 0:
                result = json.loads(info.stdout)["result"]
                tree = result.get("worktree", result)
                if tree.get("baseRef"):
                    return tree["baseRef"]
        except (OSError, subprocess.TimeoutExpired, ValueError, KeyError):
            pass
    remote = subprocess.run(["git", "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], capture_output=True)
    return remote.stdout.decode().strip() or "main"


def changes(base):
    commit = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").strip().decode()
    ancestor = git("merge-base", commit, "HEAD").strip().decode()
    # Both sides of a move are needed to select documentation of the former module too.
    tracked = names("diff", "--name-only", "--no-renames", "-z", ancestor, "--")
    new = names("ls-files", "--others", "--exclude-standard", "-z")
    return ancestor, tracked | new
