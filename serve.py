"""Tiny static server for Chess Screen Coach. Same as `python3 -m http.server`, but tells the
browser never to cache, so edits to app.js show up on a normal reload."""
import http.server, os, sys

class NoCache(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8124
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    http.server.ThreadingHTTPServer(('', port), NoCache).serve_forever()
