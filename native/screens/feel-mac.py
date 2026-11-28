#!/usr/bin/env python3
"""Mac feel audit driver (native/mac-feel-audit only, never merged).

Launches the app over and over and reads what it reports (feel.rs and
feel_probe.js), with real input from feelhid. Writes results-<mode>.json,
screenshots, short screen recordings and each launch's log under <out>.

Usage: feel-mac.py <app> <out> live <event code>
       feel-mac.py <app> <out> local <small code> <big code>
"""

import json
import os
import plistlib
import re
import shutil
import socket
import statistics
import subprocess
import sys
import time
import traceback
from pathlib import Path

APP = Path(sys.argv[1]).resolve()
OUT = Path(sys.argv[2])
MODE = sys.argv[3]
CODES = sys.argv[4:]
HID = os.environ["FEELHID"]
BUNDLE = "com.ciphermaniac.events"
SITE = "https://events.ciphermaniac.com"
HOME = Path.home()
LIB = HOME / "Library"
DATA = LIB / "Application Support" / BUNDLE
STORES = [
    DATA,
    LIB / "WebKit" / BUNDLE,
    LIB / "Caches" / BUNDLE,
    LIB / "HTTPStorages" / BUNDLE,
    LIB / "HTTPStorages" / f"{BUNDLE}.binarycookies",
    LIB / "Saved Application State" / f"{BUNDLE}.savedState",
]
EXE = plistlib.loads((APP / "Contents" / "Info.plist").read_bytes())["CFBundleExecutable"]
BIN = APP / "Contents" / "MacOS" / EXE
CMD = OUT / "cmd.js"
KEYS = {"r": 15, "w": 13, "f": 3, "comma": 43, "lbracket": 33, "rbracket": 30, "equal": 24, "minus": 27, "zero": 29, "h": 4, "esc": 53, "tab": 48, "t": 17, "e": 14, "space": 49, "m": 46}

OUT.mkdir(parents=True, exist_ok=True)
(OUT / "logs").mkdir(exist_ok=True)
(OUT / "shots").mkdir(exist_ok=True)
(OUT / "video").mkdir(exist_ok=True)
RESULTS = {}
RESULT_FILE = OUT / f"results-{MODE}.json"


def now():
    return time.time() * 1000


def save():
    RESULT_FILE.write_text(json.dumps(RESULTS, indent=1))


def say(*parts):
    print(f"[{time.strftime('%H:%M:%S')}]", *parts, flush=True)


def sh(*args, timeout=30, check=False):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=check).stdout.strip()
    except subprocess.TimeoutExpired:
        return ""


def hid(*args, timeout=30):
    return sh(HID, *map(str, args), timeout=timeout)


def osa(*lines, timeout=15):
    args = ["osascript"]
    for line in lines:
        args += ["-e", line]
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout)


def wipe():
    for path in STORES:
        if path.is_dir():
            shutil.rmtree(path, ignore_errors=True)
        elif path.exists():
            path.unlink()


def store_sizes():
    out = {}
    for path in STORES:
        if path.exists():
            out[path.name] = int(sh("du", "-sk", str(path)).split()[0] or 0)
    return out


def settle(limit=4.0, longest=30):
    """Waits for the machine to quieten (1-minute load under `limit`)."""
    end = time.time() + longest
    load = sh("sysctl", "-n", "vm.loadavg")
    while time.time() < end and float(load.strip("{} ").split()[0]) >= limit:
        time.sleep(1)
        load = sh("sysctl", "-n", "vm.loadavg")
    return load


def set_last_page(path):
    DATA.mkdir(parents=True, exist_ok=True)
    (DATA / "last-page").write_text(SITE + path)


