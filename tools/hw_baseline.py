#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Replay the frozen protocol baseline against a real board.

Runs every step of fixtures/protocol_baseline.json over the serial port and
checks each reply against the pattern the page relies on: the same
conversation tests/protocol_baseline_test.mjs replays against the page's
serial client. Use it on stock ESP-SDR and on this project's own firmware,
on the same board, to show the two behave the same on the wire.

    python tools/hw_baseline.py COM7 --label "XIAO ESP32-S3, stock ESP-SDR"      (Windows)
    python3 tools/hw_baseline.py /dev/ttyACM0 --label "…"      (Linux; macOS: /dev/cu.usbmodem…)

Prints one line per step and saves the full result as JSON under
hardware-log/ (named from the label and the time; --json PATH to choose).
After the baseline it also records, without judging them: the replies to
three read-only queries (TRANSPORT?, RANGE?, GAIN?) and the timing and CRC
outcome of a run of captures (--captures N, default 20; 0 to skip).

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
        # Open with DTR and RTS released, as upstream's own tools do: on boards
        # with a USB-UART bridge those lines drive the chip's reset and boot
        # pins, and pyserial would otherwise assert both on open.
        self.s = serial.Serial()
        self.s.port, self.s.baudrate, self.s.timeout = port, baud, 0.05
        self.s.dtr = self.s.rts = False
        self.s.open()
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
        raise TimeoutError("the board did not echo SYNC")

    def sync_any(self):
        """sync(), and if the board stays silent with DTR released, once more with DTR asserted
        (what a browser does when it opens the port). Returns the nonce; self.dtr says which worked."""
        self.dtr = False
        try:
            return self.sync()
        except TimeoutError:
            try:
                self.s.dtr = True
            except OSError:              # a port with no control lines to drive
                raise TimeoutError("the board did not echo SYNC") from None
            self.dtr = True
            time.sleep(0.3)
            return self.sync()


def run(link, fx):
    results, caps, default_bw = [], set(), None
    nonce = link.sync_any()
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
                row["capture_us"] = int(reply.split()[3])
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


def extras(link, fx, captures):
    """Recorded, not judged: read-only queries, and how a run of captures goes on this link."""
    out = {"queries": {}, "captures": None}
    for cmd in ("TRANSPORT?", "RANGE?", "GAIN?"):
        try:
            link.send(cmd)
            out["queries"][cmd] = link.line()
            if out["queries"][cmd].startswith("ERR"):
                link.sync()
        except TimeoutError as e:
            out["queries"][cmd] = f"(no reply: {e})"
            link.sync()
    step = next(s for s in fx["steps"] if s["id"] == "capture")
    if captures > 0:
        ok = crc_bad = timeouts = 0
        secs, radio_us = [], []
        for _ in range(captures):
            t0 = time.monotonic()
            try:
                link.send(step["send"])
                head = link.line().split()
                data = link.read_exact(int(head[1]) * 2, timeout=6.0)
                if zlib.crc32(data) & 0xFFFFFFFF == int(head[2], 16):
                    ok += 1
                    secs.append(time.monotonic() - t0)
                    radio_us.append(int(head[3]))
                else:
                    crc_bad += 1
                    link.sync()
            except (TimeoutError, ValueError, IndexError):
                timeouts += 1
                link.sync()
        mean = sum(secs) / len(secs) if secs else None
        out["captures"] = {"command": step["send"], "asked": captures, "ok": ok, "crc_mismatch": crc_bad, "timeout_or_garbled": timeouts,
                           "mean_seconds": round(mean, 4) if mean else None, "captures_per_second": round(1 / mean, 2) if mean else None,
                           "min_seconds": round(min(secs), 4) if secs else None, "max_seconds": round(max(secs), 4) if secs else None,
                           "radio_us_min_max": [min(radio_us), max(radio_us)] if radio_us else None}
    try:
        link.send("RELEASE")
        link.line()
    except TimeoutError:
        pass
    return out


