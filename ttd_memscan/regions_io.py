"""Utilities for normalising, merging, and serialising region definitions."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Iterable, List

from .config import MergeTouching


def _try_parse_hex_address(text: str) -> int | None:
    cleaned = text.strip()
    if not cleaned:
        return None
    if cleaned.startswith("0x"):
        cleaned = cleaned[2:]
    if not all(c in "0123456789abcdefABCDEF" for c in cleaned):
        return None
    try:
        return int(cleaned, 16)
    except ValueError:
        return None


def _parse_size_field(text: str) -> int:
    cleaned = text.strip().replace(",", "")
    if not cleaned:
        return 0
    try:
        value = int(cleaned, 10)
    except ValueError:
        return 0
    # VMMap reports region sizes in kilobytes; convert to bytes for consumers.
    return value * 1024


def parse_vmmap_csv(path: Path) -> list[dict[str, int | str]]:
    """
    Parse the VMMap CSV output table.

    The CSV layout begins with summary metadata and totals; the region table
    starts once the header row `Address,Type,Size,...` appears. Nested rows
    (prefixed with whitespace) describe reserved portions and are skipped.
    """
    regions: list[dict[str, int | str]] = []
    with path.open(newline="") as fh:
        reader = csv.reader(fh)
        in_table = False
        for row in reader:
            if not row:
                continue

            first = (row[0] or "").strip()
            if not in_table:
                if first == "Address":
                    in_table = True
                continue

            # Guard against repeated headers or blank lines.
            if first == "Address":
                continue
            if not first:
                continue
            if row[0].startswith(" "):
                # Skip nested sub-rows (reserved/commit breakdowns).
                continue

            addr = _try_parse_hex_address(first)
            if addr is None:
                continue

            size_text = row[2] if len(row) > 2 else ""
            size = _parse_size_field(size_text)
            if size <= 0:
                continue

            tag = (row[1] or "").strip() if len(row) > 1 else ""
            if tag.lower() in {"free", "unusable"}:
                continue
            end = addr + size - 1
            regions.append({"start": addr, "end": end, "tag": tag or "vmmap"})

    return regions


def merge_regions(regions: Iterable[dict[str, int | str]]) -> list[dict[str, int | str]]:
    """Merge overlapping (or touching) regions, preserving order by start."""
    sorted_regs = sorted(regions, key=lambda r: int(r["start"]))
    merged: list[dict[str, int | str]] = []

    for reg in sorted_regs:
        start = int(reg["start"])
        end = int(reg["end"])
        tag = str(reg.get("tag", ""))

        if not merged:
            merged.append({"start": start, "end": end, "tag": tag})
            continue

        last = merged[-1]
        should_merge = start <= int(last["end"])
        if MergeTouching:
            should_merge = start <= int(last["end"]) + 1

        if should_merge and tag == last.get("tag", ""):
            last["end"] = max(int(last["end"]), end)
        else:
            merged.append({"start": start, "end": end, "tag": tag})

    return merged


def write_regions_json(regions: list[dict[str, int | str]], out_path: Path) -> None:
    payload = {"regions": regions}
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)


def read_regions_json(path: Path) -> list[dict[str, int | str]]:
    with path.open(encoding="utf-8") as fh:
        data = json.load(fh)
    return list(data.get("regions", []))
