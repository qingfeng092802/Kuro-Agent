/**
 * Plain-text Kuro banner for the built-in web terminal.
 *
 * TerminalPanel renders lines as plain text (no ANSI parser), so the cat head
 * and wordmark are supplied separately and styled in the component:
 *   CAT_ART  -> black cat on a dark card
 *   WORD_ART -> cyan KURO lettering
 * The Python CLI has its own ANSI-coloured renderer in kuro/src/kuro/banner.py.
 */

export const CAT_ART = [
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
].join("\n");

export const WORD_ART = [
  "██╗  ██╗██╗   ██╗██████╗  ██████╗ ",
  "██║ ██╔╝██║   ██║██╔══██╗██╔═══██╗",
  "█████╔╝ ██║   ██║██████╔╝██║   ██║",
  "██╔═██╗ ██║   ██║██╔══██╗██║   ██║",
  "██║  ██╗╚██████╔╝██║  ██║╚██████╔╝",
  "╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ",
].join("\n");

export const TAGLINE = "          AUTONOMOUS AGENT CLI";

/** Line prefixes used by TerminalPanel to pick the banner style. */
export const CAT_MARK = "\u0001";
export const WORD_MARK = "\u0002";
