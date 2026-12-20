from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import uuid
import sys
import threading
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

def _web_dir() -> Path:
    here = Path(__file__).resolve().parent
    for root in (here.parent, here):
        web = root / "web"
        if web.is_dir():
            return web
    raise FileNotFoundError("找不到 web/ 资源目录，请在仓库根目录运行或 pip install -e .")


WEB = _web_dir()
ROOT = WEB.parent

opened_lock = threading.Lock()
opened: dict[str, object] = {"path": None, "name": None, "id": None}
opened_documents: dict[str, dict[str, object]] = {}
OPENED_PATH = re.compile(r"^/opened(?:/([0-9a-f]{32})\.pdf|\.pdf)$")


class ViewerHTTPServer(ThreadingHTTPServer):
    # ES module imports arrive in bursts, before the accept loop can drain them.
    request_queue_size = 64
    # A port change loses access to the previous localStorage origin.
    # Rebind during TIME_WAIT on POSIX without sharing an active listener.
    # Windows address reuse can also take over a live binding.
    allow_reuse_address = os.name == "posix"
    allow_reuse_port = False
    daemon_threads = True


class Handler(SimpleHTTPRequestHandler):
    # Reuse connections across module imports and PDF range requests. Avoid
    # delaying small responses and bound how long idle workers stay around.
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 20

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB), **kwargs)

    def handle(self) -> None:
        # Browser tabs may close between requests or cancel a PDF range mid-write.
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def log_message(self, format: str, *args) -> None:  # noqa: A003
        sys.stderr.write("[http] " + (format % args) + "\n")

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path == "/api/startup":
            with opened_lock:
                payload = {
                    "path": opened.get("path"),
                    "name": opened.get("name"),
                    "id": opened.get("id"),
                    "hasFile": bool(opened.get("path")),
                }
            self._json(payload)
            return
        opened_match = OPENED_PATH.match(parsed.path)
        if opened_match:
            self._serve_opened(opened_match.group(1))
            return
        super().do_GET()

    def do_POST(self) -> None:  # noqa: N802
        self.send_error(404)

    def do_HEAD(self) -> None:  # noqa: N802
        opened_match = OPENED_PATH.match(urlparse(self.path).path)
        if opened_match:
            self._serve_opened(opened_match.group(1), head_only=True)
        else:
            super().do_HEAD()

    def _serve_opened(self, path_id: str | None = None, head_only: bool = False) -> None:
        requested_id = path_id or parse_qs(urlparse(self.path).query).get("id", [None])[0]
        with opened_lock:
            path = opened.get("path")
            current_id = opened.get("id")
            if requested_id is not None and requested_id != current_id:
                self.send_error(409, "Document changed; reopen the PDF")
                return
        if not path:
            self.send_error(404, "No PDF opened")
            return
        file_path = Path(str(path))
        try:
            source = file_path.open("rb")
        except OSError:
            self.send_error(404, "PDF missing or unreadable")
            return
        with source:
            stat = os.fstat(source.fileno())
            size = stat.st_size
            etag = f'"{stat.st_mtime_ns:x}-{size:x}"'
            start, end, status = 0, size - 1, 200
            header = self.headers.get("Range", "")
            if self.headers.get("If-Range", etag) == etag:
                match = re.fullmatch(r"bytes=(\d*)-(\d*)", header)
                if match and any(match.groups()):
                    first, last = match.groups()
                    if first:
                        start = int(first)
                        end = min(int(last), size - 1) if last else size - 1
                    else:
                        start = max(0, size - int(last))
                    if start >= size or start > end or (not first and int(last) == 0):
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    status = 206
            self.send_response(status)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("ETag", etag)
            self.send_header("Content-Length", str(max(0, end - start + 1)))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header(
                "Content-Disposition",
                f"inline; filename=\"document.pdf\"; filename*=UTF-8''{quote(file_path.name, safe='')}",
            )
            self.end_headers()
            if head_only:
                return
            source.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                chunk = source.read(min(256 * 1024, remaining))
                if not chunk:
                    # A truncated file cannot satisfy the declared length.
                    self.close_connection = True
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def set_opened(path: str | os.PathLike[str] | None) -> None:
    with opened_lock:
        if not path:
            opened_documents.clear()
            opened["path"] = None
            opened["name"] = None
            opened["id"] = None
            return
        p = Path(path).resolve()
        opened["path"] = str(p)
        opened["name"] = p.name
        opened["id"] = uuid.uuid4().hex
        opened_documents[str(opened["id"])] = opened.copy()


