#!/bin/sh
# Optional: serve the site on http://localhost:8080 (enables the CARTO tile layer).
# Opening index.html directly also works.
cd "$(dirname "$0")" && python3 sync.py && echo ">> http://localhost:8080" && python3 -m http.server 8080
