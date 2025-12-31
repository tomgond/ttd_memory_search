# ttd-memscan

Time Travel Debugging (TTD) does **not** take a full user-space memory snapshot when a recording starts; the trace only knows about allocations and accesses that occur after the recorder attaches. That makes whole-process memory searches impossible unless you bring your own baseline map. This toolkit wraps Sysinternals VMMap to capture the committed regions **before** the trace, then relies on a WinDbg JS helper to fold in traced allocations and scan the union at the TTD timepoint you choose.

## How it works

1. VMMap CLI exports a CSV of committed regions for the target PID.
2. (Optional) TTD injector records a `.run` trace of the process.
3. All regions are merged into `output/regions.json`, and the requested hex pattern is normalised into `output/pattern.txt`.
4. WinDbg Preview loads the trace and runs `win_dbg_scripts/scan_regions.js`, which augments the regions with traced modules/allocations at scan time and searches for the pattern.

## Repository layout

```
ttd-memscan/
|-- README.md
|-- AGENTS.md                # Author/agent brief
|-- pyproject.toml
|-- ttd_memscan/
|   |-- __init__.py
|   |-- config.py            # Tool paths, environment overrides, heuristics
|   |-- utils.py             # Hex parsing, paging utilities
|   |-- vmmap_capture.py     # VMMap CSV export (VMMap is required)
|   |-- ttd_capture.py       # TTD attach/spawn helpers
|   |-- regions_io.py        # CSV/JSON ingestion + merge utilities
|   |-- ttd_regions.py       # Trace replay and runtime region discovery (used by JS helper)
|   `-- scan_workflow.py     # End-to-end orchestrator CLI
|-- win_dbg_scripts/
|   `-- scan_regions.js      # WinDbg JavaScript scanner
|-- scripts/
|   |-- build_demo.ps1       # Builds the demo C program
|   `-- demo_run.ps1         # Example end-to-end invocation
|-- src/
|   `-- ttd_memscan_demo.c   # Test program emitting the target pattern
`-- output/                  # Default artefact directory
```

## Install

Prerequisites: Python 3.11, a TTD-capable WinDbg install, and the VMMap CLI (bundled under `utils\vmmap.exe`).

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e .
```

Configure tool locations via environment variables or edit `config.py`:

* `TTD_MEMSCAN_VMMAP` (path to `vmmap.exe`)
* `TTD_MEMSCAN_TTDINJECTOR` (path to your TTD injector/recorder)
* `TTD_MEMSCAN_WINDBGCLI` (CLI-capable debugger such as `WinDbgX.exe`, `windbg.exe`, or `cdb.exe`) for future use for headless run.  Currently not needed

Heuristics:

* `TTD_MEMSCAN_MERGE_TOUCHING` (merge adjacent regions; default: on)
* `TTD_MEMSCAN_INCLUDE_STACKS` (add thread stacks during runtime augmentation; default: on, used by JS helper)
* `TTD_MEMSCAN_VMMAP_FORCE64` (pass `-64` to VMMap; default: on)

## Execution flow (CLI)

Run the orchestrator against a live PID. The recorder prompts before stopping unless you supply a timer or tell it to run until exit.

```powershell
# Basic capture + scan plan
py -m ttd_memscan.scan_workflow --pid 1234 --pattern 1122334455667788
```

Outputs land under `output/` by default:

* `vmmap_<pid>.csv` – VMMap snapshot captured before the trace
* `trace.run` – TTD recording (if you did not pass `--skip-record`)
* `regions.json` - merged regions from VMMap
* `pattern.txt` – normalised hex string you supplied

## Scanning in WinDbg Preview

1. Launch WinDbg Preview and open `output\trace.run`.
2. Let indexing finish, then seek to the timepoint you want to inspect.
3. In the command window:
   ```
   .scriptload win_dbg_scripts\scan_regions.js
   !scan_regions_fromFiles "output\regions.json" "1122334455667788"
   ```
   Substitute the pattern you used earlier (or copy from `output\pattern.txt`). The script re-adds loaded modules and traced allocations, scans in chunks, and logs hits with position and module details. Use `!scan_regions_fromFiles_timeslots` to scan multiple points across the trace.
4. Notice that the scan is relavent to the current point in time. Running the scan at different timeslots can yield different results

## Example

