"""Central configuration knobs and tool locations."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Optional


def _env_path(name: str, default: Optional[str]) -> Optional[Path]:
    """Return a Path pulled from an environment variable or the provided default."""
    value = os.environ.get(name)
    if value:
        return Path(value).expanduser()
    if default is None:
        return None
    return Path(default).expanduser()


def _env_bool(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int) -> int:
    value = os.environ.get(name)
    if value is None:
        return default
    return int(value, 0)


# Repository root (used for default tool locations)
_REPO_ROOT = Path(__file__).resolve().parents[1]


# Tool locations -----------------------------------------------------------------

VMMapExe: Path = _env_path(
    "TTD_MEMSCAN_VMMAP", r"path\to\vmmap.exe"
)  # type: ignore[assignment]
TTDInjectorExe: Optional[Path] = _env_path(
    "TTD_MEMSCAN_TTDINJECTOR",
    r"path\to\amd64\TTD\TTD.exe",
)


def _default_output_dir() -> Path:
    default = _env_path("TTD_MEMSCAN_OUTPUT", r".\output")
    if default is None:
        default = Path(".\output")
    return default.resolve()


OutputDir: Path = _default_output_dir()
OutputDir.mkdir(parents=True, exist_ok=True)


# Heuristics / knobs --------------------------------------------------------------

MergeTouching: bool = _env_bool("TTD_MEMSCAN_MERGE_TOUCHING", True)
IncludeStacks: bool = _env_bool("TTD_MEMSCAN_INCLUDE_STACKS", True)
VMMapForce64: bool = _env_bool("TTD_MEMSCAN_VMMAP_FORCE64", True)


# Timeouts and misc ---------------------------------------------------------------

VMMapTimeoutSeconds: int = _env_int("TTD_MEMSCAN_VMMAP_TIMEOUT", 30)
DxQueryTimeoutSeconds: int = _env_int("TTD_MEMSCAN_DX_TIMEOUT", 60)


__all__ = [
    "DxQueryTimeoutSeconds",
    "IncludeStacks",
    "MergeTouching",
    "OutputDir",
    "TTDInjectorExe",
    "VMMapExe",
    "VMMapForce64",
    "VMMapTimeoutSeconds",
]
