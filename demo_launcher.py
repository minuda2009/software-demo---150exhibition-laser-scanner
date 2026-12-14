"""
demo_launcher.py

Starts the TriScan FastAPI + WebSocket backend in Demo Mode on 127.0.0.1:8080
without modifying any files from the original project.
"""

from __future__ import annotations

import argparse
import copy
import os
import uvicorn

from backend.server import create_app
from scanner.common import load_config


def main() -> None:
    parser = argparse.ArgumentParser(description="Run TriScan backend in Demo Mode.")
    parser.add_argument("--host", default=None, help="Bind host (default: TRISCAN_BACKEND_HOST or 127.0.0.1)")
    parser.add_argument("--port", type=int, default=None, help="Bind port (default: TRISCAN_BACKEND_PORT or 8100)")
    args = parser.parse_args()

    cfg = copy.deepcopy(load_config())
    cfg.setdefault("kiosk", {})["demo_mode_default"] = True

    raw_host = args.host or os.environ.get("TRISCAN_BACKEND_HOST", "127.0.0.1")
    host = raw_host if raw_host in ("127.0.0.1", "0.0.0.0", "localhost") else "127.0.0.1"

    port = args.port
    if port is None:
        try:
            port = int(os.environ.get("TRISCAN_BACKEND_PORT", "8100"))
        except (TypeError, ValueError):
            port = 8100
    if not (1 <= port <= 65535):
        port = 8100

    app = create_app(cfg)
    uvicorn.run(app, host=host, port=port, log_level="info", proxy_headers=False)


if __name__ == "__main__":
    main()