Building and running test binary
```powershell
F:\Projects\ttd_memory_search\scripts>powershell .\build_demo.ps1
[*] Invoking cl via C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" && cl /nologo /Zi /W4 /EHsc /Fe:build\ttd_memscan_demo.exe src\ttd_memscan_demo.c
**********************************************************************
** Visual Studio 2022 Developer Command Prompt v17.12.1
** Copyright (c) 2022 Microsoft Corporation
**********************************************************************
[vcvarsall.bat] Environment initialized for: 'x64'
ttd_memscan_demo.c
[+] Build completed: build\ttd_memscan_demo.exe

F:\Projects\ttd_memory_search\scripts>cd ..\build

F:\Projects\ttd_memory_search\build>ttd_memscan_demo.exe
ttd_memscan demo pattern: 1122334455667788
[i] Demo process PID: 14204

[pause] Stage 1: attach WinDbg / start TTD before runtime allocations.
    Press Enter to continue...
```

Start recording:

(Run as Administrator)
```powershell
F:\Projects\ttd_memory_search>.venv\Scripts\activate.bat
(.venv) F:\Projects\ttd_memory_search>cd Projects
(.venv) F:\Projects\ttd_memory_search>py -m ttd_memscan.scan_workflow --pid 14204 --pattern 1122334455667788
[i] Recording active. Press Enter to stop...

[+] VMMap CSV    : F:\Projects\ttd_memory_search\output\vmmap_14204.csv
[+] Trace (.run) : F:\Projects\ttd_memory_search\output\trace.run
[+] Regions JSON : F:\Projects\ttd_memory_search\output\regions.json
[+] Pattern file : F:\Projects\ttd_memory_search\output\pattern.txt

[i] Manual WinDbg flow:
    - Launch WinDbg Preview (WinDbgX.exe).
    - File -> Open Trace Data... and select "F:\Projects\ttd_memory_search\output\trace.run".
    - Wait for indexing, seek to your desired timepoint.
    - In the command window run:
        .scriptload F:\Projects\ttd_memory_search\win_dbg_scripts\scan_regions.js
        !scan_regions_fromFiles("F:\\Projects\\ttd_memory_search\\output\\regions.json","1122334455667788")
      (The pattern file stores the same hex for reference.)
      Alternatively, to scan at multiple trace timeslots:
        !scan_regions_fromFiles_timeslots("F:\\Projects\\ttd_memory_search\\output\\regions.json","1122334455667788",5)
```

Finishing test run:

```powershell
[+] Pattern written to allocated region at 000001E94DCC0200

[pause] Stage 2: runtime allocation is populated; inspect it before patching static memory.
    Press Enter to continue...

[+] Pattern written to static region at 00007FF79F1A7568

[pause] Press enter to exit. Close TTD recording before closing this window.
    Press Enter to continue...
```



Run in Windbg - Load trace, and go to the end where the memory is allocated


```windbg
0:000> g
TTD: End of trace reached.
(3e08.c90): Break instruction exception - code 80000003 (first/second chance not available)
Time Travel Position: 21:1 [Unindexed] Index
ntdll!NtReadFile+0x14:
00007ffc`8c2cd664 c3              ret

0:000> .scriptload F:\Projects\ttd_memory_search\win_dbg_scripts\scan_regions.js
[scan_regions] scan_regions.js loaded.
[scan_regions] usage: !scan_regions_fromFiles("C:\\Projects\\ttd_memory_search-1\\output\\regions.json","1122334455667788"[, chunkSize])

...

JavaScript script successfully loaded from 'F:\Projects\ttd_memory_search\win_dbg_scripts\scan_regions.js'
0:000> !scan_regions_fromFiles("F:\\Projects\\ttd_memory_search\\output\\regions.json","1122334455667788")
[scan_regions] scan_regions_fromFiles: regions="F:\Projects\ttd_memory_search\output\regions.json" pattern="1122334455667788" chunk=""
[scan_regions] readJson: F:\Projects\ttd_memory_search\output\regions.json
[scan_regions] readJson: read 2095 bytes in 2 ms
[scan_regions] readJson: JSON parsed OK
[scan_regions] regionsFromJsonObject: 22 user regions in 0 ms
[scan_regions]   [user 1/22] Private Data 0x7ffe0000..0x7ffe0fff (0x1000)
[scan_regions]   [user 2/22] Private Data 0x7ffe8000..0x7ffe8fff (0x1000)
[scan_regions]   [user 3/22] Thread Stack 0x36b5e50000..0x36b5f4ffff (0x100000)
[scan_regions]   [user 4/22] Private Data 0x36b6000000..0x36b61fffff (0x200000)

