"""Serve viewer and multi-size synthetic PDFs for render-benchmark.mjs."""
import json
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "desktop"))
sys.path.insert(0, str(ROOT / "tests"))
import app
import make_sample
from browser_handler import BrowserTestHandler


def write_pdf(path: Path, page_count: int, repeat: str) -> None:
    make_sample.PAGES = [
        f"Page {i + 1}: {repeat} search needle benchmark scroll zoom memory."
        for i in range(page_count)
    ]
    path.write_bytes(make_sample.build())


def write_manual(path: Path) -> None:
    # A full page of selectable technical text with 48 matches per page.
    def page_stream(page: str) -> bytes:
        lines = [
            f"({page}.{line} The configuration registers define the power mode and control the clock frequency.) Tj T*"
            for line in range(1, 49)
        ]
        return ("BT /F1 10 Tf 48 744 Td 14 TL\n" + "\n".join(lines) + "\nET\n").encode("ascii")

    from unittest.mock import patch
    with patch.object(make_sample, "page_stream", page_stream):
        make_sample.PAGES = [str(i) for i in range(1, 241)]
        path.write_bytes(make_sample.build())


with tempfile.TemporaryDirectory(prefix="fast-pdf-bench-") as directory:
    base = Path(directory)
    fixtures = {
        "p100": base / "p100.pdf",
        "p500": base / "p500.pdf",
        "p1200": base / "p1200.pdf",
        "manual": base / "manual.pdf",
        "small": ROOT / "samples" / "demo.pdf",
    }
    write_pdf(fixtures["p100"], 100, "needle")
    write_pdf(fixtures["p500"], 500, "needle")
    write_pdf(fixtures["p1200"], 1200, "needle")
    write_manual(fixtures["manual"])
    if "--stress" in sys.argv:
        fixtures["p8000"] = base / "p8000.pdf"
        write_pdf(fixtures["p8000"], 8000, "needle")
    httpd = app.ViewerHTTPServer(("127.0.0.1", 0), BrowserTestHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    server = httpd
    payload = {
        "port": server.server_port,
        "fixtures": {k: str(v) for k, v in fixtures.items()},
    }
    print(json.dumps(payload), flush=True)
    try:
        threading.Event().wait()
    finally:
        server.shutdown()
