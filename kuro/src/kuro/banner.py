"""Kuro terminal banner: a black cat head plus the KURO wordmark.

Colour is ANSI 24-bit. It is enabled only for a real TTY and disabled for
``--json`` / ``--ndjson`` / pipes, so machine-readable stdout stays clean.
Set KURO_NO_COLOR=1 (or NO_COLOR=1) to force plain text.
"""

from __future__ import annotations

import ctypes
import os
import sys

RESET = "\x1b[0m"

PALETTE: dict[str, tuple[int, int, int] | None] = {
    " ": None,
    "█": (27, 27, 38),      # black cat fur
    "░": (20, 20, 30),      # paws / shading
    "●": (245, 158, 11),    # amber eyes
    "○": (255, 255, 255),   # eye highlight
    "◆": (45, 212, 191),    # cyan pixel accents
    "▼": (5, 5, 10),        # nose
}

CAT_ROWS = [
    "   ██            ██   ",
    "  ████          ████  ",
    "  ██████████████████  ",
    " ████████████████████ ",
    " ██  ●●●●    ●●●●  ██ ",
    " ██  ●○●●    ●○●●  ██ ",
    " ██  ●◆●●    ●◆●●  ██ ",
    " ███████  ▼  ███████ ",
    " ████████████████████ ",
    "  ██████████████████  ",
    "   ████░░░░░░████    ",
]

WORD_ROWS = [
    r"██╗  ██╗██╗   ██╗██████╗  ██████╗ ",
    r"██║ ██╔╝██║   ██║██╔══██╗██╔═══██╗",
    r"█████╔╝ ██║   ██║██████╔╝██║   ██║",
    r"██╔═██╗ ██║   ██║██╔══██╗██║   ██║",
    r"██║  ██╗╚██████╔╝██║  ██║╚██████╔╝",
    r"╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ",
]

CYAN = (45, 212, 191)
MUTED = (125, 145, 165)


def _rgb(color: tuple[int, int, int], text: str) -> str:
    r, g, b = color
    return f"\x1b[38;2;{r};{g};{b}m{text}{RESET}"


def _paint(row: str, color: bool) -> str:
    if not color:
        return row
    parts: list[str] = []
    current: tuple[int, int, int] | None = None
    buffer: list[str] = []
    for char in row:
        shade = PALETTE.get(char)
        if shade != current:
            if buffer:
                chunk = "".join(buffer)
                parts.append(_rgb(current, chunk) if current else chunk)
            buffer = []
            current = shade
        buffer.append(char)
    if buffer:
        chunk = "".join(buffer)
        parts.append(_rgb(current, chunk) if current else chunk)
    return "".join(parts)


def _enable_windows_vt() -> bool:
    """Enable ENABLE_VIRTUAL_TERMINAL_PROCESSING on legacy Windows consoles."""
    if sys.platform != "win32":
        return True
    try:
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.GetStdHandle(-11)
        mode = ctypes.c_ulong()
        if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            return False
        return bool(kernel32.SetConsoleMode(handle, mode.value | 0x0004))
    except Exception:  # noqa: BLE001 - fall back to plain text
        return False


def color_enabled() -> bool:
    if os.environ.get("KURO_NO_COLOR") or os.environ.get("NO_COLOR"):
        return False
    if not sys.stdout.isatty():
        return False
    return _enable_windows_vt()


def render_banner(color: bool | None = None) -> str:
    if color is None:
        color = color_enabled()
    lines = [""]
    lines.extend("      " + _paint(row, color) for row in CAT_ROWS)
    lines.append("")
    for row in WORD_ROWS:
        lines.append("  " + (_rgb(CYAN, row) if color else row))
    lines.append("")
    tagline = "AUTONOMOUS AGENT CLI"
    lines.append("          " + (_rgb(MUTED, tagline) if color else tagline))
    lines.append("")
    return "\n".join(lines)


def print_banner(color: bool | None = None) -> None:
    sys.stdout.write(render_banner(color) + "\n")
    sys.stdout.flush()