def ensure_pdfjs() -> None:
    desktop = Path(__file__).resolve().parent
    if str(desktop) not in sys.path:
        sys.path.insert(0, str(desktop))
    from bootstrap_pdfjs import installed_valid, main as bootstrap

    if not installed_valid():
        bootstrap()


DEFAULT_PORT = 17831


def start_server(port: int = DEFAULT_PORT, *, quiet: bool = False) -> ThreadingHTTPServer:
    mimetypes.add_type("application/javascript", ".mjs")
    mimetypes.add_type("application/wasm", ".wasm")
    preferred = port
    httpd = bind_server(port)
    bound_port = httpd.server_address[1]
    if not quiet and preferred not in (0, bound_port):
        print(
            f"警告：端口 {preferred} 已被占用，已改用 {bound_port}。"
            "不同端口的阅读进度和设置相互独立。",
            file=sys.stderr,
        )
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd


def bind_server(port: int) -> ViewerHTTPServer:
    if port == 0:
        return ViewerHTTPServer(("127.0.0.1", 0), Handler)
    errors: list[OSError] = []
    for candidate in range(port, port + 30):
        try:
            return ViewerHTTPServer(("127.0.0.1", candidate), Handler)
        except OSError as exc:
            errors.append(exc)
    raise OSError(f"无法监听 127.0.0.1:{port}-{port + 29}") from errors[-1]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Fast PDF Viewer – AI Translation")
    parser.add_argument("pdf", nargs="?", help="要打开的 PDF 路径")
    parser.add_argument(
        "--browser",
        action="store_true",
        help="强制使用系统浏览器而不是桌面窗口",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"本地 HTTP 端口（默认 {DEFAULT_PORT}，被占用时自动尝试后续端口）",
    )
    return parser.parse_args()


class Bridge:
    def restore(self, document_id):
        # Only reactivate files explicitly selected in this session. Old HTTP
        # URLs remain invalid until the reader requests recovery via the bridge.
        if not isinstance(document_id, str):
            return False
        with opened_lock:
            document = opened_documents.get(document_id)
            if not document or not Path(str(document["path"])).is_file():
                return False
            opened.update(document)
            return True

    def pick(self):
        import webview

        window = webview.windows[0]
        result = window.create_file_dialog(
            webview.OPEN_DIALOG,
            file_types=("PDF (*.pdf)",),
        )
        if not result:
            return None
        path = result[0]
        set_opened(path)
        with opened_lock:
            return {"name": opened["name"], "id": opened["id"], "path": opened["path"]}

    def open_native(self):
        with opened_lock:
            path = opened.get("path")
        if not path:
            return False
        file_path = Path(path)
        if not file_path.is_file():
            return False
        return webbrowser.open(file_path.resolve().as_uri())


def webview_profile() -> Path:
    if sys.platform == "win32":
        root = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support"
    else:
        root = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return root / "fast-pdf-viewer" / "webview"


def open_window(url: str, title: str) -> bool:
    try:
        import webview
    except ImportError:
        return False

    # Enable the same Blob download action used by the browser/extension reader.
    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.create_window(
        title,
        url,
        js_api=Bridge(),
        width=1280,
        height=860,
        min_size=(900, 600),
        background_color="#12141A",
        text_select=True,
    )
    # Private mode clears the local storage used for preferences and reading progress.
    webview.start(private_mode=False, storage_path=str(webview_profile()))
    return True


def main() -> None:
    args = parse_args()
    ensure_pdfjs()
    if args.pdf:
        set_opened(args.pdf)

    httpd = start_server(args.port)
    host, port = httpd.server_address
    url = f"http://{host}:{port}/"
    print(f"Fast PDF Viewer – AI Translation running at {url}", flush=True)

    try:
        if not args.browser:
            if open_window(url, "Fast PDF Viewer – AI Translation"):
                return
            print("未安装 pywebview，改为打开浏览器。可运行: pip install -r requirements.txt")

        webbrowser.open(url)
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main()
