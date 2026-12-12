"""Local text retrieval. Model input can select catalog keys, never filesystem operations."""
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
import re

from catalog import INDEX, link_paths, markdown, matches, regular

TYPES = set("""py rs go js mjs cjs ts tsx jsx kt java cc cpp c h hpp rb php swift cs sh sql proto
graphql toml yaml yml json vue svelte ex exs dart scala lua css html cddl patch diff txt tsv csv
jsonl xml jinja desktop sha256 rst gradle bash""".split())
PRIVATE = re.compile(r"(^|[._/-])(secrets?|credentials?|passwords?|private[-_]?key|id_rsa|auth\.json|env)([._/-]|$)", re.I)
MAX_FILE = 2_000_000
ROUNDS = 3


def source_file(path):
    p = Path(path)
    if PRIVATE.search(path) or any(part.startswith(".") for part in p.parts):
        return False
    if p.name.lower() in {"package-lock.json", "composer.lock", "pnpm-lock.yaml"}:
        return False
    return (p.suffix[1:].lower() in TYPES or p.name in {"Makefile", "Dockerfile", "SHA256SUMS"}
            or path.startswith("bin/") and not p.suffix)


def eligible(path):
    if not markdown(path):
        return source_file(path)
    parts = Path(path).parts
    if path.startswith(".agents/skills/"):
        parts = parts[1:]
    return path != INDEX and not PRIVATE.search(path) and not any(x.startswith(".") for x in parts)


def read(path):
    if regular(path):
        with open(path, "rb") as file:
            data = file.read(MAX_FILE + 1)
        if len(data) <= MAX_FILE and b"\0" not in data and not re.search(rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----", data):
            try:
                return data.decode()
            except UnicodeDecodeError:
                pass
    return ""


def ranking(catalog, doc, text, changed):
    page = Path(doc)
    topic = page.stem.lower()
    if topic in {"readme", "skill", "index"}:
        topic = page.parent.name.lower()
    words = set(re.findall(r"[a-z0-9]{3,}", topic))
    links = set(link_paths(doc, text))
    rules = catalog.documents.get(doc, {}).get("also_check_when", [])
    # Follow small launcher scripts to their implementation.
    for name in sorted(set(re.findall(r"\bbin/[\w.-]+", text)))[:8]:
        if name in catalog.files and source_file(name):
            text += "\n" + read(name)[:4096]
    terms = set(re.findall(r"[\w./-]+", text.lower()))
    ranked = []
    for path in catalog.files:
        if path == doc or not eligible(path):
            continue
        p = Path(path)
        stem = p.stem.lower()
        mentioned = path in text or p.name.lower() in terms or path in links
        same = p.parent == page.parent
        exact = topic and topic == stem
        common = words.intersection(re.findall(r"[a-z0-9]{3,}", stem))
        supporting = "test" in stem or "/tests/" in "/" + path
        score = (140 * (path in changed) + 100 * mentioned + 80 * same +
                 65 * matches(path, rules) + 30 * catalog.related(doc, path) +
                 75 * bool(exact) + 45 * bool(topic and topic in stem) +
                 45 * bool(common) + 12 * (len(stem) > 3 and stem in terms) - 10 * markdown(path))
        if score > 0 and supporting:
            score += 80
        if text.strip().startswith("@") and "\n" not in text.strip() and not mentioned:
            score = 0
        ranked.append((-score, path))
    return sorted(ranked)


def excerpt(text, limit, start=1, query=""):
    lines = text.splitlines(keepends=True)
    if query:
        hit = next((i for i, line in enumerate(lines) if i >= start - 1 and query in line.lower()), None)
        if hit is None:
            return ""
        start = max(start, hit - 12)
        # Ensure the hit fits even when preceding lines or the matching line are huge.
        if len("".join(lines[start-1:hit+1]).encode()) > limit:
            line = lines[hit]
            pos = line.lower().find(query)
            return f"[excerpt at line {hit+1}]\n" + line[max(0, pos-200):].encode()[:limit].decode(errors="ignore")
    data = "".join(lines[start-1:]).encode()
    body = data[:limit].decode(errors="ignore")
    if not body:
        return ""
    if start == 1 and len(data) <= limit:
        return body
    return f"[excerpt from line {start}, file has {len(lines)} lines]\n{body}\n[end excerpt]"


class Evidence:
    def __init__(self, catalog, doc, text, changed):
        ranked = ranking(catalog, doc, text, changed)
        self.paths = [p for _, p in ranked]
        self.relevant = [p for rank, p in ranked if rank <= -20]
        self.used = {}
        self.urls = set(re.findall(r"\]\((https?://[^\s()]+)\)", text)[:300])
        self.load = lru_cache(maxsize=24)(read)

    def initial(self):
        remaining = 96000
        sources = {}
        for i, path in enumerate(self.relevant[:20]):
            if remaining < 1000:
                break
            data = self.load(path)
            if not data:
                continue
            # Short implementations should fit whole even below the first two positions.
            limit = 40000 if i < 2 else 20000
            part = excerpt(data, min(remaining, limit))
            sources[path] = part
            remaining -= len(part.encode())
            self.used[path] = sha256(data.encode()).digest()
        return sources

    def recorded_links(self):
        """Check references against the complete local tables, even beyond the supplied excerpts."""
        if not self.urls:
            return {}
        missing = set(self.urls)
        records = {}
        for key in self.relevant[:30]:
            if Path(key).suffix.lower() not in {".tsv", ".csv"}:
                continue
            data = self.load(key)
            found = {url for url in missing if url in data}
            if found:
                self.used[key] = sha256(data.encode()).digest()
                records[key] = len(found)
                missing -= found
        if not records:
            return {}
        return dict(checked=len(self.urls), first_matches=records, unmatched_count=len(missing))

    def retrieve(self, requests):
        if not isinstance(requests, list):
            raise ValueError("Некорректный запрос материалов")
        remaining = 64000
        results = {}
        scanned = 0
        for i, request in enumerate(requests[:8]):
            quota = remaining // (min(8, len(requests)) - i)
            if not isinstance(request, dict):
                raise ValueError("Некорректный запрос материалов")
            path, query, start = request["path"], request["query"], request["line"]
            if not isinstance(path, str) or not isinstance(query, str) or not isinstance(start, int):
                raise ValueError("Некорректный запрос материалов")
            query = query[:120].lower()
            if path:
                candidates = [path] if path in self.paths else []
            elif query:
                candidates = sorted(self.paths, key=lambda p: query not in p.lower())
            else:
                continue
            hits = 0
            for key in candidates:
                if quota < 500 or hits >= 5 or not path and scanned > 32000000:
                    break
                data = self.load(key)
                if not path:
                    scanned += len(data)
                term = "" if not path and query in key.lower() else query
                if term and term not in data.lower():
                    continue
                part = excerpt(data, min(quota, 40000 if path else 3200), max(1, start), term)
                if part:
                    results.setdefault(key, []).append(part)
                    self.used[key] = sha256(data.encode()).digest()
                    remaining -= len(part.encode())
                    quota -= len(part.encode())
                    hits += 1
        return results


def verify(used):
    for path, digest in used.items():
        if sha256(read(path).encode()).digest() != digest:
            raise ValueError(f"Материалы изменились при проверке: {path}")
