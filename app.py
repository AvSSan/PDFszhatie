import argparse
import errno
import json
import logging
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from os import fstat
from pathlib import Path
import shutil
import sys
import sysconfig
from tempfile import TemporaryDirectory
from threading import Lock, Thread
from urllib.parse import urlsplit
from uuid import uuid4
import webbrowser


ROOT = Path(__file__).resolve().parent
LOCAL_DEPS = ROOT / ".deps"
if LOCAL_DEPS.is_dir():
    sys.path.insert(0, str(LOCAL_DEPS))
LOCAL_PACKAGES = sysconfig.get_path(
    "platlib", vars={"base": str(LOCAL_DEPS), "platbase": str(LOCAL_DEPS)}
)
if Path(LOCAL_PACKAGES).is_dir():
    sys.path.insert(0, LOCAL_PACKAGES)


def load_pymupdf():
    try:
        import pymupdf

        if not (
            callable(pymupdf.open)
            and callable(pymupdf.Document.rewrite_images)
            and issubclass(pymupdf.FileDataError, Exception)
            and issubclass(pymupdf.EmptyFileError, Exception)
            and pymupdf.pymupdf_version_tuple >= (1, 27)
        ):
            raise ImportError("PyMuPDF 1.27 or newer with PDF support is required.")
    except (ImportError, AttributeError, OSError, TypeError) as error:
        raise SystemExit(f"PDF Compact: PyMuPDF could not be loaded ({error}). Run start.bat to repair it.") from None
    return pymupdf


pymupdf = load_pymupdf()


HOST = "127.0.0.1"
DEFAULT_PORT = 8765
MAX_FILE_BYTES = 3 * 1024 ** 3 // 2
COPY_BLOCK_BYTES = 1024 * 1024
RESULT_PREFIX = "/api/results/"
PROGRESS_CONTENT_TYPE = "application/x-ndjson; charset=utf-8"
PROFILES = {
    "lossless": None,
    "balanced": {"dpi_threshold": 300, "dpi_target": 240, "quality": 88, "bitonal": False},
    "maximum": {"dpi_threshold": 180, "dpi_target": 150, "quality": 75, "bitonal": True},
}
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}
# PyMuPDF calls must run one at a time, even if several browser tabs are open.
PDF_LOCK = Lock()


class PDFError(ValueError):
    pass


def compact(document, destination):
    document.save(
        destination,
        garbage=4,
        deflate=True,
        deflate_images=True,
        deflate_fonts=True,
        use_objstms=1,
        compression_effort=100,
        no_new_id=True,
        raise_on_repair=True,
    )
    with pymupdf.open(destination) as saved:
        if saved.is_repaired or saved.page_count != document.page_count:
            raise RuntimeError("Invalid optimization result")
    return destination.stat().st_size


