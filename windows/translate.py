"""Optional Argos adapter. Only the direct, installed English–Chinese model is allowed."""
import os
import sys

os.environ["ARGOS_MODEL_PROVIDER"] = "OPENNMT"
from argostranslate import package, settings

if settings.model_provider != settings.ModelProvider.OPENNMT:
    raise SystemExit(1)
if not any(p.from_code == "en" and p.to_code == "zh" for p in package.get_installed_packages()):
    raise SystemExit(1)
text = sys.stdin.buffer.read().decode("utf-8")
if text:
    from argostranslate.translate import translate
    sys.stdout.buffer.write(translate(text, "en", "zh").encode("utf-8"))
