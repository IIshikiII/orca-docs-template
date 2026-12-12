"""Resolve the Astra role once at the start of a model-backed operation."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


def choose(models, efforts):
    candidates = []
    for item in models:
        match = re.fullmatch(r"gpt-(\d+(?:\.\d+)*)-astra", item["slug"])
        if not match or item["visibility"] != "list" or item["supported_in_api"] is not True:
            continue
        version = tuple(map(int, match[1].split(".")))
        levels = {level["effort"] for level in item["supported_reasoning_levels"]}
        if version >= (6, 3) and efforts <= levels:
            candidates.append((version, item["slug"]))
    if not candidates:
        raise ValueError(f"Нет доступной Astra версии 6.3 или новее ({', '.join(sorted(efforts))})")
    return max(candidates)[1]


def resolve(efforts):
    try:
        with tempfile.TemporaryDirectory() as folder:
            run = subprocess.run(["codex", "debug", "models"], cwd=folder, timeout=30,
                                 capture_output=True, text=True, check=True)
        models = json.loads(run.stdout)["models"]
        # The CLI can silently return its bundled list on a refresh failure.
        home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
        cache = json.loads((home / "models_cache.json").read_text())
        age = datetime.now(timezone.utc) - datetime.fromisoformat(cache["fetched_at"])
        model = choose(models, efforts)
        if not -60 <= age.total_seconds() <= 600 or choose(cache["models"], efforts) != model:
            raise ValueError("Каталог Codex устарел или расходится с кешем аккаунта")
        return model
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
        raise ValueError(f"Не удалось определить Astra через codex debug models: {exc}") from exc


def verify_model(stderr, expected):
    header = stderr.partition("\nuser\n")[0]
    actual = re.search(r"^model: (\S+)", header, re.M)
    if not actual:
        raise ValueError(f"Codex не подтвердил выбор модели {expected}")
    if actual[1] != expected:
        raise ValueError(f"Codex выбрал {actual[1]} вместо {expected}")


def failure(stderr, code):
    """Classify CLI errors without echoing prompts or raw provider responses."""
    errors = " ".join(line for line in stderr.splitlines() if line.startswith(("ERROR:", "Error:"))).lower()
    for pattern, message, transient in (
        (r"429|rate limit|too many requests", "лимит запросов", True),
        (r"50[0234]|timed out|stream disconnected|connection reset", "временный сбой соединения", True),
        (r"context length|too many tokens|context window", "превышен контекст модели", False),
        (r"unauthorized|401|login", "проверьте вход в Codex", False),
        (r"400|403|rejected|unsupported|not supported", "запрос отклонён провайдером", False),
    ):
        if re.search(pattern, errors):
            return f"Codex: {message} (код {code})", transient
    return f"Codex завершился с кодом {code}", False
