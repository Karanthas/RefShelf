"""Offline English → Simplified Chinese. An empty input probes the installed model."""
import os
from pathlib import Path
import re
import sys


def portable(text):
    import ctranslate2
    import sentencepiece

    # Relative names also work with non-ASCII Windows profile paths.
    os.chdir(Path(sys.executable).parent / "translate-en_zh-1_9")
    tokenizer = sentencepiece.SentencePieceProcessor(model_file="sentencepiece.model")
    engine = ctranslate2.Translator("model", device="cpu", intra_threads=2)
    lines = []
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", text.strip()):
        tokens = tokenizer.encode(sentence, out_type=str)
        # Bound each input explicitly so the engine never truncates a long selection.
        for i in range(0, len(tokens), 200):
            result = engine.translate_batch([tokens[i:i + 200]])[0]
            lines.append(tokenizer.decode(result.hypotheses[0]))
    return "".join(lines).strip()


def legacy(text):
    os.environ["ARGOS_MODEL_PROVIDER"] = "OPENNMT"
    from argostranslate import package, settings

    if settings.model_provider != settings.ModelProvider.OPENNMT or not any(
        p.from_code == "en" and p.to_code == "zh" for p in package.get_installed_packages()
    ):
        raise SystemExit(1)
    from argostranslate.translate import translate
    return translate(text, "en", "zh") if text else ""


if sys.argv[1:] == ["--check"]:
    if not re.search(r"[\u4e00-\u9fff]", portable("The result is reliable.")):
        raise SystemExit(1)
else:
    text = sys.stdin.buffer.read().decode("utf-8")
    translate = portable if (Path(sys.executable).parent / "translate-en_zh-1_9").is_dir() else legacy
    sys.stdout.buffer.write(translate(text).encode("utf-8"))
