"""Augment regions by replaying a TTD trace and harvesting runtime allocations."""

from __future__ import annotations

import json
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from .config import DxQueryTimeoutSeconds, IncludeStacks, WinDbgCliExe


class DxExecutionError(RuntimeError):
    """Raised when a dx query fails."""


def _coerce_int(value: Any) -> int:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if text.startswith(("0x", "0X")):
            return int(text, 16)
        if text.isdigit():
            return int(text, 10)
    if isinstance(value, dict):
        if "Value" in value:
            return _coerce_int(value["Value"])
        if "Base" in value and "Size" in value:  # defensive
            return _coerce_int(value["Base"])
    raise ValueError(f"Cannot coerce to integer: {value!r}")


def _extract_json(text: str) -> dict[str, Any]:
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        raise DxExecutionError("dx output did not contain JSON payload.")
    payload = text[start : end + 1]
    return json.loads(payload)


@dataclass
class RuntimeRegion:
    start: int
    end: int
    tag: str

    def to_dict(self) -> dict[str, int | str]:
        return {"start": self.start, "end": self.end, "tag": self.tag}


class WinDbgDxClient:
    """Simple wrapper around a CLI debugger capable of running dx expressions."""

    def __init__(self, trace_path: Path, debugger: Optional[Path] = None) -> None:
        if debugger is None:
            debugger = WinDbgCliExe
        if debugger is None:
            raise FileNotFoundError(
                "No debugger CLI configured. Set TTD_MEMSCAN_WINDBGCLI to a WinDbg/cdb.exe capable of opening TTD traces."
            )
        if not debugger.exists():
            raise FileNotFoundError(f"Configured debugger not found: {debugger}")

        self.trace_path = Path(trace_path).resolve()
        if not self.trace_path.exists():
            raise FileNotFoundError(f"Trace not found: {self.trace_path}")

        self.debugger = debugger

    def _ttd_launch_args(self) -> Optional[list[str]]:
        debugger_name = self.debugger.name.lower()
        trace = str(self.trace_path)
        if debugger_name.endswith(("cdb.exe", "kd.exe", "ntsd.exe")):
            # Classic debuggers expect -tts for trace playback.
            return ["-tts", trace]
        if "windbgx" in debugger_name:
            # WinDbg Preview (Microsoft Store) does not consistently expose -ttd.
            return None
        # WinDbg desktop / newer builds expose -ttd.
        return ["-ttd", trace]

    def _run_with_ttdopen(self, expression: str, log_path: Path, timeout: int) -> subprocess.CompletedProcess[str]:
        cmd = [
            str(self.debugger),
            "-logo",
            str(log_path),
            "-c",
            f'.ttdopen "{self.trace_path}"',
            "-c",
            f"dx -r1 -j {expression}",
            "-c",
            "qd",
        ]
        return subprocess.run(cmd, capture_output=True, timeout=timeout, text=True)

    def run(self, expression: str, timeout: int = DxQueryTimeoutSeconds) -> list[Any]:
        with tempfile.TemporaryDirectory() as tmpdir:
            log_path = Path(tmpdir) / "dx_output.txt"
            command = f"dx -r1 -j {expression}; qd"

            launch_args = self._ttd_launch_args()
            if launch_args is None:
                proc = self._run_with_ttdopen(expression, log_path, timeout)
            else:
                cmd = [str(self.debugger), "-logo", str(log_path), *launch_args, "-c", command]
                proc = subprocess.run(cmd, capture_output=True, timeout=timeout, text=True)
                if proc.returncode != 0:
                    combined = (proc.stderr or "") + (proc.stdout or "")
                    if "Unrecognized command line option" in combined or "Unknown option" in combined:
                        proc = self._run_with_ttdopen(expression, log_path, timeout)

            if proc.returncode != 0:
                stderr = proc.stderr.strip()
                stdout = proc.stdout.strip()
                raise DxExecutionError(stderr or stdout or "dx execution failed.")

            text = log_path.read_text(encoding="utf-8", errors="ignore")
            json_payload = _extract_json(text)
            results = json_payload.get("Results", json_payload)
            if isinstance(results, dict):
                # dx may return {"Value": ...}
                return [results]
            if isinstance(results, list):
                return results
            return [results]


def _iter_module_regions(client: WinDbgDxClient) -> Iterable[RuntimeRegion]:
    expr = (
        '@$curprocess.Modules.Select(m => new { '
        'Base = (uint64)m.ImageBase, Size = (uint64)m.Size, Name = m.Name })'
    )
    for mod in client.run(expr):
        try:
            base = _coerce_int(mod.get("Base"))
            size = _coerce_int(mod.get("Size"))
        except Exception:
            continue
        if size <= 0:
            continue
        name = str(mod.get("Name", "module"))
        yield RuntimeRegion(start=base, end=base + size - 1, tag=f"mod:{name}")


def _iter_alloc_regions(client: WinDbgDxClient) -> Iterable[RuntimeRegion]:
    expr = (
        '@$cursession.TTD.Calls('
        '"kernel32!VirtualAlloc", "kernel32!VirtualAllocEx", '
        '"ntdll!NtAllocateVirtualMemory", "ntdll!NtMapViewOfSection")'
        '.Where(c => c.ReturnValue != 0)'
        '.Select(c => new { '
        'Base = (uint64)c.ReturnValue, '
        'Size = (c.Parameters.Length > 1) ? (uint64)c.Parameters[1] : 0, '
        'Function = c.Function })'
    )

    for call in client.run(expr):
        try:
            base = _coerce_int(call.get("Base"))
            size = _coerce_int(call.get("Size"))
        except Exception:
            continue
        if base == 0 or size <= 0:
            continue
        func = str(call.get("Function", "alloc"))
        yield RuntimeRegion(start=base, end=base + size - 1, tag=f"alloc:{func}")


def _iter_stack_regions(client: WinDbgDxClient) -> Iterable[RuntimeRegion]:
    if not IncludeStacks:
        return []

    expr = (
        '@$curprocess.Threads'
        '.Where(t => t.Teb != 0)'
        '.Select(t => new { '
        'Tid = (uint)t.Ids.Tid, '
        'Base = (uint64)t.Teb.StackBase, '
        'Limit = (uint64)t.Teb.StackLimit })'
    )

    regions: List[RuntimeRegion] = []
    for thread in client.run(expr):
        try:
            base = _coerce_int(thread.get("Base"))
            limit = _coerce_int(thread.get("Limit"))
        except Exception:
            continue
        start = min(base, limit)
        end = max(base, limit)
        if start == 0 or end <= start:
            continue
        tid = thread.get("Tid", 0)
        regions.append(RuntimeRegion(start=start, end=end - 1, tag=f"stack:tid{tid}"))
    return regions


def collect_runtime_regions(trace_path: Path, debugger: Optional[Path] = None) -> list[dict[str, int | str]]:
    """
    Build a merged list of runtime regions discovered via TTD replay.
    This includes loaded modules, VirtualAlloc/MapView regions, and (optionally) stacks.
    """
    client = WinDbgDxClient(trace_path, debugger=debugger)
    regions: List[RuntimeRegion] = []
    regions.extend(_iter_module_regions(client))
    regions.extend(_iter_alloc_regions(client))
    stack_regions = _iter_stack_regions(client)
    regions.extend(stack_regions if isinstance(stack_regions, list) else list(stack_regions))
    return [r.to_dict() for r in regions]