def compress_pdf(source, profile, report=lambda stage: None):
    report("checking")
    with source.open("rb") as file:
        if b"%PDF-" not in file.read(1024):
            raise PDFError("Файл не распознан как PDF.")
    try:
        document = pymupdf.open(source)
    except (pymupdf.FileDataError, pymupdf.EmptyFileError) as error:
        raise PDFError("Не удалось открыть PDF. Возможно, файл повреждён.") from error

    with document:
        if document.needs_pass or document.xref_get_key(-1, "Encrypt")[0] != "null":
            raise PDFError("PDF зашифрован. Сначала снимите защиту и добавьте файл снова.")
        if document.page_count == 0:
            raise PDFError("В PDF нет страниц.")

        signature_flags = document.get_sigflags()
        if signature_flags >= 2 or (
            document.is_form_pdf
            and any(widget.is_signed for page in document for widget in page.widgets())
        ):
            return source, "signed"

        best, method = source, "original"
        best_size = source.stat().st_size
        lossless = source.with_name("lossless.pdf")
        report("lossless")
        try:
            lossless_size = compact(document, lossless)
            if lossless_size < best_size:
                best, method, best_size = lossless, "lossless", lossless_size
        except (RuntimeError, ValueError):
            logging.exception("Lossless PDF optimization failed")
        if best != lossless:
            lossless.unlink(missing_ok=True)

        image_settings = PROFILES[profile]
        if image_settings is not None:
            try:
                report("images")
                document.rewrite_images(**image_settings)
                optimized = source.with_name("optimized.pdf")
                report("saving")
                optimized_size = compact(document, optimized)
                # Avoid resampling in the default profile if the extra saving is negligible.
                saved_bytes = best_size - optimized_size
                if saved_bytes > 0 and (profile != "balanced" or saved_bytes * 100 >= 3 * best_size):
                    best, method = optimized, "images"
            except (RuntimeError, ValueError):
                logging.exception("PDF image optimization failed")

        return best, method


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(60)
        super().setup()

    @property
    def local_address(self):
        return f"{HOST}:{self.server.server_port}"

    def send_headers(self, status, content_type, size, **headers):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        if size is not None:
            self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()

    def send_body(self, status, content_type, body, **headers):
        try:
            self.send_headers(status, content_type, len(body), **headers)
            self.wfile.write(body)
        except (ConnectionError, TimeoutError):
            pass

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_body(status, "application/json; charset=utf-8", body)

    def send_problem(self, status, message):
        self.send_json(status, {"error": message})

    def send_event(self, **data):
        try:
            self.wfile.write((json.dumps(data, ensure_ascii=False) + "\n").encode("utf-8"))
        except (ConnectionError, TimeoutError):
            pass

    def send_pdf(self, path, **headers):
        with path.open("rb") as file:
            size = fstat(file.fileno()).st_size
            try:
                self.send_headers(HTTPStatus.OK, "application/pdf", size, **headers)
                shutil.copyfileobj(file, self.wfile, COPY_BLOCK_BYTES)
            except (ConnectionError, TimeoutError):
                pass

    def is_local_request(self):
        return self.headers.get("Host") == self.local_address and self.headers.get("Origin") in (
            None, f"http://{self.local_address}"
        )

    def result_path(self, path):
        token = path.removeprefix(RESULT_PREFIX)
        if path != token and len(token) == 32 and all(char in "0123456789abcdef" for char in token):
            return self.server.work_dir / f"{token}.pdf"
        return None

    def do_GET(self):
        path = urlsplit(self.path).path
        if not self.is_local_request():
            self.send_problem(HTTPStatus.NOT_FOUND, "Страница не найдена.")
            return
        asset = ASSETS.get(path)
        if asset is not None:
            filename, content_type = asset
            self.send_body(HTTPStatus.OK, content_type, (ROOT / "web" / filename).read_bytes())
            return
        result = self.result_path(path)
        if result is not None:
            try:
                self.send_pdf(result, **{"Content-Disposition": "attachment"})
                return
            except FileNotFoundError:
                pass
        self.send_problem(HTTPStatus.NOT_FOUND, "Страница или файл не найдены.")

    def do_DELETE(self):
        result = self.result_path(urlsplit(self.path).path)
        if not self.is_local_request() or result is None:
            self.send_problem(HTTPStatus.NOT_FOUND, "Файл не найден.")
            return
        try:
            result.unlink(missing_ok=True)
        except PermissionError:
            # Windows may still have the file open for an active download.
            self.send_problem(HTTPStatus.CONFLICT, "Файл ещё скачивается.")
            return
        self.send_body(HTTPStatus.NO_CONTENT, "application/json", b"")

    def receive_pdf(self, path, size):
        with path.open("wb") as file:
            while size:
                block = self.rfile.read(min(size, COPY_BLOCK_BYTES))
                if not block:
                    raise EOFError
                file.write(block)
                size -= len(block)

    def do_POST(self):
        if not self.is_local_request():
            self.send_problem(HTTPStatus.FORBIDDEN, "Откройте приложение по локальному адресу.")
            return

        path = urlsplit(self.path).path
        profile = path.removeprefix("/api/compress/")
        if path == profile or profile not in PROFILES:
            self.send_problem(HTTPStatus.NOT_FOUND, "Профиль сжатия не найден.")
            return
        if self.headers.get_content_type() != "application/pdf":
            self.send_problem(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Выберите файл PDF.")
            return

        try:
            file_size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            file_size = 0
        if file_size <= 0:
            self.send_problem(HTTPStatus.BAD_REQUEST, "Файл пуст.")
            return
        if file_size > MAX_FILE_BYTES:
            self.send_problem(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Размер файла превышает 1,5 ГБ.")
            return
        json_result = self.headers.get("Accept") == "application/json"
        streaming = False

        def report(stage):
            if streaming:
                self.send_event(stage=stage)

        def send_error(status, message):
            if streaming:
                self.send_event(error=message)
            else:
                self.send_problem(status, message)

        try:
            with TemporaryDirectory(dir=self.server.work_dir) as work_dir:
                source = Path(work_dir) / "source.pdf"
                self.receive_pdf(source, file_size)
                if json_result and self.headers.get("X-PDF-Progress") == "1":
                    # The HTTP/1.0 connection closes after the final progress event.
                    self.send_headers(HTTPStatus.OK, PROGRESS_CONTENT_TYPE, None)
                    streaming = True
                    report("queued")
                with PDF_LOCK:
                    result, method = compress_pdf(source, profile, report)
                if not json_result:
                    self.send_pdf(result, **{"X-PDF-Result": method})
                    return
                report("finishing")
                token = uuid4().hex
                size = result.stat().st_size
                result.replace(self.server.work_dir / f"{token}.pdf")
            result_data = {"url": f"{RESULT_PREFIX}{token}", "bytes": size, "method": method}
            if streaming:
                self.send_event(result=result_data)
            else:
                self.send_json(HTTPStatus.OK, result_data)
        except EOFError:
            send_error(HTTPStatus.BAD_REQUEST, "Файл получен не полностью.")
        except TimeoutError:
            send_error(HTTPStatus.REQUEST_TIMEOUT, "Файл не успел загрузиться.")
        except ConnectionError:
            pass
        except PDFError as error:
            send_error(HTTPStatus.UNPROCESSABLE_ENTITY, str(error))
        except OSError as error:
            if error.errno == errno.ENOSPC:
                send_error(HTTPStatus.INSUFFICIENT_STORAGE, "На диске не хватает места для обработки PDF.")
            else:
                logging.exception("PDF file operation failed")
                send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Не удалось обработать этот PDF.")
        except Exception:
            logging.exception("PDF compression failed")
            send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Не удалось обработать этот PDF.")

    def log_message(self, format, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description="Local PDF compressor")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--open", action="store_true", help="open the application in the browser")
    parser.add_argument("--check-dependencies", action="store_true", help="verify PyMuPDF and exit")
    args = parser.parse_args()
    if args.check_dependencies:
        print(f"PyMuPDF {pymupdf.VersionBind}: {pymupdf.__file__}")
        return
    with TemporaryDirectory(prefix="pdf-compact-") as work_dir:
        serve(args, Path(work_dir), parser)


def serve(args, work_dir, parser):
    try:
        server = ThreadingHTTPServer((HOST, args.port), Handler)
    except OSError as error:
        parser.exit(1, f"Cannot start local server on port {args.port}: {error}\n")

    with server:
        server.work_dir = work_dir
        # Close active requests before removing the temporary directory on Windows.
        server.daemon_threads = False
        url = f"http://{HOST}:{server.server_port}"
        print(f"PDF Compact: {url}", flush=True)
        print("Press Ctrl+C to stop.", flush=True)
        if args.open:
            Thread(target=webbrowser.open, args=(url,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
