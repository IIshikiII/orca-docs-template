import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
from pathlib import Path
import subprocess
import sys

from catalog import Catalog, INDEX, base_ref, changes, contents, git
from reviewer import replace, review


def main():
    parser = argparse.ArgumentParser(description="Реестр и ручное ревью документации")
    subs = parser.add_subparsers(dest="command", required=True)
    idx = subs.add_parser("index", help="пересобрать реестр")
    idx.add_argument("--check", action="store_true", help="только проверить реестр")
    run = subs.add_parser("review", help="сверить документацию с кодом")
    run.add_argument("--all", action="store_true", help="проверить весь реестр")
    run.add_argument("--base", help="ветка, от которой начата задача")
    run.add_argument("--plan", action="store_true", help="показать отбор и модели без вызовов и записи")
    run.add_argument("--jobs", type=int, default=3, help="параллельные ревьюеры (по умолчанию 3)")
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
        catalog = Catalog()
        expected = catalog.index().encode()
        old = contents(INDEX) if Path(INDEX).exists() else None
        if args.command == "index" and args.check:
            if old != expected:
                sys.exit("Обнови реестр командой docs index")
            return 0
        if old != expected and not getattr(args, "plan", False):
            replace(INDEX, old, expected)
        if args.command == "index":
            return 0
        ancestor, changed = None, set()
        if not args.all:
            base = base_ref(args.base)
            print(f"Изменения относительно {base}", flush=True)
            ancestor, changed = changes(base)
        selected = catalog.select(changed, args.all)
        for doc in selected:
            grade = catalog.grade(doc)
            print(f"{grade:9} {catalog.config['reviewers'][grade]['model']:16} {doc}", flush=True)
        print(f"Выбрано документов: {len(selected)}", flush=True)
        if args.plan:
            return 0
        incomplete = False
        labels = {"current": "Актуален", "fixed": "Правка применена", "unknown": "Не проверен"}
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            jobs = {pool.submit(review, catalog, doc, paths, ancestor, args.task): doc for doc, paths in selected.items()}
            for future in as_completed(jobs):
                status, reason = future.result()
                incomplete |= status == "unknown"
                print(f"{labels[status]} · {jobs[future]} · {reason}", flush=True)
        return int(incomplete)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