def probe(port, baud):
    """Say what the port does, without assuming anything works: for each control-line state,
    send a blank line, SYNC and INFO, and print whatever comes back in two seconds."""
    import serial
    from serial.tools import list_ports
    for p in list_ports.comports():
        if p.device.upper() == port.upper():
            print(f"{p.device}: {p.description} | {p.hwid}")
    # RTS asserted with DTR released is left out on purpose: that combination resets the chip.
    for dtr, rts in ((False, False), (True, False), (True, True)):
        s = serial.Serial()
        s.port, s.baudrate, s.timeout = port, baud, 0.05
        s.dtr, s.rts = dtr, rts
        try:
            s.open()
        except Exception as e:
            print(f"DTR={int(dtr)} RTS={int(rts)}: could not open: {e}")
            continue
        time.sleep(0.3)
        boot = s.read(4096)
        s.write(b"\nSYNC 4242\nINFO\n")
        end, got = time.monotonic() + 2.0, bytearray()
        while time.monotonic() < end:
            got += s.read(4096)
        s.close()
        verdict = "answers" if b"SYNC 4242" in got else "silent" if not got else "talks, but not ESP-SDR"
        print(f"DTR={int(dtr)} RTS={int(rts)}: {verdict}; before sending {len(boot)} bytes {bytes(boot[:80])!r}; after {len(got)} bytes {bytes(got[:160])!r}")
        time.sleep(0.3)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("port")
    ap.add_argument("--fixture", default=str(FIXTURE))
    ap.add_argument("--baud", type=int, default=None, help="default: the fixture's (2000000)")
    ap.add_argument("--label", default="", help='which board and firmware this is, e.g. "XIAO ESP32-S3, stock ESP-SDR"')
    ap.add_argument("--captures", type=int, default=20, help="captures in the timing run after the baseline (default 20, 0 to skip)")
    ap.add_argument("--json", dest="out", help="where to save the result (default: hardware-log/<label>-<time>.json)")
    ap.add_argument("--probe", action="store_true", help="only report what the port sends back in each control-line state; for a board that will not sync")
    a = ap.parse_args()
    fx = json.loads(pathlib.Path(a.fixture).read_text(encoding="utf-8"))
    if a.probe:
        try:
            probe(a.port, a.baud or fx["serial"]["baud"])
        except ImportError:
            sys.exit("pyserial is not installed:  python -m pip install pyserial")
        return
    try:
        link = Link(a.port, a.baud or fx["serial"]["baud"])
    except ImportError:
        sys.exit("pyserial is not installed:  python3 -m pip install pyserial")
    except Exception as e:  # serial.SerialException: port missing, busy, no permission
        sys.exit(f"could not open {a.port}: {e}")
    try:
        results = run(link, fx)
    except TimeoutError as e:
        sys.exit(f"FAIL  {e}\n"
                 "      The port opened, but nothing on it speaks ESP-SDR. Most often the board is still in its\n"
                 "      download mode after flashing: unplug it, plug it back in without touching BOOT, and try again.\n"
                 f"      To see what the port does say:  python tools/hw_baseline.py {a.port} --probe")
    try:
        extra = extras(link, fx, a.captures)
    except TimeoutError as e:
        extra = {"error": str(e)}
    mark = {True: "ok  ", False: "FAIL", None: "skip"}
    for r in results:
        print(f"{mark[r['ok']]}  {r['send']:<16} {r['reply'][:70]}{'   <- ' + r['why'] if r['why'] else ''}")
    failed = [r for r in results if r["ok"] is False]
    base = fx["baseline"]
    verdict = "matches" if not failed else f"DIFFERS from ({len(failed)} step{'s' if len(failed) != 1 else ''})"
    for cmd, reply in extra.get("queries", {}).items():
        print(f"info  {cmd:<16} {reply[:70]}")
    c = extra.get("captures")
    if c:
        print(f"info  {c['asked']} captures      {c['ok']} ok, {c['crc_mismatch']} CRC mismatch, {c['timeout_or_garbled']} timeout/garbled"
              + (f"; {c['captures_per_second']} per second" if c["captures_per_second"] else ""))
    if link.dtr:
        print("note  the board only answered with DTR asserted; recorded as dtr_asserted in the saved file")
    print(f"\n{a.label or a.port}: {verdict} protocol baseline {base['protocol']} @ {base['commit'][:7]}")
    import platform
    try:
        import serial
        pyserial = serial.__version__
    except Exception:
        pyserial = None
    stamp = time.strftime("%Y%m%d-%H%M%S")
    slug = re.sub(r"[^a-z0-9]+", "-", a.label.lower()).strip("-") or "board"
    out = pathlib.Path(a.out) if a.out else FIXTURE.parent.parent / "hardware-log" / f"{slug}-{stamp}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"label": a.label, "port": a.port, "baud": link.s.baudrate, "dtr_asserted": link.dtr, "when": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                               "host": {"os": platform.platform(), "python": platform.python_version(), "pyserial": pyserial},
                               "baseline": base, "passed": not failed, "steps": results, "extra": extra}, indent=2) + "\n", encoding="utf-8")
    print(f"saved {out}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
