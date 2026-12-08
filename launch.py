"""JudoVisionSuite launcher.

Usage:
    python3 launch.py                 # start and open Chrome
    python3 launch.py --no-browser    # start only (open the printed URL yourself)
    python3 launch.py --port 9000     # use another port

Starts the local-only server (127.0.0.1) that connects the web GUI to the
Python backend, then opens the GUI in Google Chrome. Press Ctrl+C to stop.
"""

import argparse
import os
import socket
import subprocess
import sys
import threading
import webbrowser

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from backend.config import CONFIG  # noqa: E402


def find_free_port(host, start):
    """
    Find the first free TCP port at or after ``start``.

    Args:
        host (str): Interface to test (127.0.0.1).
        start (int): First port to try.

    Returns:
        int: A free port.
    """
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex((host, port)) != 0:
                return port
    raise RuntimeError("No free port found")


def open_chrome(url):
    """
    Open the URL in Google Chrome, falling back to the default browser.

    Args:
        url (str): Address of the GUI.
    """
    if sys.platform == "darwin":
        if subprocess.call(["open", "-a", "Google Chrome", url],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0:
            return
    try:
        webbrowser.get("chrome").open(url)
    except webbrowser.Error:
        webbrowser.open(url)


def main():
    """Parse arguments, start the server and open the browser."""
    parser = argparse.ArgumentParser(description="Start the JudoVisionSuite web GUI.")
    parser.add_argument("--port", type=int, default=CONFIG["port"], help="Preferred port")
    parser.add_argument("--no-browser", action="store_true", help="Do not open Chrome")
    args = parser.parse_args()

    host = "127.0.0.1"   # never expose the suite beyond this machine
    port = find_free_port(host, args.port)

    from backend.server import create_app
    app = create_app(port)
    url = f"http://{host}:{port}/"
    print("=" * 60)
    print(" JudoVisionSuite running at", url)
    print(" Models folder:", CONFIG["models_dir"])
    print(" Data folder:  ", CONFIG["data_dir"])
    print(" Press Ctrl+C to stop.")
    print("=" * 60, flush=True)
    if CONFIG.get("open_browser", True) and not args.no_browser:
        threading.Timer(1.0, open_chrome, args=(url,)).start()
    app.run(host=host, port=port, threaded=True, debug=False, use_reloader=False)


if __name__ == "__main__":
    main()
