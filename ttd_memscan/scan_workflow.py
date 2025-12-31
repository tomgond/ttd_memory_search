"""High-level end-to-end orchestration CLI."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .regions_io import merge_regions, parse_vmmap_csv, write_regions_json
from .ttd_capture import default_trace_path, ttd_attach_record
from .utils import parse_hex_pattern
from .vmmap_capture import capture_initial_regions


def _write_pattern_file(pattern_hex: str, out_path: Path) -> None:
    out_path.write_text(pattern_hex + "\n", encoding="utf-8")


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="End-to-end VMMap + TTD region scanner.")
    parser.add_argument("--pid", type=int, required=True, help="Target process identifier.")
    parser.add_argument("--pattern", required=True, help="Little-endian hex pattern (1-8 bytes).")
    parser.add_argument("--trace-out", type=Path, default=default_trace_path(), help="Destination .run trace path.")
    parser.add_argument("--regions-out", type=Path, default=Path("output/regions.json"), help="Output regions JSON.")
    parser.add_argument(
        "--record-seconds",
        type=float,
        default=None,
        help="Automatically stop the recording after N seconds.",
    )
    parser.add_argument(
        "--no-prompt-stop",
        action="store_true",
        help="Run the recorder until the target exits (unless --record-seconds is supplied).",
    )
    parser.add_argument(
        "--show-recorder-window",
        action="store_true",
        help="Launch the recorder in a separate console window (Windows only).",
    )
    parser.add_argument(
        "--skip-record",
        action="store_true",
        help="Use existing trace on disk and skip triggering the TTD injector.",
    )
    return parser.parse_args(argv)


def run(argv: list[str]) -> int:
    args = _parse_args(argv)

    pattern_bytes = parse_hex_pattern(args.pattern)
    pattern_hex = pattern_bytes.hex()

    vmmap_csv = capture_initial_regions(args.pid)
    pre_regions = parse_vmmap_csv(vmmap_csv)

    trace_path = Path(args.trace_out).resolve()
    if not args.skip_record:
        ttd_attach_record(
            args.pid,
            trace_path,
            prompt_stop=(not args.no_prompt_stop) and args.record_seconds is None,
            stop_after=args.record_seconds,
            show_window=args.show_recorder_window,
        )
    elif not trace_path.exists():
        raise FileNotFoundError(f"Trace path does not exist: {trace_path}")

    merged = merge_regions(pre_regions)

    regions_out = Path(args.regions_out).resolve()
    write_regions_json(merged, regions_out)

    pattern_path = regions_out.parent / "pattern.txt"
    _write_pattern_file(pattern_hex, pattern_path)

    print(f"[+] VMMap CSV    : {vmmap_csv}")
    print(f"[+] Trace (.run) : {trace_path}")
    print(f"[+] Regions JSON : {regions_out}")
    print(f"[+] Pattern file : {pattern_path}")
    print("\n[i] Manual WinDbg flow:")
    print(f"    - Launch WinDbg Preview (WinDbgX.exe).")
    print(f'    - File -> Open Trace Data... and select "{trace_path}".')
    print("    - Wait for indexing, seek to your desired timepoint.")
    script_path = Path("win_dbg_scripts/scan_regions.js").resolve()
    print("    - In the command window run:")
    print(f'        .scriptload {script_path}')
    escaped_path = str(regions_out).replace('\\', '\\\\')
    print(f'        !scan_regions_fromFiles("{escaped_path}","{pattern_hex}")')
    print("      (The pattern file stores the same hex for reference.)")
    print("      Alternatively, to scan at multiple trace timeslots:")
    print(f'        !scan_regions_fromFiles_timeslots("{escaped_path}","{pattern_hex}",5)')

    return 0


def main() -> None:
    raise SystemExit(run(sys.argv[1:]))


if __name__ == "__main__":
    main()
