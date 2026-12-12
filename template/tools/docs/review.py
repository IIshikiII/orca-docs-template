import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from astra import resolve
from catalog import Catalog, INDEX, base_ref, changes, contents, git
from evidence import verify
from reviewer import checked_mode, replace, review


class ReviewPatch:
    def __init__(self, folder):
        self.folder = Path(folder)
        for side in ("a", "b"):
            (self.folder / side).mkdir()

    def record(self, path, expected, data):
        mode = checked_mode(path, expected)
        snapshots = ((self.folder / "a" / path, expected), (self.folder / "b" / path, data))
        try:
            for target, content in snapshots:
                if content is not None:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(content)
                    target.chmod(mode)
        except OSError:
            # An unchecked page must never look like a deletion or a partial edit in the patch.
            for target, _ in snapshots:
                target.unlink(missing_ok=True)
            raise

    def emit(self):
        # Git quotes paths and records file creation, modes and missing final newlines.
        diff = subprocess.run(["git", "--no-pager", "-c", "core.autocrlf=false", "diff", "--no-index",
                               "--no-prefix", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
                               "--binary", "--unified=3", "--", "a", "b"], cwd=self.folder)
        if diff.returncode != 1:
            diff.check_returncode()


def execute(args, save):
    catalog = Catalog()
    expected = catalog.index().encode()
    old = contents(INDEX) if Path(INDEX).exists() else None
    if args.command == "index" and args.check:
        if old != expected:
            sys.exit("Обнови реестр командой docs index")
        return 0
    if args.command == "index":
        if old != expected:
            save(INDEX, old, expected)
        return 0

    log = sys.stderr if args.dry_run else sys.stdout
    ancestor, changed = None, set()
    if not args.all:
        base = base_ref(args.base)
        print(f"Изменения относительно {base}", file=log, flush=True)
        ancestor, changed = changes(base)
    selected = catalog.select(changed, args.all)
    reviewers = catalog.config["reviewers"]
    automatic = {catalog.grade(d) for d in selected if not reviewers[catalog.grade(d)].get("model")}
    fallback = None
    if args.retry_with_astra and selected:
        print("Повтор при нехватке данных или тайм-ауте: Astra (high)", file=log, flush=True)
    if (automatic or args.retry_with_astra and selected) and not args.plan:
        efforts = {reviewers[g]["effort"] for g in automatic}
        if args.retry_with_astra:
            efforts.add("high")
        model = resolve(efforts)
        if args.retry_with_astra:
            fallback = dict(model=model, effort="high")
            print(f"Модель повтора: {model}", file=log, flush=True)
        for grade in automatic:
            reviewers[grade]["model"] = model
    for doc in selected:
        grade = catalog.grade(doc)
        print(f"{grade:9} {reviewers[grade].get('model', 'Astra (auto)'):16} {doc}", file=log, flush=True)
    print(f"Выбрано документов: {len(selected)}", file=log, flush=True)
    if args.plan:
        return 0
    if old != expected:
        save(INDEX, old, expected)
    incomplete = False
    labels = {"current": "Актуален", "fixed": "Предложена правка" if args.dry_run else "Правка применена",
              "unknown": "Не проверен"}
    # Every reviewer sees the same on-disk pages, including guides cited by other reviews.
    proposed = {}

    def collect(path, before, after, evidence):
        proposed[path] = (before, after, evidence)

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        jobs = {pool.submit(review, catalog, doc, paths, ancestor, args.task, collect, fallback): doc
                for doc, paths in selected.items()}
        for future in as_completed(jobs):
            status, reason = future.result()
            if status == "fixed":
                proposed[jobs[future]] += (reason,)
                continue
            incomplete |= status == "unknown"
            print(f"{labels[status]} · {jobs[future]} · {reason}", file=log, flush=True)
    # Recheck all inputs before the first write can change another review's evidence.
    ready = {}
    for doc, (before, after, evidence, reason) in proposed.items():
        try:
            verify(evidence)
            ready[doc] = (before, after, reason)
        except (ValueError, OSError) as exc:
            incomplete = True
            print(f"{labels['unknown']} · {doc} · {exc}", file=log, flush=True)
    for doc, (before, after, reason) in ready.items():
        status = "fixed"
        try:
            save(doc, before, after)
        except (ValueError, OSError) as exc:
            status, reason, incomplete = "unknown", str(exc), True
        print(f"{labels[status]} · {doc} · {reason}", file=log, flush=True)
    return int(incomplete)


def main():
    parser = argparse.ArgumentParser(description="Реестр и ручное ревью документации")
    subs = parser.add_subparsers(dest="command", required=True)
    idx = subs.add_parser("index", help="пересобрать реестр")
    idx.add_argument("--check", action="store_true", help="только проверить реестр")
    run = subs.add_parser("review", help="сверить документацию с кодом")
    run.add_argument("--all", action="store_true", help="проверить весь реестр")
    run.add_argument("--base", help="ветка, от которой начата задача")
    preview = run.add_mutually_exclusive_group()
    preview.add_argument("--plan", action="store_true", help="показать отбор и модели без вызовов и записи")
    preview.add_argument("--dry-run", action="store_true", help="провести ревью и вывести патч для git apply")
    run.add_argument("--jobs", type=int, default=3, help="параллельные ревьюеры (по умолчанию 3)")
    run.add_argument("--retry-with-astra", action="store_true",
                     help="повторно проверить неподтверждённые страницы через Astra с высоким усилием")
    run.add_argument("--task", default="", help="краткая цель изменения")
    args = parser.parse_args()
    if getattr(args, "jobs", 1) < 1:
        parser.error("--jobs должен быть положительным")
    lock = Path(git("rev-parse", "--git-path", "docs-review.lock").decode().strip())
    with lock.open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("В этом worktree уже идёт сборка реестра или ревью")
        if getattr(args, "dry_run", False):
            with TemporaryDirectory(prefix="docs-review-") as folder:
                patch = ReviewPatch(folder)
                status = execute(args, patch.record)
                patch.emit()
                return status
        return execute(args, replace)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
