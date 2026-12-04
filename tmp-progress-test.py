from contextlib import closing
import http.client
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time

import app


def make_pdf(path, padding=0):
    with app.pymupdf.open() as pdf:
        page = pdf.new_page()
        for i in range(10):
            page.insert_text((42, 48 + i * 18), 'Progress check')
        if padding:
            xref = pdf.get_new_xref()
            pdf.update_object(xref, '<<>>')
            pdf.update_stream(xref, b'\x00' * padding, compress=False)
        pdf.save(path)


def slow_receive(self, path, size):
    with path.open('wb') as file:
        while size:
            block = self.rfile.read(min(size, 256 * 1024))
            if not block:
                raise EOFError
            file.write(block)
            size -= len(block)
            time.sleep(0.13)


compact = app.compact


def delayed_compact(document, destination):
    time.sleep(4 if destination.name == 'lossless.pdf' else 3)
    return compact(document, destination)


if '--browser' in sys.argv:
    make_pdf(app.ROOT / 'tmp-progress.pdf', 24 * 1024 * 1024)
    app.Handler.receive_pdf = slow_receive
    app.compact = delayed_compact
    with TemporaryDirectory(prefix='pdf-progress-qa-', dir=app.ROOT) as folder:
        with app.ThreadingHTTPServer((app.HOST, 8766), app.Handler) as server:
            server.work_dir = Path(folder)
            print('QA preview at http://127.0.0.1:8766/', flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
    sys.exit(0)


release = Event()


def gated_compact(document, destination):
    if not release.wait(5):
        raise AssertionError('The progress phase should be received before compression finishes')
    return compact(document, destination)


def send(client, data, profile='balanced', headers=None):
    client.request('POST', '/api/compress/' + profile, data, headers or {})
    return client.getresponse()


stream_headers = {'Content-Type': 'application/pdf', 'Accept': 'application/json', 'X-PDF-Progress': '1'}
with TemporaryDirectory(dir=app.ROOT) as folder, app.ThreadingHTTPServer((app.HOST, 0), app.Handler) as server:
    server.work_dir = Path(folder)
    sample = server.work_dir / 'sample.pdf'
    make_pdf(sample, 1024)
    source = sample.read_bytes()
    app.compact = gated_compact
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        with closing(http.client.HTTPConnection(app.HOST, server.server_port, timeout=7)) as client:
            with send(client, source, headers=stream_headers) as response:
                assert response.status == 200 and 'ndjson' in response.headers['Content-Type']
                for phase in ('queued', 'checking', 'lossless'):
                    assert json.loads(response.readline()) == {'stage': phase}
                release.set()
                rest = [json.loads(line) for line in response]
                assert rest[:3] == [{'stage': s} for s in ('images', 'saving', 'finishing')], rest
                assert rest[-1]['result']['bytes'] < len(source)
                url = rest[-1]['result']['url']
            client.request('GET', url)
            with client.getresponse() as response:
                assert response.status == 200
                with app.pymupdf.open(stream=response.read()) as doc:
                    assert doc[0].get_text().count('Progress check') == 10
            with send(client, b'garbage', headers=stream_headers) as response:
                events = [json.loads(line) for line in response]
                assert events[-1] == {'error': 'Файл не распознан как PDF.'}
            with send(client, b'', headers=stream_headers) as response:
                assert response.status == 400 and json.load(response)['error']
            with send(client, source, headers={'Content-Type': 'application/pdf', 'Accept': 'application/json'}) as response:
                assert response.status == 200 and json.load(response)['url']
            with send(client, source, headers={'Content-Type': 'application/pdf'}) as response:
                assert response.status == 200 and response.read().startswith(b'%PDF-')
        print('Live phase gating, result, streamed failure, HTTP error and previous response formats all verified')
    finally:
        release.set()
        server.shutdown()
        thread.join()
