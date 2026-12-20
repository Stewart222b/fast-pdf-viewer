"""Run: python3 -m unittest discover -s tests -p 'test_*.py'"""
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from urllib.parse import quote
from http.client import HTTPConnection

SPEC = importlib.util.spec_from_file_location('app', Path(__file__).parents[1] / 'desktop/app.py')
app = importlib.util.module_from_spec(SPEC)
sys.modules.setdefault('app', app)
SPEC.loader.exec_module(app)


class DesktopStorageTests(unittest.TestCase):
    def test_window_reuses_the_app_profile_across_launches(self):
        from unittest.mock import Mock, patch

        webview = Mock(settings={})
        with patch.dict(sys.modules, webview=webview), tempfile.TemporaryDirectory() as home:
            with patch.object(Path, "home", return_value=Path(home)), patch.dict(
                app.os.environ, {"LOCALAPPDATA": home, "XDG_DATA_HOME": home}
            ):
                for port in (17831, 17832):
                    self.assertTrue(app.open_window(f"http://127.0.0.1:{port}/", "Reader"))
            first, second = webview.start.call_args_list
            self.assertIs(first.kwargs.get("private_mode"), False)
            profile = Path(first.kwargs["storage_path"])
            self.assertTrue(profile.is_relative_to(home))
            self.assertIn("fast-pdf-viewer", profile.parts)
            self.assertEqual(first.kwargs, second.kwargs)


class PdfResponseTests(unittest.TestCase):
    def test_unicode_and_special_filenames(self):
        server = app.start_server(0)
        try:
            with tempfile.TemporaryDirectory() as directory:
                for name in ['中文手册.pdf', 'manual.pdf', 'a b.pdf', "a'b;百分%#.pdf"]:
                    with self.subTest(name=name):
                        path = Path(directory) / name
                        payload = b'%PDF-1.4\nfilename regression\n'
                        path.write_bytes(payload)
                        app.set_opened(path)
                        connection = HTTPConnection(*server.server_address, timeout=3)
                        try:
                            connection.request('GET', '/opened.pdf')
                            response = connection.getresponse()
                            self.assertEqual(response.status, 200)
                            self.assertEqual(response.read(), payload)
                            self.assertEqual(response.getheader('Content-Disposition'),
                                             'inline; filename="document.pdf"; filename*=UTF-8\'\'' + quote(name, safe=''))
                        finally:
                            connection.close()
        finally:
            server.shutdown()
            server.server_close()
            app.set_opened(None)