class App:
    """One launch of the app and its log."""

    count = 0

    def __init__(self, label, path=None, env=None, video=0, film=True):
        App.count += 1
        self.label = label
        if path is not None:
            set_last_page(path)
        self.log = OUT / "logs" / f"{App.count:02d}-{label}.log"
        CMD.write_text("")
        self.rec = None
        if video:
            self.mov = OUT / "video" / f"{label}.mov"
            self.rec = subprocess.Popen(["screencapture", "-v", "-V", str(video), "-x", str(self.mov)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.rec_at = now()
            time.sleep(1.0)
        full_env = dict(os.environ, FEEL_CMD=str(CMD), **(env or {}))
        self.load = settle()
        self.top = sh("ps", "-A", "-r", "-o", "%cpu=,comm=")[:400]
        self.t0 = now()
        self.proc = subprocess.Popen([str(BIN)], stdout=open(self.log, "w"), stderr=subprocess.STDOUT, env=full_env)
        self.pid = self.proc.pid
        self.watch = subprocess.Popen([HID, "waitwin", str(self.pid), "25000"], stdout=subprocess.PIPE, text=True)
        self.pix = subprocess.Popen([HID, "pixwatch", str(self.pid), "9000"], stdout=subprocess.PIPE, text=True) if film else None
        self.tag = 0

    def lines(self):
        out = []
        for line in self.log.read_text(errors="replace").splitlines():
            m = re.match(r"FEEL (\d+\.\d) (\w+) (\S+) ?(.*)", line)
            if m:
                out.append((float(m[1]), m[2], m[3], m[4]))
        return out

    def page(self, tag, after=0.0):
        for at, source, name, detail in self.lines():
            if source == "page" and name == tag and at >= after:
                try:
                    return at, json.loads(detail)
                except json.JSONDecodeError:
                    return at, {"raw": detail[:300]}
        return None

    def wait_page(self, tag, timeout=20, after=0.0):
        end = time.time() + timeout
        while time.time() < end:
            found = self.page(tag, after)
            if found:
                return found
            if self.proc.poll() is not None:
                return None
            time.sleep(0.05)
        return None

    def native(self, name, nth=0):
        hits = [at for at, source, n, _ in self.lines() if source == "native" and n == name]
        return hits[nth] if len(hits) > nth else None

    def js(self, code, timeout=15):
        """Runs `code` (a function body) in the page; returns what it returns."""
        self.tag += 1
        tag = f"js{self.tag}"
        sent = now()
        CMD.write_text(f"window.__feel && window.__feel.run({json.dumps(tag)}, async () => {{ {code} }});")
        found = self.wait_page(tag, timeout, after=sent - 5)
        return found[1] if found else None

    def window(self):
        parts = hid("win", self.pid).split()
        if len(parts) != 5:
            return None
        return dict(zip(["id", "x", "y", "w", "h"], map(int, parts)))

    def film(self):
        """The window's look over the launch: (ms from launch, brightness, spread)."""
        if not self.pix:
            return None
        try:
            out, _ = self.pix.communicate(timeout=12)
        except subprocess.TimeoutExpired:
            self.pix.kill()
            out, _ = self.pix.communicate()
        rows = []
        for line in out.splitlines():
            parts = line.split()
            if len(parts) == 3:
                rows.append((round(float(parts[0]) - self.t0), int(parts[1]), int(parts[2])))
            elif parts[:1] == ["window"] and len(parts) == 2:
                rows.append((round(float(parts[1]) - self.t0), "window", 0))
        return rows

    def shown_at(self, timeout=25):
        try:
            out, _ = self.watch.communicate(timeout=timeout)
            return float(out.split()[0]) if out.strip() else None
        except subprocess.TimeoutExpired:
            return None

    def shot(self, name, whole=False):
        path = OUT / "shots" / f"{MODE}-{name}.png"
        win = self.window()
        if win and not whole:
            sh("screencapture", "-x", "-o", "-l", str(win["id"]), str(path))
        else:
            sh("screencapture", "-x", str(path))
        return path.name

    def point(self, rect):
        win = self.window()
        return win["x"] + rect["x"] + rect["w"] / 2, win["y"] + rect["y"] + rect["h"] / 2

    def rect(self, selector, index=0):
        return self.js(f"return window.__feel.rect({json.dumps(selector)}, {index});")

    def click(self, selector, index=0, how="click"):
        rect = self.rect(selector, index)
        if not rect:
            return None, None
        x, y = self.point(rect)
        time.sleep(0.15)
        out = hid(how, round(x), round(y))
        return (float(out.split()[0]) if out else None), rect

    def key(self, name, *mods):
        out = hid("key", KEYS[name], *mods)
        return float(out.split()[0]) if out else None

    def memory(self):
        pids = [str(self.pid)] + sh("pgrep", "-f", "com.apple.WebKit").split()
        rows = sh("ps", "-o", "pid=,rss=,comm=", "-p", ",".join(pids))
        procs = []
        for row in rows.splitlines():
            pid, rss, comm = row.split(None, 2)
            foot = sh("footprint", "-p", pid, timeout=20)
            m = re.search(r"Footprint:\s*([\d.]+)\s*(KB|MB|GB)", foot)
            mb = None
            if m:
                mb = float(m[1]) * {"KB": 1 / 1024, "MB": 1, "GB": 1024}[m[2]]
            procs.append({"pid": int(pid), "rss_mb": round(int(rss) / 1024, 1), "footprint_mb": mb and round(mb, 1), "name": comm.split("/")[-1]})
        return {"procs": procs, "rss_total_mb": round(sum(p["rss_mb"] for p in procs), 1), "footprint_total_mb": round(sum(p["footprint_mb"] or 0 for p in procs), 1)}

    def quit(self, graceful=True):
        how = "kill"
        if graceful and self.proc.poll() is None:
            osa(f'tell application id "{BUNDLE}" to quit', timeout=8)
            try:
                self.proc.wait(8)
                how = "quit"
            except subprocess.TimeoutExpired:
                pass
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(5)
        if self.rec:
            try:
                self.rec.wait(15)
            except subprocess.TimeoutExpired:
                self.rec.kill()
        self.watch.kill()
        self.film_rows = self.film()
        time.sleep(3.0)
        return how


def rel(value, t0):
    return round(value - t0) if value else None


def launch_summary(app, load):
    t0 = app.t0
    shown = app.shown_at()
    marks = (load or {}).get("marks", {})
    nav = (load or {}).get("nav") or {}
    res = (load or {}).get("resources", [])
    usable = marks.get("usable")
    return {
        "label": app.label,
        "run": rel(app.native("run"), t0),
        "window_built": rel(app.native("window-built"), t0),
        "page_started": rel(app.native("page-started"), t0),
        "html_first_byte": rel(nav.get("responseStart"), t0),
        "html_end": rel(nav.get("responseEnd"), t0),
        "dcl": rel(nav.get("domContentLoadedEventEnd"), t0),
        "page_finished": rel(app.native("page-finished"), t0),
        "show_called": rel(app.native("show"), t0),
        "on_screen": rel(shown, t0),
        "fcp": rel(marks.get("fcp"), t0),
        "first_text": rel(marks.get("mainText"), t0),
        "skeleton": rel(marks.get("skeleton"), t0),
        "usable": rel(usable, t0),
        "usable_seen": rel(max(usable, shown), t0) if usable and shown else None,
        "html_protocol": nav.get("protocol"),
        "html_transfer": nav.get("transfer"),
        "requests": len(res),
        "transfer": sum(r.get("transfer") or 0 for r in res) + (nav.get("transfer") or 0),
        "from_cache": sum(1 for r in res if not r.get("transfer") and r.get("body")),
        "api": [{"name": r["name"], "start": rel(r["start"], t0), "end": rel(r["end"], t0)} for r in res if "/api/" in r["name"]][:8],
        "loadavg": app.load,
        "top": app.top.splitlines()[:4],
        "url": (load or {}).get("url"),
        "mode": (load or {}).get("mode"),
        "loaded": bool(load),
    }


def medians(rows):
    keys = ["run", "window_built", "page_started", "html_first_byte", "html_end", "page_finished", "on_screen", "fcp", "skeleton", "usable", "usable_seen"]
    out = {}
    for key in keys:
        vals = [r[key] for r in rows if isinstance(r.get(key), (int, float))]
        if vals:
            out[key] = {"median": round(statistics.median(vals)), "min": min(vals), "max": max(vals), "n": len(vals)}
    return out


def launch_once(label, path, video=0, env=None, wait=20, keep=False, film=None):
    app = App(label, path, env=env, video=video, film=(not video and not keep) if film is None else film)
    found = app.wait_page("load", wait)
    summary = launch_summary(app, found[1] if found else None)
    say(label, {k: summary[k] for k in ("on_screen", "html_end", "page_finished", "fcp", "usable", "usable_seen")})
    if keep:
        return app, summary
    summary["quit"] = app.quit()
    summary["film"] = app.film_rows
    return None, summary


def launches(label, path, n, video_first=False, env=None, wait=20):
    rows = []
    for i in range(n):
        _, row = launch_once(f"{label}-{i}", path, video=10 if video_first and i == 0 else 0, env=env, wait=wait)
        if not (video_first and i == 0):
            rows.append(row)
        else:
            RESULTS.setdefault("videos", {})[label] = row
    RESULTS[label] = {"runs": rows, "summary": medians(rows)}
    save()


def alternate(label_a, label_b, path, n, env_b, env_a=None):
    """Launches A and B in turn, n each, so both see the same machine."""
    rows = {label_a: [], label_b: []}
    for i in range(n):
        for label, env in ((label_a, env_a), (label_b, env_b)):
            rows[label].append(launch_once(f"{label}-{i}", path, env=env)[1])
    for label, block in rows.items():
        RESULTS[label] = {"runs": block, "summary": medians(block)}
    save()


def activate():
    osa(f'tell application id "{BUNDLE}" to activate')
    time.sleep(0.6)


def step(name, fn, *args):
    say("step", name)
    try:
        RESULTS[name] = fn(*args)
    except Exception as err:  # keep going: one broken step shouldn't lose the rest
        RESULTS[name] = {"error": repr(err), "trace": traceback.format_exc()[-1500:]}
        say("step failed", name, repr(err))
    save()


def taps(app, targets, settle=1.4):
    """Real clicks on each (selector, index); what the page did after each."""
    activate()
    out = []
    for selector, index in targets:
        down, rect = app.click(selector, index)
        if not down:
            out.append({"target": selector, "missing": True})
            continue
        time.sleep(settle)
        if selector == ".tm-seat-link":
            app.key("esc")
        out.append({"target": rect.get("text"), "selector": selector, "click": down})
    time.sleep(0.6)
    record = app.js("return { taps: window.__feel.taps, routes: window.__feel.routes };") or {}
    for row in out:
        down = row.get("click")
        if not down:
            continue
        tap = next((t for t in record.get("taps", []) if t["kind"] in ("pointerdown", "mousedown") and t["at"] >= down - 5), None)
        route = next((r for r in record.get("routes", []) if r["at"] >= down - 5), None)
        if tap:
            row["input_ms"] = round(tap["at"] - down, 1)
            row["handled_ms"] = round(tap["handled"] - down, 1)
            row["next_frame_ms"] = round(tap.get("nextFrame", 0) - down, 1) if tap.get("nextFrame") else None
            row["changed_ms"] = round(tap["firstFrame"] - down, 1) if tap.get("firstFrame") else None
            row["settled_ms"] = round(tap["lastFrame"] - down, 1) if tap.get("lastFrame") else None
            row["usable_ms"] = round(tap["usable"] - down, 1) if tap.get("usable") else None
            row["skeleton"] = tap.get("skeleton", False)
        if route:
            row["route"] = route.get("path")
    return out


def frames_during(app, ms, action):
    app.tag += 1
    tag = f"frames{app.tag}"
    sent = now()
    CMD.write_text(f"window.__feel.run({json.dumps(tag)}, () => window.__feel.frames({ms}));")
    time.sleep(0.15)
    detail = action()
    found = app.wait_page(tag, ms / 1000 + 8, after=sent - 5)
    return {"frames": found[1] if found else None, "action": detail}


def scroll_test(app, label):
    win = app.window()
    x, y = win["x"] + win["w"] / 2, win["y"] + win["h"] / 2
    app.js("document.scrollingElement.scrollTop = 0; return true;")
    time.sleep(0.5)
    down = frames_during(app, 1600, lambda: hid("scroll", round(x), round(y), -3, 30, 16, "line"))
    time.sleep(0.4)
    up = frames_during(app, 1000, lambda: hid("scroll", round(x), round(y), 30, 10, 16, "line"))
    app.shot(f"{label}-after-scroll")
    return {"down": down, "up": up}


def resize_test(app, label, video=False):
    win = app.window()
    corner = (win["x"] + win["w"] - 4, win["y"] + win["h"] - 4)
    app.js("window.__feel.resizes.length = 0; return true;")
    rec = None
    if video:
        rec = subprocess.Popen(["screencapture", "-v", "-V", "6", "-x", str(OUT / "video" / f"{label}-resize.mov")], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(1.0)
    shrink = frames_during(app, 1600, lambda: hid("drag", corner[0], corner[1], corner[0] - 320, corner[1] - 180, 60, 16))
    after = app.window()
    grow = frames_during(app, 1600, lambda: hid("drag", corner[0] - 320, corner[1] - 180, corner[0], corner[1], 60, 16))
    resizes = app.js("return window.__feel.resizes;") or []
    if rec:
        rec.wait(20)
    lags = [r["frame"] - r["at"] for r in resizes]
    return {
        "before": win,
        "shrunk": after,
        "end": app.window(),
        "shrink": shrink,
        "grow": grow,
        "resize_events": len(resizes),
        "resize_to_frame_p50": statistics.median(lags) if lags else None,
        "resize_to_frame_max": max(lags) if lags else None,
    }


def theme_test(app, label):
    app.js("window.__feel.theme.length = 0; return true;")
    rec = subprocess.Popen(["screencapture", "-v", "-V", "7", "-x", str(OUT / "video" / f"{label}-theme.mov")], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.0)
    results = []
    for dark in ("true", "false"):
        before = now()
        osa(f'tell application "System Events" to tell appearance preferences to set dark mode to {dark}')
        after = now()
        time.sleep(1.8)
        app.shot(f"{label}-theme-{'dark' if dark == 'true' else 'light'}")
        results.append({"dark": dark, "osa_start": before, "osa_end": after})
    rec.wait(20)
    seen = app.js("return window.__feel.theme;") or []
    for row, change in zip(results, seen):
        row["media_ms"] = round(change["at"] - row["osa_start"])
        row["frame_ms"] = round(change["frame"] - row["osa_start"])
        row["mode"] = change.get("mode")
    return results


def tells(app, label):
    """The web's tells, read from the page: cursors, selection, overscroll."""
    styles = app.js(
        """
        const pick = s => document.querySelector(s);
        const css = (s, p) => { const el = pick(s); return el ? getComputedStyle(el).getPropertyValue(p) : null; };
        const targets = { link: 'main a', heading: 'main h1', tab: '[role="tab"]', button: 'main button', cell: 'main td', seat: '.tm-seat-link', meta: '.hero-meta', paragraph: 'main p' };
        const out = {};
        for (const [k, s] of Object.entries(targets)) {
          out[k] = { cursor: css(s, 'cursor'), select: css(s, '-webkit-user-select'), font: css(s, 'font-family')?.slice(0, 50) };
        }
        out.root = { overscroll: css('html', 'overscroll-behavior-y'), bodyOverscroll: css('body', 'overscroll-behavior-y'), smoothing: css('body', '-webkit-font-smoothing'), scheme: css('html', 'color-scheme') };
        out.ua = navigator.userAgent;
        out.sw = 'serviceWorker' in navigator;
        out.dpr = devicePixelRatio;
        out.vw = innerWidth; out.vh = innerHeight;
        out.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
        out.accent = getComputedStyle(document.body).getPropertyValue('accent-color');
        return out;
        """
    )
    found = {"styles": styles}
    # Double-click a heading and a tab: what a Mac app would or wouldn't select.
    for name, selector in (("heading", "main h1"), ("tab", '[role="tab"]'), ("cell", "main td")):
        down, rect = app.click(selector, 0, "dblclick")
        time.sleep(0.4)
        found[f"select_{name}"] = app.js("return getSelection().toString().slice(0, 60);")
        if name == "heading":
            app.shot(f"{label}-select-heading")
        app.js("getSelection().removeAllRanges(); return true;")
    # Focus after a click, then after Tab.
    app.click('[role="tab"]', 1)
    time.sleep(0.5)
    focus_js = "const el = document.activeElement; return { tag: el?.tagName, text: el?.textContent?.trim().slice(0, 30), visible: el?.matches(':focus-visible'), outline: el ? getComputedStyle(el).outlineStyle + ' ' + getComputedStyle(el).outlineWidth : null };"
    found["focus_after_click"] = app.js(focus_js)
    app.key("tab")
    time.sleep(0.4)
    found["focus_after_tab"] = app.js(focus_js)
    app.shot(f"{label}-focus-after-tab")
    # Context menus.
    for name, selector in (("text", "main h1"), ("link", "main a")):
        rect = app.rect(selector)
        if rect:
            x, y = app.point(rect)
            hid("click", round(x), round(y), "right")
            time.sleep(0.9)
            found[f"context_{name}"] = app.shot(f"{label}-context-{name}", whole=True)
            app.key("esc")
            time.sleep(0.4)
    return found


def keys_test(app, label):
    activate()
    out = {}
    # Cmd-F: is there a find bar?
    out["cmd_f_key"] = app.key("f", "cmd")
    time.sleep(0.9)
    out["cmd_f_shot"] = app.shot(f"{label}-cmd-f", whole=True)
    app.key("esc")
    time.sleep(0.4)
    # Cmd-comma: Settings.
    before = now()
    app.key("comma", "cmd")
    time.sleep(1.5)
    out["cmd_comma"] = app.js("return { path: location.pathname, routes: window.__feel.routes.slice(-2) };")
    out["cmd_comma_shot"] = app.shot(f"{label}-settings")
    # Cmd-[ back.
    app.key("lbracket", "cmd")
    time.sleep(1.2)
    out["cmd_back"] = app.js("return location.pathname + location.search;")
    # Zoom.
    out["zoom_before"] = app.js("return innerWidth;")
    app.key("equal", "cmd")
    time.sleep(0.6)
    out["zoom_in"] = app.js("return innerWidth;")
    app.key("zero", "cmd")
    time.sleep(0.6)
    # Cmd-R: a full reload.
    rec = subprocess.Popen(["screencapture", "-v", "-V", "6", "-x", str(OUT / "video" / f"{label}-reload.mov")], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.0)
    pressed = app.key("r", "cmd")
    found = app.wait_page("load", 20, after=pressed)
    if found:
        load = found[1]
        marks = load.get("marks", {})
        nav = load.get("nav") or {}
        out["reload"] = {
            "origin_ms": rel(load.get("origin"), pressed),
            "html_end_ms": rel(nav.get("responseEnd"), pressed),
            "fcp_ms": rel(marks.get("fcp"), pressed),
            "skeleton_ms": rel(marks.get("skeleton"), pressed),
            "usable_ms": rel(marks.get("usable"), pressed),
        }
    rec.wait(20)
    return out


def hot_reopen(app, n=5):
    activate()
    rows = []
    for _ in range(n):
        app.key("w", "cmd")
        time.sleep(1.2)
        hidden = app.window() is None
        start = now()
        subprocess.run(["open", str(APP)], timeout=20)
        seen = None
        while now() - start < 8000:
            if app.window():
                seen = now()
                break
            time.sleep(0.01)
        rows.append({"hidden_after_cmd_w": hidden, "reopen_ms": rel(seen, start)})
        time.sleep(1.0)
    return rows


def full_screen(app, label):
    app.key("f", "cmd", "ctrl")
    time.sleep(2.5)
    out = {"window": app.window(), "page": app.js("return { vw: innerWidth, vh: innerHeight, head: document.querySelector('.site-head')?.getBoundingClientRect().height, padLeft: getComputedStyle(document.querySelector('.site-head-row') || document.body).paddingLeft };")}
    out["shot"] = app.shot(f"{label}-fullscreen", whole=True)
    app.key("f", "cmd", "ctrl")
    time.sleep(2.5)
    return out


def restore_test(label, path):
    app = App(f"{label}-restore-a", path)
    app.wait_page("load", 20)
    app.shown_at()
    osa(
        f"tell application \"System Events\" to tell (first process whose unix id is {app.pid})",
        "set position of window 1 to {70, 60}",
        "set size of window 1 to {860, 620}",
        "end tell",
    )
    time.sleep(1.0)
    moved = app.window()
    how = app.quit()
    app = App(f"{label}-restore-b", path)
    app.wait_page("load", 20)
    app.shown_at()
    time.sleep(0.5)
    back = app.window()
    app.quit()
    return {"moved_to": moved, "quit": how, "relaunched_at": back}


def pf(rules):
    path = OUT / "pf.rules"
    path.write_text(rules)
    sh("sudo", "pfctl", "-f", "/etc/pf.conf", timeout=10)
    sh("sudo", "pfctl", "-E", timeout=10)
    return sh("sudo", "pfctl", "-a", "com.apple/feel", "-f", str(path), timeout=10)


def pf_clear():
    sh("sudo", "pfctl", "-a", "com.apple/feel", "-F", "all", timeout=10)
    sh("sudo", "dnctl", "-q", "flush", timeout=10)


def offline_test(label, path, env=None):
    # Refused, as with the Wi-Fi off: the load fails at once rather than hang.
    pf("block return out quick proto tcp to events.ciphermaniac.com\n")
    app = App(f"{label}-offline", path, video=14, env=env)
    shots = {}
    for at in (1.5, 3.5, 6.0, 10.0):
        while now() - app.t0 < at * 1000:
            time.sleep(0.02)
        shots[str(at)] = app.shot(f"{label}-offline-{at}s", whole=True)
    shown = app.shown_at(2)
    events = [(rel(at, app.t0), n, d[:120]) for at, s, n, d in app.lines() if s == "native"]
    pf_clear()
    back = now()
    found = app.wait_page("load", 25, after=back)
    recovered = app.shot(f"{label}-offline-after-25s", whole=True)
    app.quit()
    return {"on_screen": rel(shown, app.t0), "native": events, "shots": shots, "recovered_load": bool(found), "recovered_ms": rel(found[0], back) if found else None, "recovered_shot": recovered}


def slow_test(label, path, n=3):
    sh("sudo", "dnctl", "pipe", "1", "config", "delay", "150", "bw", "1600Kbit/s", timeout=10)
    sh("sudo", "dnctl", "pipe", "2", "config", "delay", "150", "bw", "1600Kbit/s", timeout=10)
    pf(
        "dummynet out quick proto { tcp udp } to events.ciphermaniac.com pipe 1\n"
        "dummynet in quick proto { tcp udp } from events.ciphermaniac.com pipe 2\n"
    )
    ping = sh("curl", "-s", "-o", "/dev/null", "-w", "%{time_connect} %{time_starttransfer} %{time_total}", SITE + "/", timeout=30)
    rows = []
    for i in range(n):
        rows.append(launch_once(f"{label}-slow-{i}", path, video=12 if i == 0 else 0, wait=40)[1])
    wipe()
    rows.append(launch_once(f"{label}-slow-first", path, wait=60)[1])
    simulated = [launch_once(f"{label}-slow-simulated-{i}", path, env=fetch_shell_env(), wait=40, video=12 if i == 0 else 0)[1] for i in range(3)]
    pf_clear()
    return {"curl": ping, "runs": rows, "summary": medians(rows[:-1]), "simulated": simulated, "simulated_summary": medians(simulated)}


def fetch_shell_env():
    return {"FEEL_SIMULATE": str(OUT / "shell.html")}


def fetch_shell():
    """Keeps a copy of the site's page and its policy, for the simulated launch."""
    shell = OUT / "shell.html"
    headers = OUT / "shell.headers"
    args = ["curl", "-s", "-D", str(headers), "-o", str(shell), SITE + "/"]
    if MODE == "local":
        args[1:1] = ["--cacert", os.path.join(os.environ["FEEL_STATE"], "ca.crt")]
    subprocess.run(args, timeout=30, check=False)
    csp = next((line.split(":", 1)[1].strip() for line in headers.read_text().splitlines() if line.lower().startswith("content-security-policy:")), "")
    Path(f"{shell}.csp").write_text(csp)
    return {"FEEL_SIMULATE": str(shell)}


def env_info():
    info = {
        "sw_vers": sh("sw_vers"),
        "safari": sh("defaults", "read", "/Applications/Safari.app/Contents/Info", "CFBundleShortVersionString"),
        "webkit": sh("defaults", "read", "/System/Library/Frameworks/WebKit.framework/Resources/Info", "CFBundleVersion"),
        "model": sh("sysctl", "-n", "hw.model"),
        "cpus": sh("sysctl", "-n", "hw.ncpu"),
        "mem_gb": round(int(sh("sysctl", "-n", "hw.memsize") or 0) / 2**30, 1),
        "display": sh("system_profiler", "SPDisplaysDataType", timeout=60)[-600:],
        "trust": hid("trust"),
        "exe": EXE,
    }
    return info


def live():
    code = CODES[0]
    event = f"/t/{code}"
    step("env", env_info)
    wipe()
    _, first = launch_once("first-launch", None)
    first["stores_kb"] = store_sizes()
    RESULTS["first_launch"] = first
    save()
    launches("relaunch-home", "/", 6)
    simulate = fetch_shell()
    alternate("relaunch-event", "simulated-relaunch-event", event, 6, simulate)
    launches("simulated-relaunch-home", "/", 4, env=simulate)
    app, _ = launch_once("simulated-check", event, env=simulate, keep=True)
    step("simulated_check", app.js, "return { origin: location.origin, ipc: Boolean(window.__TAURI_INTERNALS__), cookieOk: navigator.cookieEnabled, csp: (() => { try { new Function('1'); return 'eval allowed'; } catch (e) { return 'eval blocked'; } })() };")
    app.quit()
    app, _ = launch_once("inapp-event", event, keep=True)
    step("event_taps", taps, app, [('[role="tab"]', 1), ('[role="tab"]', 0), ('[role="tab"]', 1), ('[role="tab"]', 0), (".tm-seat-link", 0), (".tm-seat-link", 3)])
    step("event_memory", app.memory)
    step("event_scroll", scroll_test, app, "live-event")
    step("event_resize", resize_test, app, "live-event", True)
    step("hot_reopen", hot_reopen, app)
    step("event_keys", keys_test, app, "live-event")
    app.quit()
    step("restore", restore_test, "live", event)
    step("offline", offline_test, "live", event)
    step("slow", slow_test, "live", event)
    for label, path, env in (("video-relaunch-home", "/", None), ("video-relaunch-event", event, None), ("video-simulated-event", event, simulate)):
        RESULTS.setdefault("videos", {})[label] = launch_once(label, path, video=9, env=env)[1]
    wipe()
    RESULTS["videos"]["video-first-launch"] = launch_once("video-first-launch", None, video=10)[1]
    save()


def local():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing measured")
    step("env", env_info)
    wipe()
    app, signin = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(2)
    RESULTS["sign_in"] = signin
    app.quit()
    save()
    # The runner's site answers over HTTP/1.1; the live one over HTTP/3.
    if signin.get("url") != "/" or signin.get("html_protocol") == "h3":
        raise SystemExit(f"sign-in didn't land on the runner's site ({signin.get('url')}, {signin.get('html_protocol')}); nothing more measured")
    launches("relaunch-dashboard", "/", 5)
    alternate("relaunch-console", "simulated-relaunch-console", f"/host/{big}", 5, fetch_shell())
    launches("relaunch-public-big", f"/t/{big}", 4)
    app, _ = launch_once("inapp-console", f"/host/{big}", keep=True)
    tabs = [('[role="tab"]', i) for i in (1, 2, 0, 1, 2, 3, 4, 0)]
    step("console_taps", taps, app, tabs)
    step("console_taps_again", taps, app, tabs)
    step("console_memory", app.memory)
    app.click('[role="tab"]', 1)
    time.sleep(1.2)
    step("console_scroll_players", scroll_test, app, "local-players")
    step("console_resize", resize_test, app, "local-console", True)
    step("console_theme", theme_test, app, "local-console")
    step("console_tells", tells, app, "local-console")
    step("console_fullscreen", full_screen, app, "local-console")
    step("console_keys", keys_test, app, "local-console")
    app.quit()
    app, _ = launch_once("inapp-public", f"/t/{big}", keep=True)
    step("public_taps", taps, app, [('[role="tab"]', 1), ('[role="tab"]', 0), (".tm-seat-link", 0), (".tm-seat-link", 5), ('[role="tab"]', 1)])
    step("public_tells", tells, app, "local-public")
    step("public_memory", app.memory)
    app.quit()
    # The prototype shell cache: register the app-only service worker, then
    # launch on the console again.
    app, _ = launch_once("sw-register", f"/host/{big}", keep=True)
    step(
        "sw_register",
        app.js,
        "const reg = await navigator.serviceWorker.register('/feel-sw.js'); await navigator.serviceWorker.ready; return { scope: reg.scope, active: Boolean(reg.active) };",
        20,
    )
    time.sleep(2)
    app.quit()
    launches("sw-relaunch-console", f"/host/{big}", 6)
    launches("sw-relaunch-dashboard", "/", 4)
    app, _ = launch_once("sw-check", f"/host/{big}", keep=True)
    step("sw_controlled", app.js, "return { controlled: Boolean(navigator.serviceWorker.controller), caches: await caches.keys(), entries: (await (await caches.open('feel-shell-v1')).keys()).length };")
    app.quit()
    # The site down: with the prototype, then without it.
    step("server_down_sw", server_down, f"/host/{big}", "sw")
    wipe_sw = App("sw-unregister", f"/host/{big}")
    wipe_sw.wait_page("load", 20)
    step("sw_unregister", wipe_sw.js, "for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); for (const k of await caches.keys()) await caches.delete(k); return true;")
    wipe_sw.quit()
    step("server_down_plain", server_down, f"/host/{big}", "plain")
    RESULTS.setdefault("videos", {})["video-console"] = launch_once("video-console", f"/host/{big}", video=9)[1]
    save()


def server_down(path, label):
    sh("native/screens/feel-mac-site.sh", "stop", timeout=60)
    app = App(f"down-{label}", path, video=10)
    for at in (2.0, 6.0):
        while now() - app.t0 < at * 1000:
            time.sleep(0.02)
        app.shot(f"down-{label}-{at}s", whole=True)
    found = app.page("load")
    shown = app.shown_at(1)
    events = [(rel(at, app.t0), n, d[:120]) for at, s, n, d in app.lines() if s == "native"]
    load = found[1] if found else None
    app.quit()
    sh("native/screens/feel-mac-site.sh", "start", timeout=150)
    return {"on_screen": rel(shown, app.t0), "load": load and {"marks": {k: rel(v, app.t0) for k, v in load.get("marks", {}).items()}, "state": load.get("state"), "title": load.get("title")}, "native": events}


def set_dark(on):
    osa(f'tell application "System Events" to tell appearance preferences to set dark mode to {"true" if on else "false"}')
    time.sleep(1.5)


def polish_launches(label, path, n, env=None, linger=0, video_first=True):
    """Launches, each kept open `linger` s (so the copy's look runs), noting whether the copy served it."""
    rows = []
    for i in range(n):
        video = 10 if video_first and i == 0 else 0
        app, row = launch_once(f"{label}-{i}", path, video=video, env=env, keep=True, film=not video)
        if linger:
            time.sleep(linger)
        row["copy"] = [n for _, s, n, _ in app.lines() if s == "native" and n.startswith("copy-")]
        row["swipe"] = [d for _, s, n, d in app.lines() if s == "native" and n == "swipe"]
        row["quit"] = app.quit()
        row["film"] = app.film_rows
        rows.append(row)
    RESULTS[label] = {"runs": rows, "summary": medians(rows[1:] if video_first else rows)}
    save()


def shape(on):
    if not on:
        pf_clear()
        return None
    sh("sudo", "dnctl", "pipe", "1", "config", "delay", "150", "bw", "1600Kbit/s", timeout=10)
    sh("sudo", "dnctl", "pipe", "2", "config", "delay", "150", "bw", "1600Kbit/s", timeout=10)
    pf(
        "dummynet out quick on lo0 proto tcp to 127.0.0.1 port 443 pipe 1\n"
        "dummynet out quick on lo0 proto tcp from 127.0.0.1 port 443 pipe 2\n"
    )
    return sh("curl", "-s", "--cacert", os.path.join(os.environ["FEEL_STATE"], "ca.crt"), "-o", "/dev/null", "-w", "%{time_connect} %{time_starttransfer} %{time_total}", SITE + "/", timeout=30)


def polish():
    """Before and after the Mac polish: launches in light and dark, the copy on and off, offline, the signed-out home."""
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing measured")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, signin = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    RESULTS["sign_in"] = signin
    app.quit()
    save()
    if signin.get("url") != "/" or signin.get("html_protocol") == "h3":
        raise SystemExit(f"sign-in didn't land on the runner's site ({signin.get('url')}, {signin.get('html_protocol')}); nothing more measured")
    console = f"/host/{big}"
    only_copy = os.environ.get("POLISH_ONLY") == "copy"
    for theme in () if only_copy else ("light", "dark"):
        set_dark(theme == "dark")
        polish_launches(f"{theme}-console", console, 6, linger=7)
        polish_launches(f"{theme}-dashboard", "/", 4, linger=7)
    set_dark(False)
    if not only_copy:
        osa('tell application "Finder" to close every window')
        app, _ = launch_once("inapp-console", console, keep=True)
        activate()
        step("console_tells", tells, app, f"{MODE}-console")
        step("console_keys", keys_test, app, f"{MODE}-console")
        app.quit()
    if MODE == "polish-after":
        for shaped in (False, True):
            RESULTS[f"shaped_{shaped}_curl"] = shape(shaped)
            rows = {"copy-on": [], "copy-off": []}
            for i in range(6):
                for label, env in (("copy-on", None), ("copy-off", {"FEEL_NO_COPY": "1"})):
                    app, row = launch_once(f"{label}-{'slow' if shaped else 'fast'}-{i}", console, env=env, keep=True, wait=40)
                    rows[label].append(row)
                    time.sleep(7)
                    row["copy"] = [n for _, s, n, _ in app.lines() if s == "native" and n.startswith("copy-")]
                    row["quit"] = app.quit()
                    row["film"] = app.film_rows
            for label, block in rows.items():
                RESULTS[f"{label}-{'slow' if shaped else 'fast'}"] = {"runs": block, "summary": medians(block)}
            save()
        shape(False)
    if only_copy:
        return
    osa('tell application "Finder" to close every window')
    # The copy needs the Mac online, which the runner stays; the Wi-Fi off goes without it.
    step("offline", offline_test, MODE, console, {"FEEL_NO_COPY": "1"})
    if MODE == "polish-after":
        step("site_down_with_copy", offline_test, f"{MODE}-copy", console)
    osa('tell application "Finder" to close every window')
    wipe()
    for i, name in enumerate(("home-first", "home-relaunch", "home-relaunch-2")):
        app, row = launch_once(f"{name}", "/" if i else None, video=9, keep=True)
        time.sleep(7)
        row["quit"] = app.quit()
        RESULTS.setdefault("home", []).append(row)
    save()


# ---------------------------------------------------------------------------
# Council review (native/mac-council-opus only): edge cases, not timings.
# ---------------------------------------------------------------------------

MENU_DUMP = """
on run argv
  set thePid to (item 1 of argv) as integer
  set out to ""
  tell application "System Events" to tell (first process whose unix id is thePid)
    try
      set out to out & "windows: " & (name of every window as text) & linefeed
    end try
    repeat with mb in menu bar items of menu bar 1
      set out to out & "## " & (name of mb) & linefeed
      try
        repeat with mi in menu items of menu 1 of mb
          set n to name of mi
          if n is missing value then set n to "-"
          set e to enabled of mi
          set k to ""
          set m to ""
          try
            set k to value of attribute "AXMenuItemCmdChar" of mi
            if k is missing value then set k to ""
            set m to value of attribute "AXMenuItemCmdModifiers" of mi
            if m is missing value then set m to ""
          end try
          set out to out & n & " | " & e & " | " & k & " | " & m & linefeed
        end repeat
      end try
    end repeat
  end tell
  return out
end run
"""


def menus(app, name):
    script = OUT / "menus.applescript"
    script.write_text(MENU_DUMP)
    res = subprocess.run(["osascript", str(script), str(app.pid)], capture_output=True, text=True, timeout=60)
    (OUT / f"menus-{name}.txt").write_text(res.stdout + "\n" + res.stderr)
    return {"lines": res.stdout.count("\n"), "err": res.stderr[-300:]}


RECORDER = """
performance.setResourceTimingBufferSize(10000);
window.__c = { marks: [], vis: [] };
document.addEventListener('visibilitychange', () => __c.vis.push([Math.round(performance.now()), document.visibilityState]));
return { state: document.visibilityState, path: location.pathname + location.search };
"""


def mark(app, name):
    return app.js(f"__c.marks.push([{json.dumps(name)}, Math.round(performance.now()), document.visibilityState, document.hasFocus()]); return __c.marks.at(-1);")


def cover(seconds):
    """An opaque window over the whole screen, as TOM in front of the app."""
    proc = subprocess.Popen([os.environ["COVER"], str(seconds)])
    time.sleep(1.5)
    return proc


def visibility_test(app, label):
    """Whether the console keeps reading while TOM's window (here TextEdit) covers it, or the window is closed or minimized."""
    out = {"recorder": app.js(RECORDER)}
    activate()
    out["front_start"] = mark(app, "front")
    time.sleep(30)
    out["front_end"] = mark(app, "front-end")
    covering = cover(34)
    out["covered_shot"] = app.shot(f"{label}-covered", whole=True)
    out["covered_start"] = mark(app, "covered")
    time.sleep(30)
    out["covered_end"] = mark(app, "covered-end")
    covering.wait(15)
    activate()
    time.sleep(3)
    out["front_again"] = mark(app, "front-again")
    app.key("w", "cmd")
    time.sleep(1.0)
    out["closed_start"] = mark(app, "closed")
    out["closed_window"] = app.window()
    out["menus_hidden"] = menus(app, "window-closed")
    time.sleep(28)
    out["closed_end"] = mark(app, "closed-end")
    subprocess.run(["open", str(APP)], timeout=20)
    time.sleep(3)
    out["reopened"] = mark(app, "reopened")
    activate()
    out["menus_hidden"] = None
    app.key("m", "cmd")
    time.sleep(1.5)
    out["minimized_start"] = mark(app, "minimized")
    time.sleep(30)
    out["minimized_end"] = mark(app, "minimized-end")
    subprocess.run(["open", str(APP)], timeout=20)
    time.sleep(3)
    out["back"] = mark(app, "back")
    out["log"] = app.js(
        "const rows = performance.getEntriesByType('resource').map(e => [Math.round(e.startTime), e.initiatorType, e.name.replace(location.origin, '').slice(0, 90)]);"
        " return { marks: __c.marks, vis: __c.vis, requests: rows };",
        30,
    )
    return out


DESCRIBE = (
    "const el = document.activeElement; if (!el || el === document.body) return { tag: el?.tagName ?? null };"
    " return { tag: el.tagName, type: el.getAttribute('type'), role: el.getAttribute('role'),"
    " text: (el.getAttribute('aria-label') || el.textContent || el.value || '').trim().slice(0, 40),"
    " ring: getComputedStyle(el).outlineStyle + ' ' + getComputedStyle(el).outlineWidth, keyboard: document.documentElement.hasAttribute('data-app-keyboard') };"
)


def tab_walk(app, label, n=16):
    activate()
    app.click("main h1")
    time.sleep(0.4)
    app.js("document.activeElement?.blur(); getSelection().removeAllRanges(); return true;")
    seq = []
    for i in range(n):
        app.key("tab")
        time.sleep(0.3)
        seq.append(app.js(DESCRIBE))
        if i == 3:
            app.shot(f"{label}-tab-4")
    shift = []
    for _ in range(3):
        app.key("tab", "shift")
        time.sleep(0.3)
        shift.append(app.js(DESCRIBE))
    return {"tab": seq, "shift_tab": shift}


DOWNLOAD_BUTTON = """
const b = document.createElement('button');
b.id = 'council-dl'; b.textContent = 'Probe download';
Object.assign(b.style, { position: 'fixed', left: '160px', top: '160px', zIndex: 99999, padding: '14px' });
b.onclick = () => {
  const url = URL.createObjectURL(new Blob(['<tournament/>'], { type: 'application/xml' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'council-probe.tdf'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};
document.body.append(b);
return true;
"""


def downloads_now():
    folder = HOME / "Downloads"
    return sorted(p.name for p in folder.glob("council-probe*")) if folder.exists() else None


def download_test(app, label):
    activate()
    out = {"before": downloads_now(), "button": app.js(DOWNLOAD_BUTTON)}
    out["click"] = app.click("#council-dl")[0]
    time.sleep(5)
    out["after"] = downloads_now()
    out["front_after"] = osa('tell application "System Events" to tell (first process whose frontmost is true) to get {name, name of every window}').stdout.strip()
    osa('tell application "Finder" to close every window')
    activate()
    out["shot"] = app.shot(f"{label}-download", whole=True)
    out["native"] = [(n, d[:160]) for _, s, n, d in app.lines() if s == "native"][-6:]
    app.js("document.getElementById('council-dl')?.remove(); return true;")
    return out


def context_with_selection(app, label):
    activate()
    out = {}
    out["link"] = app.js("const a = [...document.querySelectorAll('main a[href]')].find(a => a.offsetParent && a.getBoundingClientRect().top > 60); return a ? { text: a.textContent.trim().slice(0, 40), href: a.getAttribute('href') } : null;")
    selector = "main a[href]"
    index = app.js("const all = [...document.querySelectorAll('main a[href]')]; return all.findIndex(a => a.offsetParent && a.getBoundingClientRect().top > 60);")
    if index is None or index < 0:
        return out
    for name, select in (("no-selection", False), ("selection-elsewhere", True)):
        app.js("getSelection().removeAllRanges(); return true;")
        if select:
            out["selected"] = app.js("const h = document.querySelector('main h1'); const r = document.createRange(); r.selectNodeContents(h); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return s.toString();")
        rect = app.rect(selector, index)
        x, y = app.point(rect)
        hid("click", round(x), round(y), "right")
        time.sleep(1.0)
        out[name] = app.shot(f"{label}-context-link-{name}", whole=True)
        app.key("esc")
        time.sleep(0.5)
    app.js("getSelection().removeAllRanges(); return true;")
    return out


def big_screen_test(app, label, big):
    activate()
    out = {"assertions_console": sh("pmset", "-g", "assertions")[-1500:]}
    out["open"] = app.js(f"await window.__TAURI_INTERNALS__.invoke('open_big_screen', {{ url: location.origin + '/t/{big}?screen=1' }}); return true;", 20)
    time.sleep(8)
    out["shot"] = app.shot(f"{label}-big-screen", whole=True)
    out["assertions_screen"] = sh("pmset", "-g", "assertions")[-1500:]
    out["front_window"] = osa('tell application "System Events" to tell (first process whose frontmost is true) to get {name, name of front window}').stdout.strip()
    out["main_before"] = app.js("return { w: innerWidth, h: innerHeight };")
    app.key("equal", "cmd")
    time.sleep(1.0)
    out["main_after_cmd_plus"] = app.js("return { w: innerWidth, h: innerHeight };")
    out["shot_after_cmd_plus"] = app.shot(f"{label}-big-screen-cmd-plus", whole=True)
    app.key("zero", "cmd")
    time.sleep(1.0)
    pressed = app.key("r", "cmd")
    out["main_reloaded_on_cmd_r"] = bool(app.wait_page("load", 8, after=pressed))
    app.key("w", "cmd")
    time.sleep(1.5)
    out["after_cmd_w"] = osa('tell application "System Events" to tell (first process whose frontmost is true) to get {name, name of every window}').stdout.strip()
    return out


TYPED = "const el = document.querySelector(%s); return el ? { value: el.value, spellcheck: el.spellcheck, autocorrect: el.getAttribute('autocorrect'), autocapitalize: el.getAttribute('autocapitalize') } : null;"


def autocorrect_test(app, label):
    activate()
    out = {
        "system_correct": sh("defaults", "read", "-g", "NSAutomaticSpellingCorrectionEnabled") or "unset",
        "system_quotes": sh("defaults", "read", "-g", "NSAutomaticQuoteSubstitutionEnabled") or "unset",
        "players_tab": app.js("const tab = [...document.querySelectorAll('[role=tab]')].find(t => /Players/.test(t.textContent)); tab?.click(); return Boolean(tab);"),
    }
    time.sleep(2)
    for field in ("#add-last", "#add-first"):
        if not app.click(field)[0]:
            out[field] = "missing"
            continue
        time.sleep(0.4)
        for key in ("t", "e", "h", "space"):
            app.key(key)
            time.sleep(0.12)
        time.sleep(1.2)
        out[field] = app.js(TYPED % json.dumps(field))
        app.shot(f"{label}-typed-{field[1:]}")
        app.js(f"const el = document.querySelector({json.dumps(field)}); el.value = ''; el.dispatchEvent(new Event('input', {{ bubbles: true }})); el.blur(); return true;")
        app.key("esc")
    return out


def min_size_test(app, label):
    osa(
        f"tell application \"System Events\" to tell (first process whose unix id is {app.pid})",
        "set size of window 1 to {390, 600}",
        "end tell",
    )
    time.sleep(2)
    out = {"window": app.window(), "page": app.js("return { vw: innerWidth, vh: innerHeight, nav: Boolean(document.querySelector('.tm-tabbar')), tabbar: getComputedStyle(document.querySelector('.tm-tabbar') || document.body).position };")}
    out["shot"] = app.shot(f"{label}-min-size")
    osa(
        f"tell application \"System Events\" to tell (first process whose unix id is {app.pid})",
        "set size of window 1 to {1000, 720}",
        "end tell",
    )
    time.sleep(1)
    return out


def wake_lock_test(app, label):
    out = {"lock": app.js("if (!('wakeLock' in navigator)) return { has: false }; try { const lock = await navigator.wakeLock.request('screen'); window.__lock = lock; return { has: true, granted: lock.type }; } catch (e) { return { has: true, error: e.name + ': ' + e.message }; }", 20)}
    time.sleep(2)
    rows = sh("pmset", "-g", "assertions").splitlines()
    out["app_assertions"] = [r for r in rows if "iphermaniac" in r or "WebKit" in r or "WebContent" in r or f"pid {app.pid}(" in r]
    app.js("await window.__lock?.release(); return true;")
    return out


def confirm_test(app, label):
    """A confirmation dialog: what has focus when it opens, and what Return does."""
    activate()
    out = {}
    found = app.js("const b = [...document.querySelectorAll('main button')].find(b => /Delete round/.test(b.textContent)); if (!b) return null; b.scrollIntoView({ block: 'center' }); b.dataset.council = '1'; return b.textContent.trim();")
    out["button"] = found
    if not found:
        return out
    time.sleep(0.5)
    app.click("[data-council]")
    time.sleep(1.0)
    out["open"] = app.js(
        "const d = document.querySelector('dialog[open]'); const el = document.activeElement;"
        " return { dialog: d ? d.querySelector('h2, h3')?.textContent.trim() : null,"
        " buttons: d ? [...d.querySelectorAll('button')].map(b => b.textContent.trim() + ' [' + b.className + ']') : [],"
        " focus: el ? el.tagName + ' ' + el.textContent.trim().slice(0, 30) + ' [' + el.className + ']' : null,"
        " inPlace: document.querySelector('[data-council]')?.textContent.trim() };"
    )
    out["shot"] = app.shot(f"{label}-confirm")
    app.key("esc")
    time.sleep(0.8)
    out["after_escape"] = app.js("return { dialog: Boolean(document.querySelector('dialog[open]')), button: document.querySelector('[data-council]')?.textContent.trim() };")
    return out


def council():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    os.environ["FEEL_NO_COPY"] = "1"
    step("env", env_info)
    set_dark(False)
    wipe()
    app, signin = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    RESULTS["sign_in"] = signin
    app.quit()
    save()
    if signin.get("url") != "/" or signin.get("html_protocol") == "h3":
        raise SystemExit(f"sign-in didn't land on the runner's site ({signin.get('url')}, {signin.get('html_protocol')}); nothing more run")
    osa('tell application "Finder" to close every window')
    console = f"/host/{big}?tab=pairings"
    app, _ = launch_once("council-console", console, keep=True)
    activate()
    step("visibility", visibility_test, app, "council")
    step("context_selection", context_with_selection, app, "council")
    step("wake_lock", wake_lock_test, app, "council")
    step("confirm", confirm_test, app, "council")
    app.quit()
    save()


# ---------------------------------------------------------------------------
# Council fix round 1 (native/mac-council-check only): each fix, on the Mac.
# ---------------------------------------------------------------------------

MENU_OPEN_DUMP = """
on run argv
  set thePid to (item 1 of argv) as integer
  set out to ""
  tell application "System Events" to tell (first process whose unix id is thePid)
    try
      set out to out & "windows: " & (name of every window as text) & linefeed
    end try
    repeat with mb in menu bar items of menu bar 1
      set n0 to name of mb
      if n0 is not "Apple" then
        set out to out & "## " & n0 & linefeed
        try
          click mb
          delay 0.25
          repeat with mi in menu items of menu 1 of mb
            set n to name of mi
            if n is missing value then set n to "-"
            set out to out & n & " | " & (enabled of mi) & linefeed
          end repeat
          key code 53
          delay 0.15
        end try
      end if
    end repeat
  end tell
  return out
end run
"""


def menus_open(app, name):
    """Each menu opened (so it checks itself), its items and whether each is enabled."""
    script = OUT / "menus-open.applescript"
    script.write_text(MENU_OPEN_DUMP)
    res = subprocess.run(["osascript", str(script), str(app.pid)], capture_output=True, text=True, timeout=120)
    (OUT / f"menus-{name}.txt").write_text(res.stdout + "\n" + res.stderr)
    items = {}
    menu = None
    for line in res.stdout.splitlines():
        if line.startswith("## "):
            menu = line[3:]
        elif " | " in line and menu:
            item, enabled = line.rsplit(" | ", 1)
            items[f"{menu} > {item}"] = enabled == "true"
    windows = next((line[9:] for line in res.stdout.splitlines() if line.startswith("windows: ")), None)
    keep = ["File > Close Window", "Edit > Copy", "Edit > Find…", "View > Reload", "View > Actual Size", "View > Zoom In", "View > Zoom Out",
            "View > Enter Full Screen", "Go > Back", "Go > Forward", "Go > Home", "Window > Minimize", "Window > Zoom", "TOM > Show TOM",
            "TOM > Write results to .tdf", "Ciphermaniac Events > Settings…"]
    return {"windows": windows, "items": {k: items.get(k) for k in keep}, "err": res.stderr[-300:]}


def js_screen(app, code, timeout=15):
    """Runs `code` in the big screen's page."""
    app.tag += 1
    tag = f"js{app.tag}"
    sent = now()
    CMD.write_text(f"@screen\nwindow.__feel && window.__feel.run({json.dumps(tag)}, async () => {{ {code} }});")
    found = app.wait_page(tag, timeout, after=sent - 5)
    return found[1] if found else None


def window_rect(app, name_part):
    res = osa(
        f'tell application "System Events" to tell (first process whose unix id is {app.pid})',
        f'set w to first window whose name contains "{name_part}"',
        'set p to position of w', 'set z to size of w',
        'return ((item 1 of p) as text) & "," & ((item 2 of p) as text) & "," & ((item 1 of z) as text) & "," & ((item 2 of z) as text)',
        "end tell",
    )
    parts = [int(float(v)) for v in res.stdout.strip().replace(" ", "").split(",") if v]
    return dict(zip(["x", "y", "w", "h"], parts)) if len(parts) == 4 else {"err": res.stderr[-200:]}


SEL = "return { selected: getSelection().toString(), keyboard: document.documentElement.hasAttribute('data-app-keyboard') };"


def go(app, path):
    app.js(f"const a = document.createElement('a'); a.href = {json.dumps(path)}; document.body.append(a); a.click(); a.remove(); return true;")
    time.sleep(3)


def right_clicks(app, label):
    """What a right click shows: on a link, on plain text, on selected text and in a field (the dashboard's links and text, the console's field)."""
    activate()
    go(app, "/")
    out = {"page": app.js("return location.pathname;")}
    targets = {
        "link": "main a[href]",
        "text": "main p, main td, main li, main h2, main h3",
    }
    for name, selector in targets.items():
        for selected in (False, True):
            if name == "field" and selected:
                continue
            app.js("getSelection().removeAllRanges(); document.activeElement?.blur(); return true;")
            index = app.js(f"const all = [...document.querySelectorAll({json.dumps(selector)})]; return all.findIndex(el => el.offsetParent && el.getBoundingClientRect().top > 80 && el.getBoundingClientRect().bottom < innerHeight - 40 && el.textContent.trim().length > 3 || (el.tagName === 'INPUT' && el.offsetParent));")
            if index is None or index < 0:
                out[name] = "none on the page"
                continue
            if selected:
                app.js(f"const el = document.querySelectorAll({json.dumps(selector)})[{index}]; const r = document.createRange(); r.selectNodeContents(el); getSelection().removeAllRanges(); getSelection().addRange(r); return getSelection().toString();")
            rect = app.rect(selector, index)
            x, y = app.point(rect)
            hid("click", round(x), round(y), "right")
            time.sleep(1.0)
            key = f"{name}-{'selected' if selected else 'plain'}"
            out[key] = {"shot": app.shot(f"{label}-context-{key}", whole=True), "after": app.js(SEL)}
            app.key("esc")
            time.sleep(0.5)
    app.js("getSelection().removeAllRanges(); return true;")
    app.key("lbracket", "cmd")
    time.sleep(3)
    out["field-console"] = None
    index = app.js("const all = [...document.querySelectorAll('main input')]; return all.findIndex(el => el.offsetParent);")
    if index is not None and index >= 0:
        rect = app.rect("main input", index)
        x, y = app.point(rect)
        hid("click", round(x), round(y), "right")
        time.sleep(1.0)
        out["field-console"] = {"shot": app.shot(f"{label}-context-field-console", whole=True), "after": app.js(SEL)}
        app.key("esc")
        time.sleep(0.5)
    return out


def requests_between(log, start, end, part="/manage"):
    marks = {name: at for name, at, *_ in log["marks"]}
    a, b = marks.get(start), marks.get(end)
    if a is None or b is None:
        return None
    return [r for r in log["requests"] if a <= r[0] <= b and part in r[2]]


def hidden_reads(app, label):
    """#1: the console's reads of the event while TOM's window covers it, closed to the Dock and minimized."""
    out = visibility_test(app, label)
    log = out.get("log") or {}
    if log:
        out["reads"] = {
            "front": len(requests_between(log, "front", "front-end") or []),
            "covered": len(requests_between(log, "covered", "covered-end") or []),
            "closed": len(requests_between(log, "closed", "closed-end") or []),
            "minimized": len(requests_between(log, "minimized", "minimized-end") or []),
        }
    return out


def menu_checks(app, label):
    """#5: the menus at launch, after moving within the site, at the largest zoom."""
    activate()
    out = {"launch": menus_open(app, "launch"), "search_on_page": app.js("return Boolean([...document.querySelectorAll('main input[type=search]')].find(i => i.offsetParent));")}
    moved = app.js("const tab = [...document.querySelectorAll('[role=tab]')].find(t => t.getAttribute('aria-selected') !== 'true'); tab?.click(); return tab?.textContent.trim() ?? null;")
    time.sleep(1.5)
    out["moved_to"] = moved
    out["after_move"] = menus_open(app, "after-move")
    out["search_after_move"] = app.js("return Boolean([...document.querySelectorAll('main input[type=search]')].find(i => i.offsetParent));")
    go(app, "/")
    out["after_link"] = menus_open(app, "after-link")
    app.key("lbracket", "cmd")
    time.sleep(3)
    out["after_back"] = menus_open(app, "after-back")
    for _ in range(7):
        app.key("equal", "cmd")
        time.sleep(0.3)
    out["largest"] = menus_open(app, "largest")
    app.key("zero", "cmd")
    time.sleep(0.5)
    app.key("lbracket", "cmd")
    time.sleep(1.5)
    return out


def closed_menus(app, label):
    """#5: the menus with the window closed to the Dock, then back."""
    activate()
    app.key("w", "cmd")
    time.sleep(1.2)
    out = {"closed": menus_open(app, "closed")}
    subprocess.run(["open", str(APP)], timeout=20)
    time.sleep(2.5)
    out["back"] = app.window()
    return out


def big_screen_checks(app, label, big):
    """#6 and #9: the big screen's window."""
    activate()
    out = {"open": app.js(f"await window.__TAURI_INTERNALS__.invoke('open_big_screen', {{ url: location.origin + '/t/{big}?screen=1' }}); return true;", 20)}
    time.sleep(7)
    out["assertions_open"] = [r.strip() for r in sh("pmset", "-g", "assertions").splitlines() if "iphermaniac" in r or "big screen" in r]
    out["shot"] = app.shot(f"{label}-big-screen", whole=True)
    out["front"] = osa('tell application "System Events" to tell (first process whose frontmost is true) to get {name, name of front window}').stdout.strip()
    out["menus_screen"] = menus_open(app, "big-screen")
    main_before = app.js("return innerWidth;")
    screen_before = js_screen(app, "return innerWidth;")
    app.key("equal", "cmd")
    time.sleep(1.0)
    out["cmd_plus"] = {"main": [main_before, app.js("return innerWidth;")], "screen": [screen_before, js_screen(app, "return innerWidth;")]}
    app.key("zero", "cmd")
    time.sleep(0.8)
    out["after_cmd_0"] = js_screen(app, "return innerWidth;")
    pressed = now()
    app.key("r", "cmd")
    time.sleep(4)
    out["cmd_r_loads"] = [d[:90] for at, s, n, d in app.lines() if s == "native" and n == "page-started" and at >= pressed]
    rect = window_rect(app, "Big Screen")
    out["screen_rect"] = rect
    if "x" in rect:
        hid("click", rect["x"] + rect["w"] // 2, rect["y"] + rect["h"] // 2 + 40, "right")
        time.sleep(1.0)
        out["right_click_shot"] = app.shot(f"{label}-big-screen-right-click", whole=True)
        app.key("esc")
        time.sleep(0.4)
    site_down()
    app.key("r", "cmd")
    time.sleep(4)
    out["offline_shot"] = app.shot(f"{label}-big-screen-offline", whole=True)
    out["offline_text"] = js_screen(app, "return document.body.innerText.slice(0, 120);")
    site_up()
    time.sleep(12)
    out["back_online_text"] = js_screen(app, "return document.body.innerText.slice(0, 80);")
    app.key("w", "cmd")
    time.sleep(1.5)
    out["assertions_closed"] = [r.strip() for r in sh("pmset", "-g", "assertions").splitlines() if "iphermaniac" in r or "big screen" in r]
    out["windows_after_close"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get name of every window').stdout.strip()
    return out


def site_down():
    sh("pkill", "-f", "wrangler pages dev")
    sh("pkill", "-f", "workerd")
    time.sleep(2)


def site_up():
    return subprocess.run(["native/screens/feel-mac-site.sh", "start"], capture_output=True, text=True, timeout=120).returncode


def full_screen_checks(app, label):
    """#11."""
    activate()
    padding = "return { pad: getComputedStyle(document.querySelector('.site-head-row')).paddingLeft, marked: document.documentElement.hasAttribute('data-app-full-screen') };"
    out = {"before": app.js(padding)}
    app.key("f", "cmd", "ctrl")
    time.sleep(3)
    out["full"] = app.js(padding)
    out["shot"] = app.shot(f"{label}-full-screen", whole=True)
    app.key("r", "cmd")
    time.sleep(4)
    out["full_after_reload"] = app.js(padding)
    app.key("f", "cmd", "ctrl")
    time.sleep(3)
    out["after"] = app.js(padding)
    return out


def strip_checks(app, label):
    """#3 and #10: the strip's style took, and the window is named for the page."""
    return {
        "page": app.js("return { title: document.title, topnav: getComputedStyle(document.documentElement).getPropertyValue('--topnav-h').trim(), pad: getComputedStyle(document.querySelector('.site-head-row')).paddingLeft };"),
        "window_names": osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get name of every window').stdout.strip(),
        "shot": app.shot(f"{label}-strip"),
    }


def focus_checks(app, label):
    """#14: rings after a click, after Option-Tab, and for focus an assistive app moves."""
    activate()
    out = {}
    app.click("main h1")
    time.sleep(0.4)
    out["after_click"] = app.js(DESCRIBE)
    app.key("tab", "alt")
    time.sleep(0.4)
    out["option_tab"] = app.js(DESCRIBE)
    out["option_tab_shot"] = app.shot(f"{label}-option-tab")
    app.click("main h1")
    time.sleep(0.4)
    out["after_second_click"] = app.js(DESCRIBE)
    out["ax_focus"] = hid("axfocus", app.pid, "AXLink", timeout=90)
    time.sleep(0.6)
    out["after_ax_focus"] = app.js(DESCRIBE)
    out["ax_focus_shot"] = app.shot(f"{label}-ax-focus")
    return out


def stretch(app, label, name):
    win = app.window()
    x, y = win["x"] + win["w"] / 2, win["y"] + win["h"] / 2
    app.js("document.scrollingElement.scrollTop = 0; return true;")
    time.sleep(0.4)
    proc = subprocess.Popen([HID, "stretch", str(round(x)), str(round(y)), "14", "24", "1600"], stdout=subprocess.PIPE, text=True)
    time.sleep(1.0)
    shot = app.shot(f"{label}-stretch-{name}")
    proc.communicate(timeout=10)
    time.sleep(1.2)
    return shot


def scroll_checks(app, label):
    """#12: the page pulled down past its top with a trackpad, as the site has it and with the head fixed."""
    activate()
    out = {"sticky": stretch(app, label, "sticky")}
    app.js("const s = document.createElement('style'); s.id = 'council-fixed'; s.textContent = ':root .site-head { position: fixed; left: 0; right: 0; } :root body { padding-top: var(--topnav-h); }'; document.head.append(s); return true;")
    time.sleep(0.5)
    out["fixed"] = stretch(app, label, "fixed")
    app.js("document.getElementById('council-fixed')?.remove(); return true;")
    win = app.window()
    hid("scroll", round(win["x"] + win["w"] / 2), round(win["y"] + win["h"] / 2), -4, 10, 16, "line")
    time.sleep(0.3)
    out["scrolled_shot"] = app.shot(f"{label}-scrolled")
    return out


FRONT_POLL = """
on run argv
  set out to ""
  repeat (item 1 of argv) as integer times
    tell application "System Events"
      set p to first process whose frontmost is true
      set n to name of p
      set w to ""
      try
        set w to name of front window of p
      end try
    end tell
    set out to out & ((do shell script "python3 -c 'import time; print(int(time.time()*1000))'") as text) & " " & n & " | " & w & linefeed
    delay 0.1
  end repeat
  return out
end run
"""


def front_timeline(count):
    script = OUT / "front.applescript"
    script.write_text(FRONT_POLL)
    return subprocess.Popen(["osascript", str(script), str(count)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)


def reveal_checks(label, path):
    """#13: what is in front while the window is unseen, and whether its reveal takes focus back from an app brought forward meanwhile."""
    out = {}
    osa('tell application "Finder" to activate')
    app = App(f"{label}-reveal", path)
    poll = front_timeline(40)
    lines, _ = poll.communicate(timeout=120)
    out["launch"] = {"front": [l for l in lines.splitlines() if l.strip()][:40], "t0": round(app.t0), "show": app.native("show")}
    app.quit()
    osa('tell application "Finder" to activate')
    app = App(f"{label}-reveal-away", path)
    poll = front_timeline(60)
    covering = cover(9)
    lines, _ = poll.communicate(timeout=120)
    covering.wait(20)
    out["away"] = {"front": [l for l in lines.splitlines() if l.strip()][:60], "t0": round(app.t0), "show": app.native("show")}
    app.quit()
    return out


def scrollbar_checks(label, path):
    """#12: the scrollbar with Show scroll bars set to Always."""
    sh("defaults", "write", "-g", "AppleShowScrollBars", "-string", "Always")
    try:
        app = App(f"{label}-scrollbars", path)
        app.wait_page("usable", 20)
        time.sleep(3)
        activate()
        win = app.window()
        hid("scroll", round(win["x"] + win["w"] / 2), round(win["y"] + win["h"] / 2), -3, 6, 16, "line")
        time.sleep(0.5)
        out = {"shot": app.shot(f"{label}-scrollbars-always"), "page": app.js("return { inner: innerWidth, client: document.documentElement.clientWidth };")}
        app.quit()
    finally:
        sh("defaults", "delete", "-g", "AppleShowScrollBars")
    return out


def tom_sheet_check(app, label):
    """#16: with another app in front, the app's TOM question comes forward as a sheet on the console."""
    out = {}
    covering = cover(14)
    osa('tell application "Finder" to activate')
    time.sleep(1)
    out["front_before"] = osa('tell application "System Events" to get name of first process whose frontmost is true').stdout.strip()
    app.js("window.__TAURI_INTERNALS__.invoke('tom_turn_on').then(answer => window.__feel.send('turn-on', { answer })); return true;")
    time.sleep(2.5)
    out["front_asking"] = osa('tell application "System Events" to get name of first process whose frontmost is true').stdout.strip()
    out["sheets"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get {{name of window 1, count of sheets of window 1}}').stdout.strip()
    out["shot"] = app.shot(f"{label}-tom-sheet", whole=True)
    out["menu_while_asking"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get enabled of menu bar item "Go" of menu bar 1').stdout.strip()
    app.key("esc")
    time.sleep(1.5)
    out["answer"] = app.page("turn-on")
    out["sheets_after"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get count of sheets of window 1').stdout.strip()
    covering.wait(20)
    return out


SEED = ["cm-tom-event:{code}", "cm-tom-sent:{code}", "cm-decklist:{code}", "cm-tournament-follow:{code}", "cm-screen-view"]


def sign_out_check(label, big):
    """#15: signing out leaves nothing of the account, and the next launch opens the site's home."""
    app, _ = launch_once("fix-sign-out", f"/host/{big}?tab=pairings", keep=True)
    activate()
    time.sleep(3)
    keys = [k.format(code=big) for k in SEED]
    out = {"seeded": app.js(f"const keys = {json.dumps(keys)}; keys.forEach(k => localStorage.setItem(k, '1')); return keys.filter(k => localStorage.getItem(k));")}
    out["signed_in"] = app.js("return Boolean(document.querySelector('.tm-acct-button'));")
    app.click(".tm-acct-button")
    time.sleep(0.8)
    out["menu"] = app.js("return [...document.querySelectorAll('.tm-acct-menu button, .tm-acct-menu a')].map(b => b.textContent.trim());")
    app.js("[...document.querySelectorAll('.tm-acct-menu button')].find(b => /Sign out/.test(b.textContent))?.click(); return true;")
    time.sleep(3)
    out["after"] = app.js(f"return {{ path: location.pathname, left: {json.dumps(keys)}.filter(k => localStorage.getItem(k)) }};")
    out["last_page"] = (DATA / "last-page").read_text() if (DATA / "last-page").exists() else None
    app.quit()
    app = App("fix-after-sign-out", None)
    found = app.wait_page("load", 20)
    out["reopened"] = found[1].get("url") if found else None
    app.quit()
    return out


def tom_mode(code):
    """Makes the runner's small event TOM-run, in the runner's own D1 only."""
    return subprocess.run(["npx", "wrangler", "d1", "execute", "ciphermaniac-tournaments", "--local", "--persist-to", f"{os.environ['FEEL_STATE']}/d1",
                           "--command", f"UPDATE tournaments SET mode='tom' WHERE code='{code}'"], capture_output=True, text=True, timeout=120).returncode


def hidden_reads_tom(label, small):
    """#1 on a TOM-run event with TOM on: the console's reads while covered, closed and minimized."""
    out = {"mode": tom_mode(small)}
    app, _ = launch_once("fix-tom-console", f"/host/{small}?tab=pairings", keep=True)
    activate()
    time.sleep(4)
    out["page"] = app.js("return { title: document.title, tom: document.body.innerText.includes('TOM') };")
    out.update(hidden_reads(app, label))
    out["badge"] = sh("lsappinfo", "info", "-only", "StatusLabel", "-app", BUNDLE)
    app.quit()
    return out


def system_launch(label):
    """A launch as from the Dock or Finder (LaunchServices), with Finder in front: what is in front once the page shows."""
    osa('tell application "Finder" to activate')
    time.sleep(1)
    t0 = now()
    subprocess.run(["open", str(APP)], timeout=30)
    poll = front_timeline(60)
    lines, _ = poll.communicate(timeout=120)
    osa(f'tell application id "{BUNDLE}" to quit', timeout=10)
    time.sleep(3)
    return {"t0": round(t0), "front": [l for l in lines.splitlines() if l.strip()]}


def fix():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, signin = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    RESULTS["sign_in"] = signin
    app.quit()
    save()
    if signin.get("url") != "/" or signin.get("html_protocol") == "h3":
        raise SystemExit(f"sign-in didn't land on the runner's site ({signin.get('url')}, {signin.get('html_protocol')}); nothing more run")
    osa('tell application "Finder" to close every window')
    console = f"/host/{big}?tab=pairings"
    app, _ = launch_once("fix-tom-off", console, keep=True)
    activate()
    time.sleep(3)
    signed = app.js("return { title: document.title, account: Boolean(document.querySelector('.tm-acct-button')) };")
    RESULTS["signed_in"] = signed
    if not signed or not signed.get("account"):
        raise SystemExit(f"not signed in on the runner's site ({signed}); nothing more run")
    step("tom_sheet", tom_sheet_check, app, "fix")
    app.quit()
    # TOM on, as on an organizer's Mac; there is no TOM here, so it never opens.
    (DATA / "tom.json").write_text(json.dumps({"on": True}))
    app, _ = launch_once("fix-console", console, keep=True)
    activate()
    time.sleep(3)
    step("strip", strip_checks, app, "fix")
    step("menus", menu_checks, app, "fix")
    step("right_click", right_clicks, app, "fix")
    step("focus", focus_checks, app, "fix")
    step("full_screen", full_screen_checks, app, "fix")
    step("min_size", min_size_test, app, "fix")
    step("stretch", scroll_checks, app, "fix")
    step("download", download_test, app, "fix")
    step("big_screen", big_screen_checks, app, "fix", big)
    step("closed_menus", closed_menus, app, "fix")
    step("hidden_reads", hidden_reads, app, "fix")
    app.quit()
    save()
    step("scrollbars", scrollbar_checks, "fix", console)
    step("reveal", reveal_checks, "fix", console)
    step("hidden_reads_tom", hidden_reads_tom, "fix", small)
    step("system_launch", system_launch, "fix")
    step("sign_out", sign_out_check, "fix", big)
    save()


INNER = """
const box = document.createElement('div');
box.id = 'council-inner';
Object.assign(box.style, { position: 'fixed', left: '120px', top: '180px', width: '360px', height: '240px', overflow: 'auto', zIndex: 99999, background: '#fff', border: '1px solid #888' });
box.innerHTML = Array.from({ length: 60 }, (_, i) => `<p style="margin:0;padding:6px">Inner row ${i + 1}</p>`).join('');
document.body.append(box);
return true;
"""


def overscroll():
    """Item 12 with option (b): the page pulled past its top and bottom with a trackpad, and a box that scrolls inside it."""
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, signin = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    app.quit()
    osa('tell application "Finder" to close every window')
    app, _ = launch_once("overscroll-console", f"/host/{big}?tab=pairings", keep=True)
    activate()
    time.sleep(3)
    signed = app.js("return { title: document.title, account: Boolean(document.querySelector('.tm-acct-button')), overscroll: getComputedStyle(document.documentElement).overscrollBehaviorY };")
    RESULTS["signed_in"] = signed
    if not signed or not signed.get("account"):
        raise SystemExit(f"not signed in ({signed}); nothing more run")
    RESULTS["top"] = stretch(app, "overscroll", "top")
    win = app.window()
    x, y = round(win["x"] + win["w"] / 2), round(win["y"] + win["h"] / 2)
    app.js("document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight; return true;")
    time.sleep(0.5)
    proc = subprocess.Popen([HID, "stretch", str(x), str(y), "-14", "24", "1600"], stdout=subprocess.PIPE, text=True)
    time.sleep(1.0)
    RESULTS["bottom"] = app.shot("overscroll-stretch-bottom")
    proc.communicate(timeout=10)
    time.sleep(1.2)
    app.js("document.scrollingElement.scrollTop = 0; return true;")
    app.js(INNER)
    time.sleep(0.5)
    rect = app.rect("#council-inner")
    ix, iy = app.point(rect)
    hid("scroll", round(ix), round(iy), -3, 8, 16, "line")
    time.sleep(0.6)
    RESULTS["inner_scrolled"] = app.js("return document.getElementById('council-inner').scrollTop;")
    app.js("document.getElementById('council-inner').scrollTop = 0; return true;")
    time.sleep(0.3)
    proc = subprocess.Popen([HID, "stretch", str(round(ix)), str(round(iy)), "14", "24", "1600"], stdout=subprocess.PIPE, text=True)
    time.sleep(1.0)
    RESULTS["inner_top"] = app.shot("overscroll-stretch-inner", whole=True)
    proc.communicate(timeout=10)
    app.quit()
    save()


FOCUS_POLL = """
on run argv
  set thePid to (item 1 of argv) as integer
  set out to ""
  repeat (item 2 of argv) as integer times
    tell application "System Events"
      set f to "none"
      try
        set p to first process whose unix id is thePid
        set w to value of attribute "AXFocusedWindow" of p
        if w is not missing value then set f to name of w
      end try
      set ahead to name of first process whose frontmost is true
    end tell
    set out to out & ((do shell script "python3 -c 'import time; print(int(time.time()*1000))'") as text) & " " & ahead & " | " & f & linefeed
    delay 0.1
  end repeat
  return out
end run
"""


def app_pid():
    out = sh("pgrep", "-n", "-f", str(BIN))
    return int(out) if out.isdigit() else None


def r2_launch(label, cmd_w=False):
    """#9: a launch as from the Dock: which window takes keys while the page draws, and a Cmd-W then."""
    osa('tell application "Finder" to activate')
    time.sleep(1)
    t0 = now()
    subprocess.run(["open", str(APP)], timeout=30)
    pid = None
    for _ in range(40):
        pid = app_pid()
        if pid:
            break
        time.sleep(0.05)
    if cmd_w:
        time.sleep(0.6)
        hid("key", KEYS["w"], "cmd")
    script = OUT / "focus.applescript"
    script.write_text(FOCUS_POLL)
    res = subprocess.run(["osascript", str(script), str(pid or 0), "50"], capture_output=True, text=True, timeout=120)
    windows = osa(f'tell application "System Events" to tell (first process whose unix id is {pid}) to get name of every window').stdout.strip() if pid else None
    osa(f'tell application id "{BUNDLE}" to quit', timeout=10)
    time.sleep(3)
    rows = []
    for line in res.stdout.splitlines():
        try:
            ts, rest = line.split(" ", 1)
            rows.append(f"{int(ts) - round(t0)} {rest}")
        except ValueError:
            rows.append(line[:120])
    return {"rows": rows, "windows_after": windows, "err": res.stderr[-200:]}


def r2_sheet(app, label):
    """#5 and #8: the turn-on question with Finder in front: who has the front, the sheet, and the menus under it."""
    osa('tell application "Finder" to activate')
    time.sleep(1)
    out = {"front_before": osa('tell application "System Events" to get name of first process whose frontmost is true').stdout.strip()}
    app.js("window.__TAURI_INTERNALS__.invoke('tom_turn_on').then(answer => window.__feel.send('turn-on', { answer })); return true;")
    time.sleep(3)
    out["front_asking"] = osa('tell application "System Events" to get name of first process whose frontmost is true').stdout.strip()
    out["sheets"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get {{name of window 1, count of sheets of window 1}}').stdout.strip()
    out["shot_behind"] = app.shot(f"{label}-sheet-behind", whole=True)
    activate()
    time.sleep(1)
    out["menus_asking"] = menus_open(app, "asking")
    out["shot"] = app.shot(f"{label}-sheet", whole=True)
    app.key("esc")
    time.sleep(1.5)
    out["answer"] = app.page("turn-on")
    out["sheets_after"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get count of sheets of window 1').stdout.strip()
    return out


def r2_right_click(app, label):
    """#7: the menu on the selection, beside it, on a checkbox, and in a field."""
    activate()
    out = {}
    app.js("const tab = [...document.querySelectorAll('[role=tab]')].find(t => /Players/.test(t.textContent)); tab?.click(); return Boolean(tab);")
    time.sleep(2)
    def right(selector, index, name):
        rect = app.rect(selector, index)
        if not rect:
            out[name] = "none on the page"
            return
        x, y = app.point(rect)
        hid("click", round(x), round(y), "right")
        time.sleep(1.0)
        out[name] = {"shot": app.shot(f"{label}-menu-{name}", whole=True), "after": app.js(SEL)}
        app.key("esc")
        time.sleep(0.5)
    select_h1 = "const h = document.querySelector('main h1'); const r = document.createRange(); r.selectNodeContents(h.firstChild ?? h); getSelection().removeAllRanges(); getSelection().addRange(r); return getSelection().toString();"
    out["selected"] = app.js(select_h1)
    rect = app.js("const r = getSelection().getRangeAt(0).getBoundingClientRect(); return { x: r.left + 6, y: r.top + r.height / 2 };")
    win = app.window()
    if rect and win:
        hid("click", round(win["x"] + rect["x"]), round(win["y"] + rect["y"]), "right")
        time.sleep(1.0)
        out["on-selection"] = {"shot": app.shot(f"{label}-menu-on-selection", whole=True), "after": app.js(SEL)}
        app.key("esc")
        time.sleep(0.5)
    app.js(select_h1)
    right("main .tm-matches button, main table button, main button", 3, "beside-selection")
    app.js("getSelection().removeAllRanges(); return true;")
    right("main input[type=checkbox]", 0, "checkbox")
    right("main input:not([type=checkbox])", 0, "field")
    return out


def r2_screen(app, label, big):
    """#13 and #12: the big screen's title and zoom from one opening to the next, and losing the event."""
    activate()
    opener = f"await window.__TAURI_INTERNALS__.invoke('open_big_screen', {{ url: location.origin + '/t/{big}?screen=1' }}); return true;"
    out = {"open": app.js(opener, 20)}
    time.sleep(7)
    out["windows"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get name of every window').stdout.strip()
    app.key("equal", "cmd")
    time.sleep(0.6)
    app.key("equal", "cmd")
    time.sleep(0.6)
    out["zoomed"] = js_screen(app, "return innerWidth;")
    app.key("w", "cmd")
    time.sleep(2)
    out["reopen"] = app.js(opener, 20)
    time.sleep(7)
    out["reopened"] = js_screen(app, "return innerWidth;")
    app.key("equal", "cmd")
    time.sleep(0.8)
    out["one_step"] = js_screen(app, "return innerWidth;")
    app.key("zero", "cmd")
    time.sleep(0.6)
    site_down()
    time.sleep(40)
    out["offline_text"] = js_screen(app, "return document.body.innerText.slice(0, 160);")
    out["offline_shot"] = app.shot(f"{label}-screen-offline", whole=True)
    app.key("m", "cmd")
    time.sleep(4)
    osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to set value of attribute "AXMinimized" of (first window whose name contains "Big Screen") to false')
    time.sleep(2)
    out["back_text"] = js_screen(app, "return document.body.innerText.slice(0, 160);")
    out["back_shot"] = app.shot(f"{label}-screen-back", whole=True)
    site_up()
    time.sleep(12)
    return out


def r2_sign_out(app, label, big):
    """#3: signing out with the big screen open: the screen, Back, the page to reopen."""
    activate()
    app.js(f"await window.__TAURI_INTERNALS__.invoke('open_big_screen', {{ url: location.origin + '/t/{big}?screen=1' }}); return true;", 20)
    time.sleep(6)
    activate()
    out = {"windows_before": osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get name of every window').stdout.strip()}
    app.js("document.querySelector('.tm-acct-button')?.click(); return true;")
    time.sleep(0.8)
    out["menu"] = app.js("return [...document.querySelectorAll('.tm-acct-menu button, .tm-acct-menu a')].map(b => b.textContent.trim());")
    app.js("[...document.querySelectorAll('.tm-acct-menu button')].find(b => /Sign out/.test(b.textContent))?.click(); return true;")
    time.sleep(6)
    out["windows_after"] = osa(f'tell application "System Events" to tell (first process whose unix id is {app.pid}) to get name of every window').stdout.strip()
    out["page"] = app.js("return { path: location.pathname, length: history.length, signedIn: Boolean(document.querySelector('.tm-acct-button')) };")
    out["menus"] = menus_open(app, "signed-out")
    out["last_page"] = (DATA / "last-page").read_text() if (DATA / "last-page").exists() else None
    return out


def r2_hidden(label, small, minutes=8):
    """#1: a TOM-run console minimized for `minutes`: when it reads the event, to see whether App Nap stretches the wait."""
    app, _ = launch_once("r2-hidden", f"/host/{small}?tab=pairings", keep=True)
    activate()
    time.sleep(4)
    out = {"page": app.js("return { title: document.title, tom: Boolean(document.querySelector('.tm-tom-status')) };"), "recorder": app.js(RECORDER)}
    mark(app, "front")
    time.sleep(40)
    mark(app, "hidden")
    app.key("m", "cmd")
    time.sleep(minutes * 60)
    subprocess.run(["open", str(APP)], timeout=20)
    time.sleep(3)
    mark(app, "back")
    log = app.js("const rows = performance.getEntriesByType('resource').filter(e => e.name.includes('/manage')).map(e => Math.round(e.startTime)); return { marks: __c.marks, vis: __c.vis, reads: rows };", 30)
    out["log"] = log
    if log:
        marks = {m[0]: m[1] for m in log["marks"]}
        hidden = [r for r in log["reads"] if marks.get("hidden", 0) <= r <= marks.get("back", 0)]
        out["hidden_reads"] = len(hidden)
        out["gaps_s"] = [round((b - a) / 1000, 1) for a, b in zip(hidden, hidden[1:])]
        out["front_reads"] = len([r for r in log["reads"] if marks.get("front", 0) <= r <= marks.get("hidden", 0)])
    app.quit()
    return out


GO_MENU = """
on run argv
  set thePid to (item 1 of argv) as integer
  set out to ""
  tell application "System Events" to tell (first process whose unix id is thePid)
    set out to out & "sheets: " & (count of sheets of window 1) & linefeed
    set mb to menu bar item "Go" of menu bar 1
    click mb
    delay 0.4
    repeat with mi in menu items of menu 1 of mb
      set n to name of mi
      if n is missing value then set n to "-"
      set out to out & n & " | " & (enabled of mi) & linefeed
    end repeat
    set mb2 to menu bar item "Ciphermaniac Events" of menu bar 1
    click mb2
    delay 0.4
    repeat with mi in menu items of menu 1 of mb2
      set n to name of mi
      if n is missing value then set n to "-"
      set out to out & n & " | " & (enabled of mi) & linefeed
    end repeat
    set out to out & "sheets after: " & (count of sheets of window 1) & linefeed
  end tell
  return out
end run
"""


def r2b_sheet(app, label):
    """#5: the Go menu and Settings while the turn-on question is up, opened without a key press that could answer it."""
    osa('tell application "Finder" to activate')
    time.sleep(1)
    out = {}
    app.js("window.__TAURI_INTERNALS__.invoke('tom_turn_on').then(answer => window.__feel.send('turn-on', { answer })); return true;")
    time.sleep(3)
    out["front_asking"] = osa('tell application "System Events" to get name of first process whose frontmost is true').stdout.strip()
    activate()
    time.sleep(1)
    script = OUT / "go.applescript"
    script.write_text(GO_MENU)
    res = subprocess.run(["osascript", str(script), str(app.pid)], capture_output=True, text=True, timeout=60)
    out["go"] = res.stdout.splitlines()
    out["err"] = res.stderr[-200:]
    out["shot"] = app.shot(f"{label}-sheet-menu", whole=True)
    app.key("esc")
    time.sleep(1)
    app.key("esc")
    time.sleep(1.5)
    out["answer"] = app.page("turn-on")
    return out


def r2b_checkbox(app, label):
    """#7: a right click on a checkbox."""
    activate()
    app.js("const box = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'probe-box' }); Object.assign(box.style, { position: 'fixed', left: '300px', top: '300px', zIndex: 99999, width: '24px', height: '24px' }); document.body.append(box); return true;")
    time.sleep(0.5)
    rect = app.rect("#probe-box")
    x, y = app.point(rect)
    hid("click", round(x), round(y), "right")
    time.sleep(1.0)
    out = {"shot": app.shot(f"{label}-menu-checkbox", whole=True)}
    app.key("esc")
    app.js("document.getElementById('probe-box')?.remove(); return true;")
    return out


def r3_hidden(label, small, minutes=6):
    """Item 8: a TOM-run console on Pairings with tables open, minimized for `minutes`: when it reads the event."""
    app, _ = launch_once("r3-hidden", f"/host/{small}", keep=True)
    activate()
    time.sleep(4)
    out = {"page": app.js("return { title: document.title, tab: document.querySelector('[role=tab][aria-selected=true]')?.textContent.trim(), tom: Boolean(document.querySelector('.tm-tom-status')) };"), "recorder": app.js(RECORDER)}
    mark(app, "front")
    time.sleep(40)
    mark(app, "hidden")
    app.key("m", "cmd")
    time.sleep(minutes * 60)
    subprocess.run(["open", str(APP)], timeout=20)
    time.sleep(3)
    mark(app, "back")
    log = app.js("const rows = performance.getEntriesByType('resource').filter(e => e.name.includes('/manage')).map(e => Math.round(e.startTime)); return { marks: __c.marks, vis: __c.vis, reads: rows };", 30)
    out["log"] = log
    if log:
        marks = {m[0]: m[1] for m in log["marks"]}
        hidden = [r for r in log["reads"] if marks.get("hidden", 0) <= r <= marks.get("back", 0)]
        front = [r for r in log["reads"] if marks.get("front", 0) <= r <= marks.get("hidden", 0)]
        out["front_reads"] = len(front)
        out["front_gaps_s"] = [round((b - a) / 1000, 1) for a, b in zip(front, front[1:])]
        out["hidden_reads"] = len(hidden)
        out["hidden_gaps_s"] = [round((b - a) / 1000, 1) for a, b in zip(hidden, hidden[1:])]
    app.quit()
    return out


def r3_scrim(app, label):
    """Item 4: at 700 pt, a press on the strip over an open result sheet's scrim moves the window."""
    osa(
        f"tell application \"System Events\" to tell (first process whose unix id is {app.pid})",
        "set size of window 1 to {700, 700}",
        "set position of window 1 to {100, 40}",
        "end tell",
    )
    time.sleep(1.5)
    activate()
    out = {"opened": app.js("const row = document.querySelector('.tm-matches tbody tr:not(.tm-group-row)'); row?.click(); return Boolean(row);")}
    time.sleep(1.2)
    out["scrim"] = app.js("return Boolean(document.querySelector('.tm-result-scrim'));")
    before = app.window()
    out["before"] = before
    hid("drag", before["x"] + 300, before["y"] + 15, before["x"] + 400, before["y"] + 115, 20, 16)
    time.sleep(1.0)
    out["after"] = app.window()
    out["shot"] = app.shot(f"{label}-scrim-drag", whole=True)
    app.key("esc")
    time.sleep(0.5)
    return out


def r3_selection(app, label):
    """Item 10: a right click on empty space keeps the selection."""
    activate()
    out = {"selected": app.js("const h = document.querySelector('main h1'); const r = document.createRange(); r.selectNodeContents(h.firstChild ?? h); getSelection().removeAllRanges(); getSelection().addRange(r); return getSelection().toString();")}
    win = app.window()
    rect = app.js("const r = document.querySelector('main h1').getBoundingClientRect(); return { x: r.right + 160, y: r.top + r.height / 2 };")
    hid("click", round(win["x"] + rect["x"]), round(win["y"] + rect["y"]), "right")
    time.sleep(1.0)
    out["shot"] = app.shot(f"{label}-empty-right-click", whole=True)
    app.key("esc")
    time.sleep(0.4)
    out["after"] = app.js("return getSelection().toString();")
    return out


def r3_clamp(label, console):
    """Item 9: a window size kept at 500 pt wide opens at the least, 680."""
    (DATA / ".window-state.json").write_text(json.dumps({"main": {"width": 500, "height": 700, "x": 0, "y": 40, "prev_x": 0, "prev_y": 40, "maximized": False, "visible": True, "decorated": True, "fullscreen": False}}))
    app, _ = launch_once("r3-clamp", console, keep=True)
    time.sleep(3)
    out = {"window": app.window(), "page": app.js("return { vw: innerWidth };")}
    app.quit()
    return out


def r4_scrim(app, label):
    """Item 1: at 700 pt, a drag from the strip over an open result sheet moves the window and leaves the sheet open."""
    osa(
        f"tell application \"System Events\" to tell (first process whose unix id is {app.pid})",
        "set size of window 1 to {700, 700}",
        "set position of window 1 to {100, 40}",
        "end tell",
    )
    time.sleep(1.5)
    activate()
    out = {"opened": app.js("const row = document.querySelector('.tm-matches tbody tr:not(.tm-group-row)'); row?.click(); return Boolean(row);")}
    time.sleep(1.2)
    out["scrim_before"] = app.js("return Boolean(document.querySelector('.tm-result-scrim'));")
    before = app.window()
    out["before"] = before
    hid("drag", before["x"] + 300, before["y"] + 15, before["x"] + 400, before["y"] + 115, 20, 16)
    time.sleep(1.0)
    out["after"] = app.window()
    out["scrim_after_drag"] = app.js("return Boolean(document.querySelector('.tm-result-scrim'));")
    out["shot"] = app.shot(f"{label}-scrim-drag", whole=True)
    after = out["after"]
    hid("click", after["x"] + 300, after["y"] + 15)
    time.sleep(0.8)
    out["scrim_after_click"] = app.js("return Boolean(document.querySelector('.tm-result-scrim'));")
    app.key("esc")
    time.sleep(0.5)
    return out


def r4_scroll(app, label, big):
    """Item 3: scroll positions from before signing out, after one link."""
    activate()
    for tab in ("Players", "Standings", "Pairings"):
        app.js(f"[...document.querySelectorAll('[role=tab]')].find(t => t.textContent.includes({json.dumps(tab)}))?.click(); return true;")
        time.sleep(1.2)
    out = {"before": app.js("return sessionStorage.getItem('cm:scroll-positions');")}
    app.js("document.querySelector('.tm-acct-button')?.click(); return true;")
    time.sleep(0.8)
    app.js("[...document.querySelectorAll('.tm-acct-menu button')].find(b => /Sign out/.test(b.textContent))?.click(); return true;")
    time.sleep(6)
    out["at_home"] = app.js("return { path: location.pathname, kept: sessionStorage.getItem('cm:scroll-positions') };")
    app.js("const a = [...document.querySelectorAll('a[href]')].find(a => a.getAttribute('href') === '/terms'); a?.click(); return Boolean(a);")
    time.sleep(2)
    out["after_link"] = app.js("return { path: location.pathname, kept: sessionStorage.getItem('cm:scroll-positions') };")
    return out


def r4():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, _ = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    app.quit()
    osa('tell application "Finder" to close every window')
    console = f"/host/{big}"
    app, _ = launch_once("r4-console", console, keep=True)
    activate()
    time.sleep(3)
    signed = app.js("return { title: document.title, account: Boolean(document.querySelector('.tm-acct-button')) };")
    RESULTS["signed_in"] = signed
    if not signed or not signed.get("account"):
        raise SystemExit(f"not signed in ({signed}); nothing more run")
    step("scrim", r4_scrim, app, "r4")
    osa(f"tell application \"System Events\" to tell (first process whose unix id is {app.pid})", "set size of window 1 to {1000, 700}", "end tell")
    time.sleep(1.5)
    step("scroll", r4_scroll, app, "r4", big)
    app.quit()
    save()


def r3():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, _ = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    app.quit()
    osa('tell application "Finder" to close every window')
    RESULTS["tom_mode"] = tom_mode(small)
    (DATA / "tom.json").write_text(json.dumps({"on": True}))
    console = f"/host/{big}"
    app, _ = launch_once("r3-console", console, keep=True)
    activate()
    time.sleep(3)
    signed = app.js("return { title: document.title, account: Boolean(document.querySelector('.tm-acct-button')) };")
    RESULTS["signed_in"] = signed
    if not signed or not signed.get("account"):
        raise SystemExit(f"not signed in ({signed}); nothing more run")
    step("selection", r3_selection, app, "r3")
    step("scrim", r3_scrim, app, "r3")
    app.quit()
    save()
    step("clamp", r3_clamp, "r3", console)
    step("hidden", r3_hidden, "r3", small)
    save()


def r2b():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, _ = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    app.quit()
    osa('tell application "Finder" to close every window')
    console = f"/host/{big}?tab=pairings"
    app, _ = launch_once("r2b-console", console, keep=True)
    activate()
    time.sleep(3)
    signed = app.js("return { title: document.title, account: Boolean(document.querySelector('.tm-acct-button')) };")
    RESULTS["signed_in"] = signed
    if not signed or not signed.get("account"):
        raise SystemExit(f"not signed in ({signed}); nothing more run")
    step("sheet", r2b_sheet, app, "r2b")
    step("checkbox", r2b_checkbox, app, "r2b")
    step("sign_out", r2_sign_out, app, "r2b", big)
    app.quit()
    save()
    step("launch_keys", r2_launch, "r2b")
    step("launch_cmd_w", r2_launch, "r2b", True)
    save()


def r2():
    small, big = CODES
    resolved = socket.gethostbyname("events.ciphermaniac.com")
    if resolved != "127.0.0.1" or not small or not big:
        raise SystemExit(f"the runner's site isn't in place ({resolved}, {CODES}); nothing run")
    step("env", env_info)
    set_dark(False)
    wipe()
    app, _ = launch_once("sign-in", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    app.quit()
    osa('tell application "Finder" to close every window')
    RESULTS["tom_mode"] = tom_mode(small)
    console = f"/host/{big}?tab=pairings"
    app, _ = launch_once("r2-tom-off", console, keep=True)
    activate()
    time.sleep(3)
    signed = app.js("return { title: document.title, account: Boolean(document.querySelector('.tm-acct-button')) };")
    RESULTS["signed_in"] = signed
    if not signed or not signed.get("account"):
        raise SystemExit(f"not signed in ({signed}); nothing more run")
    step("sheet", r2_sheet, app, "r2")
    app.quit()
    (DATA / "tom.json").write_text(json.dumps({"on": True}))
    app, _ = launch_once("r2-console", console, keep=True)
    activate()
    time.sleep(3)
    step("menus_site_run", menus_open, app, "site-run")
    go(app, f"/host/{small}?tab=pairings")
    time.sleep(3)
    step("menus_tom_run", menus_open, app, "tom-run")
    go(app, console)
    time.sleep(3)
    step("right_click", r2_right_click, app, "r2")
    step("min_size", min_size_test, app, "r2")
    step("screen", r2_screen, app, "r2", big)
    step("sign_out", r2_sign_out, app, "r2", big)
    app.quit()
    save()
    step("launch_keys", r2_launch, "r2")
    step("launch_cmd_w", r2_launch, "r2", True)
    app, _ = launch_once("sign-in-again", None, env={"FEEL_URL": f"{SITE}/api/auth/login/dev?name=Reese"}, keep=True)
    time.sleep(8)
    app.quit()
    step("hidden", r2_hidden, "r2", small)
    save()


if __name__ == "__main__":
    try:
        r4() if MODE == "r4" else r3() if MODE == "r3" else r2b() if MODE == "r2b" else r2() if MODE == "r2" else overscroll() if MODE == "overscroll" else fix() if MODE == "fix" else council() if MODE == "council" else polish() if MODE.startswith("polish") else live() if MODE == "live" else local()
    finally:
        save()
        say("done", RESULT_FILE)
