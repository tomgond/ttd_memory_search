# Agent Brief

**Goal**
Locate an arbitrary 1–8 byte value anywhere in user-space memory of a WinDbg Time-Travel Debugging (TTD) recording by:
1. Capturing pre-record memory regions with VMMap.
2. Augmenting those regions with runtime allocations discovered during scan time.
3. Scanning the union of regions at a chosen TTD timepoint.

## Architecture Snapshot

1. **Pre-attach region capture**
   `ttd_memscan.vmmap_capture` launches the bundled VMMap CLI (`utils\vmmap.exe`) to export a CSV describing the target’s committed regions. VMMap is a strict dependency; the previous VirtualQueryEx fallback was removed after ctypes inconsistencies.

2. **TTD capture**
   `ttd_memscan.ttd_capture` contains attach/spawn helpers that wrap a user-supplied TTD injector (path configured via `TTD_MEMSCAN_TTDINJECTOR`). Stopping a trace remains injector-specific.

3. **Region augmentation**
   VMMap output feeds `regions.json` directly. Runtime augmentation now happens inside WinDbg via `win_dbg_scripts\scan_regions.js` to add modules/allocations (and optional stacks) at scan time. The Python-side `ttd_regions.py` is available for future headless replay but is not invoked by the CLI.

4. **Search**
   `ttd_memscan.scan_workflow` orchestrates the pipeline: VMMap CSV → optional TTD capture → merged `regions.json` plus a normalised pattern string (no runtime augmentation).
   The WinDbg JavaScript helper (`win_dbg_scripts\scan_regions.js`) expects the hex bytes directly (e.g. `!scan_regions_fromFiles "regions.json" "de ad be ef"`), augments the region set with loaded modules and `dx`-discovered allocations, and performs the scan at the current TTD position (or across time slots).

## Repository Layout

```
ttd-memscan/
|-- README.md
|-- AGENTS.md
|-- PROGRESS.md
|-- pyproject.toml
|-- ttd_memscan/
|   |-- config.py
|   |-- utils.py
|   |-- vmmap_capture.py
|   |-- regions_io.py
|   |-- ttd_capture.py
|   |-- ttd_regions.py
|   `-- scan_workflow.py
|-- win_dbg_scripts/scan_regions.js
|-- scripts/ (build_demo.ps1, demo_run.ps1)
`-- src/ttd_memscan_demo.c
```

## Implementation Highlights & Lessons

* **VMMap integration**
  * Default path points to the repo-local `utils\vmmap.exe`. Override with `TTD_MEMSCAN_VMMAP`.
  * Optional `TTD_MEMSCAN_VMMAP_FORCE64` controls the `-64` flag (enabled by default).
  * VMMap is the single authoritative source of pre-attach regions; VirtualQueryEx fallback was removed.

* **Parsing VMMap CSV output**
  * `regions_io.parse_vmmap_csv` skips the summary section, ingests the `Address,Type,Size,...` table, ignores nested indented rows, and drops `Free`/`Unusable` classifications.
  * Size strings with thousands separators are normalised; start/end addresses derive from the hex `Address` column.

* **Workflow CLI**
  * Validates 1–8 byte patterns via `parse_hex_pattern`.
  * Emits `pattern.txt` alongside `regions.json` and replays usage instructions for the WinDbg JS script.

* **Demo instrumented program**
  * `src/ttd_memscan_demo.c` allocates a runtime heap buffer and patches a static module region (after `VirtualProtect`).
  * The program prints its PID, exposes four interactive pauses, and relies on the tooling to locate both pattern copies.

* **Runtime augmentation**
  * Happens in `scan_regions.js` inside WinDbg using `dx -j` (modules, VirtualAlloc/MapView calls, optional stacks). Python CLI no longer augments regions.

## Known Gaps

1. TTD capture stop/cleanup remains injector-specific; no automated stop logic beyond timers/prompts.
2. VMMap CSV schema has been validated on a limited set of processes; code/data filtering is not implemented.
3. No automated tests; manual verification via the demo program + WinDbg is expected.

## Next Steps Toward Full Demo Flow

1. Exercise the full workflow against `ttd_memscan_demo.exe` under TTD, verifying hits in both regions.
2. Add optional filtering/reporting (resolve hits to module/section offsets, track freed regions).
3. Broaden VMMap CSV validation across more targets and Windows builds.
4. Document a recorded end-to-end walkthrough once runtime augmentation is exercised widely.

_Last updated: 2025-11-05_
