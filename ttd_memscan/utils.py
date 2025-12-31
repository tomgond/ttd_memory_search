"""Assorted helper functions shared across the toolkit."""

from __future__ import annotations

def normalize_hex_string(text: str) -> str:
    """Return a compact lower-case hex string without prefixes or whitespace."""
    cleaned = "".join(ch for ch in text.strip() if ch not in {" ", "\t", "\r", "\n", "_"})
    if cleaned.startswith(("0x", "0X")):
        cleaned = cleaned[2:]
    return cleaned.lower()


def parse_hex_pattern(text: str) -> bytes:
    """
    Parse a little-endian hex string (1–8 bytes expected) into bytes.

    The returned bytes are ordered as provided; callers can reverse if needed.
    """
    hex_str = normalize_hex_string(text)
    if not hex_str:
        raise ValueError("Hex pattern must not be empty.")
    if len(hex_str) % 2:
        raise ValueError("Hex pattern must contain an even number of nibbles.")
    if len(hex_str) // 2 > 8:
        raise ValueError("Hex pattern is longer than 8 bytes.")
    try:
        return bytes.fromhex(hex_str)
    except ValueError as exc:  # pragma: no cover - defensive path
        raise ValueError(f"Invalid hex string: {text!r}") from exc
