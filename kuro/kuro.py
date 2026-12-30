"""Zero-install launcher: `python kuro.py -p "..." --mock --ndjson`."""

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent / "src"))

from kuro.cli import main  # noqa: E402

raise SystemExit(main())
