#!/usr/bin/env python3
"""Pulls the requests out of Xcode's distribution logs (*.xcdistributionlogs),
to see which App Store Connect call an export or upload was refused on.

Prints, in order: each HTTP request (method, host and path; the query's values
dropped), each response status, and Apple's error codes, titles and details.
Keeps nothing else, so no names, emails or account details come along.

Usage: distribution_log.py <folder of logs> [<team id> <key id> ...]   (values to blank out too)
"""
import os
import re
import sys

URL = re.compile(r"https?://[A-Za-z0-9.-]+(?:/[A-Za-z0-9._~%/-]*)?")
METHOD = re.compile(r"\b(GET|POST|PATCH|PUT|DELETE)\b")
STATUS = re.compile(r"(?:\"status\"\s*:\s*\"?|status(?: code)?[:=]\s*|HTTP/\d(?:\.\d)?\s+)(\d{3})\b", re.I)
FIELDS = re.compile(r"\"(code|title|detail)\"\s*:\s*\"([^\"]{0,300})\"")
CODE = re.compile(r"\b([A-Z_]{3,}(?:\.[A-Z_]{3,})+)\b")  # e.g. FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED


def main() -> int:
    folder, secret = sys.argv[1], [s for s in sys.argv[2:] if s]
    for root, _, files in os.walk(folder):
        for name in sorted(files):
            if not name.endswith(".log"):
                continue
            path = os.path.join(root, name)
            print(f"\n== {name}")
            last = None
            with open(path, encoding="utf-8", errors="replace") as f:
                for number, line in enumerate(f, 1):
                    for value in secret:
                        line = line.replace(value, "…")
                    parts = []
                    urls = [u for u in URL.findall(line) if "apple.com" in u]
                    if urls:
                        method = METHOD.search(line)
                        parts += [(method.group(1) + " " if method else "") + u for u in urls]
                    parts += [f"status {s}" for s in STATUS.findall(line)]
                    parts += [f"{k}: {v}" for k, v in FIELDS.findall(line)]
                    parts += [c for c in CODE.findall(line) if "FORBIDDEN" in c or "ERROR" in c or "CONTRACT" in c or "AGREEMENT" in c]
                    if "agreement" in line.lower() and not any("agreement" in p.lower() for p in parts):
                        parts.append("(mentions an agreement)")
                    if parts:
                        out = f"{number:6d}  " + " | ".join(dict.fromkeys(parts))
                        if out[8:] != last:
                            print(out[:600])
                        last = out[8:]
    return 0


if __name__ == "__main__":
    sys.exit(main())
