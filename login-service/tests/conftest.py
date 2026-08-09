"""确保 login-service 根目录在 sys.path 上，使 `import src.*` 可用。"""
import pathlib
import sys

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))