... More pre existing regions taken from vmmap output
... Regions found from dynamic allocations: ...
[scan_regions] calls present @1C:CC (78.26086956521739%) â†’ KBase!VirtualAlloc=1 NtAlloc=1 NtMap=0 RtlAlloc=0
[scan_regions]   [KBase!VirtualAlloc #1] retBase=0x1e94dcc0000 size=0x1000 t=A:D5

... Searching within a region: ...

[scan_regions] [region 13/22] alloc:VirtualAlloc 0x1e94dcc0000..0x1e94dcc0fff (0x1000)
[scan_regions]     read total=4096/4096 bytes in 0 ms chunks=1
[scan_regions]     search: len=4096 pat=8 hits=1 (0 ms)
[scan_regions] hit slot 1/1 (78%) address=0x1e94dcc0200 value=11 22 33 44 55 66 77 88 region=alloc:VirtualAlloc position=1C:CC (78.26086956521739%)

... Final hits

[scan_regions] scan: done. hits=3 totalMs=216
[scan_regions] hits: 3
[scan_regions] 1. slot 1/1 (78%) position=1C:CC (78.26086956521739%) address=0x1e94dcc0200 alloc:VirtualAlloc value=11 22 33 44 55 66 77 88
[scan_regions]    write time=C:1A (8.70%) percent=8.70% ip=unknown module=unknown
[scan_regions] 2. slot 1/1 (78%) position=1C:CC (78.26086956521739%) address=0x7ff79f190f20 Image (ASLR) module=F:\Projects\ttd_memory_search\build\ttd_memscan_demo.exe+0x80f20 value=11 22 33 44 55 66 77 88
[scan_regions] 3. slot 1/1 (78%) position=1C:CC (78.26086956521739%) address=0x7ff79f1a7568 Image (ASLR) module=F:\Projects\ttd_memory_search\build\ttd_memscan_demo.exe+0x97568 value=11 22 33 44 55 66 77 88
[scan_regions]    write time=18:20 (60.87%) percent=60.87% ip=unknown module=unknown
```

Notice that if we attach Windbg using the script after the memory was written in the test binary, we see this result:
Notice how the first hit became `Private Data` instead of `VirtualAlloc`

```powershell
[scan_regions]     read total=2064384/2064384 bytes in 5 ms chunks=8
[scan_regions]     search: len=2064384 pat=8 hits=0 (5 ms)
[scan_regions] scan: done. hits=3 totalMs=117
[scan_regions] hits: 3
[scan_regions] 1. slot 1/1 (0%) position=7:0 (0%) address=0x13f0a2c0200 Private Data value=11 22 33 44 55 66 77 88
[scan_regions] 2. slot 1/1 (0%) position=7:0 (0%) address=0x7ff79f190f20 Image (ASLR) module=F:\Projects\ttd_memory_search\build\ttd_memscan_demo.exe+0x80f20 value=11 22 33 44 55 66 77 88
[scan_regions] 3. slot 1/1 (0%) position=7:0 (0%) address=0x7ff79f1a7568 Image (ASLR) module=F:\Projects\ttd_memory_search\build\ttd_memscan_demo.exe+0x97568 value=11 22 33 44 55 66 77 88
@$scan_regions_fromFiles("F:\\Projects\\ttd_memory_search\\output\\regions.json","1122334455667788") : 1. slot 1/1 (0%) position=7:0 (0%) address=0x13f0a2c0200 Private Data value=11 22 33 44 55 66 77 88.2. slot 1/1 (0%) position=7:0 (0%) address=0x7ff79f190f20 Image (ASLR) module=F:\Projects\ttd_memory_search\build\ttd_memscan_demo.exe+0x80f20 value=11 22 33 44 55 66 77 88.3. slot 1/1 (0%) position=7:0 (0%) address=0x7ff79f1a7568 Image (ASLR) module=F:\Projects\ttd_memory_search\build\ttd_memscan_demo.exe+0x97568 value=11 22 33 44 55 66 77 88
    Length           : 0x1bd
```


## Inspirations

* yara-ttd "Mode 1" memory scanning flow: https://github.com/microsoft/WinDbg-Samples/tree/master/TTD/YARA
* Sysinternals VMMap for lightweight region snapshots: https://learn.microsoft.com/sysinternals/downloads/vmmap
