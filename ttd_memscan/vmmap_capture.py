"""VMMap export helper."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import List

from .config import OutputDir, VMMapExe, VMMapForce64, VMMapTimeoutSeconds


def _ensure_vmmap() -> Path:
    if VMMapExe is None:
        raise FileNotFoundError(
            "VMMap executable path not configured. Set TTD_MEMSCAN_VMMAP or place vmmap.exe in utils/."
        )
    if not VMMapExe.exists():
        raise FileNotFoundError(f"VMMap executable not found: {VMMapExe}")
    return VMMapExe


def run_vmmap_export(pid: int, out_file: Path) -> None:
    """
    Run VMMap against the target PID and emit a CSV (or XML) snapshot.
    """
    exe = _ensure_vmmap()
    args: List[str] = [str(exe)]
    if VMMapForce64:
        args.append("-64")
    args.extend(["-p", str(pid), str(out_file)])

    proc = subprocess.run(
        args,
        timeout=VMMapTimeoutSeconds,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        stdout = proc.stdout.strip()
        stderr = proc.stderr.strip()
        raise RuntimeError(
            f"VMMap export failed (exit {proc.returncode}).\nstdout: {stdout}\nstderr: {stderr}"
        )
    if not out_file.exists():
        raise RuntimeError(f"VMMap did not produce output file: {out_file}")


def capture_initial_regions(pid: int) -> Path:
    """
    Generate an initial CSV of committed regions using VMMap.
    """
    out_csv = OutputDir / f"vmmap_{pid}.csv"
    out_csv.parent.mkdir(parents=True, exist_ok=True)
    run_vmmap_export(pid, out_csv)
    return out_csv