class ConnectionReuseTests(unittest.TestCase):
    def test_disconnected_browser_ends_the_request_loop(self):
        from unittest.mock import Mock

        handler = app.Handler.__new__(app.Handler)
        handler.rfile = Mock()
        for error in (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
            with self.subTest(error=error):
                handler.rfile.readline.side_effect = error
                handler.handle()
                self.assertTrue(handler.close_connection)
        handler.rfile.readline.side_effect = OSError('unexpected I/O failure')
        with self.assertRaisesRegex(OSError, 'unexpected I/O failure'):
            handler.handle()

    def test_one_connection_can_serve_modules_and_pdf_ranges(self):
        server = app.start_server(0, quiet=True)
        connection = HTTPConnection(*server.server_address, timeout=3)
        try:
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / 'reader.pdf'
                path.write_bytes(b'%PDF-1.7\n')
                app.set_opened(path)
                connection.connect()
                sock = connection.sock
                requests = [
                    ('GET', '/js/main.js', {}, 200),
                    ('GET', '/js/search-panel.js', {}, 200),
                    ('HEAD', '/opened.pdf', {}, 200),
                    ('GET', '/opened.pdf', {'Range': 'bytes=0-3'}, 206),
                    ('GET', '/opened.pdf', {'Range': 'bytes=100-'}, 416),
                    ('GET', '/api/startup', {}, 200),
                ]
                for method, target, headers, status in requests:
                    with self.subTest(method=method, target=target, status=status):
                        connection.request(method, target, headers=headers)
                        response = connection.getresponse()
                        self.assertEqual(response.status, status)
                        body = response.read()
                        expected = 0 if method == 'HEAD' else int(response.getheader('Content-Length'))
                        self.assertEqual(len(body), expected)
                        if status == 206:
                            self.assertEqual(body, b'%PDF')
                        self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                        self.assertIs(connection.sock, sock)
        finally:
            connection.close()
            server.shutdown()
            server.server_close()
            app.set_opened(None)


class PdfRangeTests(unittest.TestCase):
    def test_ranges_head_and_document_identity(self):
        server = app.start_server(0)
        try:
            with tempfile.TemporaryDirectory() as directory:
                file = Path(directory) / 'range.pdf'
                data = b'%PDF-' + bytes(range(256)) * 4096
                file.write_bytes(data)
                app.set_opened(file)
                old_id = app.opened['id']
                for header, status, expected in [
                    ('bytes=0-4', 206, data[:5]), ('bytes=5-', 206, data[5:]),
                    ('bytes=-8', 206, data[-8:]), ('bytes=9999999-', 416, b''),
                    ('bytes=-0', 416, b''), ('bytes=8-2', 416, b''),
                    ('bytes=0-1,4-5', 200, data),
                ]:
                    with self.subTest(range=header):
                        c = HTTPConnection(*server.server_address, timeout=3)
                        c.request('GET', '/opened.pdf', headers={'Range': header})
                        r = c.getresponse()
                        self.assertEqual(r.status, status)
                        self.assertEqual(r.read(), expected)
                        if status == 206:
                            self.assertTrue(r.getheader('Content-Range').startswith('bytes '))
                        c.close()
                c = HTTPConnection(*server.server_address, timeout=3)
                c.request('HEAD', '/opened.pdf')
                r = c.getresponse()
                self.assertEqual(r.status, 200)
                self.assertEqual(int(r.getheader('Content-Length')), len(data))
                self.assertEqual(r.getheader('Accept-Ranges'), 'bytes')
                self.assertEqual(r.read(), b'')
                c.close()
                c = HTTPConnection(*server.server_address, timeout=3)
                c.request('GET', '/opened/' + old_id + '.pdf')
                r = c.getresponse()
                self.assertEqual(r.status, 200)
                self.assertEqual(r.read(), data)
                c.close()
                current = app.opened['id']
                c = HTTPConnection(*server.server_address, timeout=3)
                c.request('GET', '/opened.pdf?id=' + current)
                r = c.getresponse()
                self.assertEqual(r.status, 200)
                self.assertEqual(r.read(), data)
                c.close()
                app.set_opened(file)
                c = HTTPConnection(*server.server_address, timeout=3)
                c.request('GET', '/opened.pdf?id=' + old_id)
                self.assertEqual(c.getresponse().status, 409)
                c.close()
                c = HTTPConnection(*server.server_address, timeout=3)
                c.request('GET', '/opened/' + old_id + '.pdf')
                self.assertEqual(c.getresponse().status, 409)
                c.close()
        finally:
            server.shutdown()
            server.server_close()
            app.set_opened(None)


class OpenPathRemovedTests(unittest.TestCase):
    def test_open_path_endpoint_is_disabled(self):
        server = app.start_server(0, quiet=True)
        try:
            connection = HTTPConnection(*server.server_address, timeout=3)
            try:
                payload = b'{"path":"/etc/passwd"}'
                connection.request(
                    'POST',
                    '/api/open-path',
                    body=payload,
                    headers={'Content-Type': 'application/json', 'Content-Length': str(len(payload))},
                )
                response = connection.getresponse()
                self.assertEqual(response.status, 404)
                response.read()
            finally:
                connection.close()
        finally:
            server.shutdown()
            server.server_close()


class BrowserSetOpenedTests(unittest.TestCase):
    def test_set_opened_endpoint_accepts_fixture_path(self):
        root = Path(__file__).resolve().parents[1]
        sys.path.insert(0, str(root / 'desktop'))
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from browser_handler import BrowserTestHandler

        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / 'bench.pdf'
            pdf.write_bytes(b'%PDF-1.4\n')
            server = app.ViewerHTTPServer(('127.0.0.1', 0), BrowserTestHandler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                connection = HTTPConnection(*server.server_address, timeout=3)
                payload = json.dumps({'path': str(pdf)}).encode()
                connection.request(
                    'POST',
                    '/api/browser/set-opened',
                    body=payload,
                    headers={'Content-Type': 'application/json', 'Content-Length': str(len(payload))},
                )
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                data = json.loads(response.read().decode())
                self.assertTrue(data['ok'])
                self.assertEqual(app.opened['path'], str(pdf.resolve()))
                connection.close()
            finally:
                server.shutdown()
                thread.join(timeout=3)
                server.server_close()
                app.set_opened(None)


class DocumentRecoveryTests(unittest.TestCase):
    def test_restore_reactivates_only_known_documents_and_native_target(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            good = Path(directory) / 'good.pdf'
            good.write_bytes(b'%PDF-1.4\n')
            server = app.start_server(0, quiet=True)
            try:
                app.set_opened(good)
                good_id = app.opened['id']
                # More than one failed selection must not lose the last good PDF.
                app.set_opened(Path(directory) / 'broken.pdf')
                app.set_opened(Path(directory) / 'other.pdf')
                connection = HTTPConnection(*server.server_address, timeout=3)
                connection.request('GET', '/opened/' + good_id + '.pdf')
                response = connection.getresponse()
                self.assertEqual(response.status, 409)
                response.read()
                connection.close()
                self.assertFalse(app.Bridge().restore('unknown-id'))
                self.assertFalse(app.Bridge().restore(str(good)))
                self.assertTrue(app.Bridge().restore(good_id))
                connection = HTTPConnection(*server.server_address, timeout=3)
                connection.request('GET', '/opened/' + good_id + '.pdf')
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.read(), good.read_bytes())
                connection.close()
                with patch.object(app.webbrowser, 'open', return_value=True) as native:
                    self.assertTrue(app.Bridge().open_native())
                    native.assert_called_once_with(good.resolve().as_uri())
                app.set_opened(None)
                self.assertFalse(app.Bridge().restore(good_id))
                app.set_opened(good)
                good_id = app.opened['id']
                good.unlink()
                self.assertFalse(app.Bridge().restore(good_id))
            finally:
                server.shutdown()
                server.server_close()
                app.set_opened(None)


class ServerBindTests(unittest.TestCase):
    @unittest.skipUnless(os.name == 'posix', 'POSIX address reuse')
    def test_quick_restart_keeps_the_reading_origin_after_client_disconnect(self):
        first = app.start_server(0, quiet=True)
        port = first.server_port
        connection = HTTPConnection(*first.server_address, timeout=3)
        try:
            # Even a client that requests a server-side close must not force
            # the next window to start on a different localStorage origin.
            connection.request('GET', '/api/startup', headers={'Connection': 'close'})
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            response.read()
            if connection.sock is not None:
                self.assertEqual(connection.sock.recv(1), b'')
        finally:
            connection.close()
            first.shutdown()
            first.server_close()
        with app.ViewerHTTPServer(('127.0.0.1', port), app.Handler) as reopened:
            self.assertEqual(reopened.server_port, port)

    def test_busy_port_falls_back_instead_of_sharing(self):
        first = app.start_server(0, quiet=True)
        try:
            port = first.server_address[1]
            message = StringIO()
            with redirect_stderr(message):
                second = app.start_server(port)
            try:
                self.assertNotEqual(second.server_address[1], port)
                self.assertIn(str(second.server_address[1]), message.getvalue())
                self.assertIn("不同端口的阅读进度和设置相互独立", message.getvalue())
                for listener in (first, second):
                    self.assertFalse(getattr(listener, 'allow_reuse_port', False))
                    self.assertEqual(listener.allow_reuse_address, os.name == 'posix')
            finally:
                second.shutdown()
                second.server_close()
        finally:
            first.shutdown()
            first.server_close()
            app.set_opened(None)


if __name__ == '__main__':
    unittest.main()
