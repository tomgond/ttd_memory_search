"""Helpers for driving a TTD injector or recorder."""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path
from typing import Iterable, Optional

from .config import OutputDir, TTDInjectorExe


class TTDExecutionError(RuntimeError):
    """Raised when a TTD injector reports failure."""


def _ensure_injector() -> Path:
    if TTDInjectorExe is None:
        raise FileNotFoundError("TTDInjectorExe is not configured. Set TTD_MEMSCAN_TTDINJECTOR.")
    if not TTDInjectorExe.exists():
        raise FileNotFoundError(f"TTD injector not found: {TTDInjectorExe}")
    return TTDInjectorExe


def _run_injector(args: Iterable[str]) -> None:
    injector = _ensure_injector()
    cmd = [str(injector), *list(args)]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TTDExecutionError(proc.stderr.strip() or f"Injector failed: {cmd}")


def ttd_stop_record(target: str) -> None:
    """
    Request that a running recording stop. The target can be a PID, process name, or "all".
    """
    _run_injector(["-stop", target])


def ttd_attach_record(
    pid: int,
    out_run: Path,
    extra_args: Optional[Iterable[str]] = None,
    prompt_stop: bool = True,
    stop_after: Optional[float] = None,
    show_window: bool = False,
) -> Path:
    """
    Attach to an existing process and start a TTD recording.
    By default a manual prompt is shown to stop the trace early.
    """
    if stop_after is not None and stop_after <= 0:
        raise ValueError("stop_after must be positive when provided.")

    out_run = out_run.resolve()
    out_run.parent.mkdir(parents=True, exist_ok=True)

    args = ["-attach", str(pid), "-out", str(out_run)]
    if extra_args:
        args.extend(extra_args)

    injector = _ensure_injector()
    cmd = [str(injector), *args]

    creationflags = 0
    if show_window and hasattr(subprocess, "CREATE_NEW_CONSOLE"):
        creationflags = subprocess.CREATE_NEW_CONSOLE  # type: ignore[attr-defined]

    text_mode = not show_window
    stdout = subprocess.PIPE if text_mode else None
    stderr = subprocess.PIPE if text_mode else None

    proc = subprocess.Popen(
        cmd,
        stdout=stdout,
        stderr=stderr,
        text=text_mode,
        creationflags=creationflags,
    )

    if not prompt_stop and stop_after is None:
        stdout_data, stderr_data = proc.communicate()
        if proc.returncode != 0:
            message = (stderr_data or "").strip() if stderr_data else f"Injector failed: {cmd}"
            raise TTDExecutionError(message)
        return out_run

    try:
        if stop_after is not None:
            time.sleep(stop_after)
        else:
            try:
                input("[i] Recording active. Press Enter to stop...")
            except KeyboardInterrupt:
                print("\n[i] Stop requested (Ctrl+C).", file=sys.stderr)
        if proc.poll() is None:
            try:
                ttd_stop_record(str(pid))
            except TTDExecutionError as exc:
                print(f"[!] Failed to stop recording via injector: {exc}", file=sys.stderr)
    finally:
        stdout_data, stderr_data = proc.communicate()

    if proc.returncode != 0:
        message = (stderr_data or "").strip() if stderr_data else f"Injector exited with code {proc.returncode}"
        raise TTDExecutionError(message)

    return out_run


def ttd_spawn_record(command_line: str, out_run: Path, extra_args: Optional[Iterable[str]] = None) -> int:
    """
    Spawn a new process under TTD capture. Returns the PID reported by the injector
    when available, otherwise -1.
    """
    out_run = out_run.resolve()
    out_run.parent.mkdir(parents=True, exist_ok=True)
    args = ["-spawn", command_line, "-out", str(out_run)]
    if extra_args:
        args.extend(extra_args)

    injector = _ensure_injector()
    cmd = [str(injector), *args]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TTDExecutionError(proc.stderr.strip() or f"Injector failed: {cmd}")

    # Attempt to parse trailing PID from stdout (tool-specific convention).
    pid = -1
    if proc.stdout:
        for token in proc.stdout.split():
            if token.isdigit():
                pid = int(token)
    return pid


def default_trace_path() -> Path:
    return (OutputDir / "trace.run").resolve()
