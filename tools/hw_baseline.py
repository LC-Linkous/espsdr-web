#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Replay the frozen protocol baseline against a real board.

Runs every step of fixtures/protocol_baseline.json over the serial port and
checks each reply against the pattern the page relies on: the same
conversation tests/protocol_baseline_test.mjs replays against the page's
serial client. Use it on stock ESP-SDR and on this project's own firmware,
on the same board, to show the two behave the same on the wire.

    python3 tools/hw_baseline.py COM7                 (Windows)
    python3 tools/hw_baseline.py /dev/ttyACM0         (Linux, macOS: /dev/cu.usbmodem…)
    python3 tools/hw_baseline.py COM7 --json out.json (also save the result, e.g. for a hardware log)

Needs pyserial:  python3 -m pip install pyserial
Close the web page (and any serial monitor) first: one program per port.
Tunes to 2442 MHz, selects hardware gain, and sets the analog filter to
20 MHz and back to the board's default; nothing is written to flash.
"""
import argparse, json, pathlib, re, sys, time, zlib

FIXTURE = pathlib.Path(__file__).resolve().parent.parent / "fixtures" / "protocol_baseline.json"


class Link:
    def __init__(self, port, baud, timeout=3.0):
        import serial  # pyserial
        self.s = serial.Serial(port, baud, timeout=0.05)
        self.timeout = timeout

    def send(self, text):
        self.s.write((text + "\n").encode())

    def read_exact(self, n, timeout=None):
        end, out = time.monotonic() + (timeout or self.timeout), bytearray()
        while len(out) < n:
            if time.monotonic() > end:
                raise TimeoutError(f"wanted {n} bytes, got {len(out)}")
            out += self.s.read(n - len(out))
        return bytes(out)

    def line(self, timeout=None):
        end, out = time.monotonic() + (timeout or self.timeout), bytearray()
        while True:
            if time.monotonic() > end:
                raise TimeoutError(f"no complete line (got {bytes(out)[:60]!r})")
            b = self.s.read(1)
            if b == b"\n":
                return out.decode("latin-1").strip()
            out += b

    def sync(self, tries=3):
        """Discard everything up to the echo of a fresh marker (boot text, a half-sent capture)."""
        for _ in range(tries):
            nonce = str(int(time.time() * 1000))
            self.send("\nSYNC " + nonce)
            end, window, want = time.monotonic() + 2.0, b"", ("SYNC " + nonce + "\n").encode()
            while time.monotonic() < end:
                window = (window + self.s.read(256))[-4096:]
                if want in window:
                    return nonce
        raise TimeoutError("the board did not echo SYNC: is ESP-SDR firmware on it, and is the port free?")


def run(link, fx):
    results, caps, default_bw = [], set(), None
    nonce = link.sync()
    results.append({"id": "sync", "send": "SYNC <nonce>", "ok": True, "reply": "SYNC " + nonce, "why": ""})
    for step in fx["steps"]:
        if step["id"] == "sync":
            continue
        row = {"id": step["id"], "send": step["send"], "ok": False, "reply": "", "why": ""}
        results.append(row)
        if step.get("when") and step["when"] not in caps:
            row.update(ok=None, why=f"skipped: CAPS does not list {step['when']}")
            continue
        try:
            link.send(step["send"])
            reply = row["reply"] = link.line()
            if step["id"] == "caps":
                caps = set(reply.split()[1:])
            if not re.search(step["expect"], reply):
                row["why"] = f"reply does not match {step['expect']}"
                if reply.startswith("ERR"):
                    link.sync()
                continue
            if "json_after" in step:
                body = json.loads(reply[len(step["json_after"]):])
                bad = [k for k, kind in step["json_keys"].items()
                       if not isinstance(body.get(k), list if kind == "array" else str)]
                if bad:
                    row["why"] = "missing or wrong type: " + ", ".join(bad)
                    continue
                if step["id"] == "limits" and isinstance(body.get("bandwidth"), list) and len(body["bandwidth"]) >= 4:
                    default_bw = body["bandwidth"][3]
            if "binary" in step:
                n = int(reply.split()[1]) * 2
                data = link.read_exact(n, timeout=6.0)
                want, got = int(reply.split()[2], 16), zlib.crc32(data) & 0xFFFFFFFF
                row["reply"] += f"  + {len(data)} bytes"
                if got != want:
                    row["why"] = f"CRC mismatch: header {want:08x}, payload {got:08x}"
                    link.sync()
                    continue
            row["ok"] = True
            if step["id"] == "bandwidth" and default_bw is not None:
                link.send(f"BANDWIDTH {default_bw}")     # put the analog filter back to the board's default
                link.line()
        except (TimeoutError, ValueError) as e:
            row["why"] = str(e)
            try:
                link.sync()
            except TimeoutError:
                break
    return results


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("port")
    ap.add_argument("--fixture", default=str(FIXTURE))
    ap.add_argument("--baud", type=int, default=None, help="default: the fixture's (2000000)")
    ap.add_argument("--json", dest="out", help="write the result here as JSON")
    a = ap.parse_args()
    fx = json.loads(pathlib.Path(a.fixture).read_text(encoding="utf-8"))
    try:
        link = Link(a.port, a.baud or fx["serial"]["baud"])
    except ImportError:
        sys.exit("pyserial is not installed:  python3 -m pip install pyserial")
    except Exception as e:  # serial.SerialException: port missing, busy, no permission
        sys.exit(f"could not open {a.port}: {e}")
    try:
        results = run(link, fx)
    except TimeoutError as e:
        sys.exit(f"FAIL  {e}")
    mark = {True: "ok  ", False: "FAIL", None: "skip"}
    for r in results:
        print(f"{mark[r['ok']]}  {r['send']:<16} {r['reply'][:70]}{'   <- ' + r['why'] if r['why'] else ''}")
    failed = [r for r in results if r["ok"] is False]
    base = fx["baseline"]
    verdict = "matches" if not failed else f"DIFFERS from ({len(failed)} step{'s' if len(failed) != 1 else ''})"
    print(f"\n{a.port} {verdict} protocol baseline {base['protocol']} @ {base['commit'][:7]}")
    if a.out:
        pathlib.Path(a.out).write_text(json.dumps({"port": a.port, "baseline": base, "when": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                                                    "passed": not failed, "steps": results}, indent=2) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
