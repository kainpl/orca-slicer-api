"""Drives a running BamDude over HTTP: chooses where its slicers run and slices the same models with them.

Used by .github/workflows/bamdude-windows.yaml against the installed service, and by hand against any BamDude that
holds no data worth keeping: it creates the first administrator and uploads files. Standard library only.
"""

import argparse
import io
import json
import re
import secrets
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path

KINDS = ("bambu_studio", "orcaslicer")
CUBE = Path(__file__).parents[1] / "files" / "input" / "Cube.3mf"


class BamDude:
    def __init__(self, base: str, state: Path) -> None:
        self.base = base.rstrip("/") + "/api/v1"
        self.token = state.read_text() if state.exists() else None
        if self.token is None:
            password = "Aa1!" + secrets.token_hex(16)
            self.token = self.call("POST", "/auth/setup", {"admin_username": "check", "admin_password": password})[
                "access_token"
            ]
            state.write_text(self.token)

    def call(self, method: str, path: str, body=None, *, raw: bytes | None = None, kind: str = "application/json", whole=False):
        data = raw if raw is not None else None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.base + path, data=data, method=method, headers={"Content-Type": kind})
        if self.token:
            request.add_header("Authorization", f"Bearer {self.token}")
        try:
            with urllib.request.urlopen(request, timeout=120) as answer:
                content = answer.read()
                return content if whole else json.loads(content or b"null")
        except urllib.error.HTTPError as error:
            raise SystemExit(f"{method} {path}: {error.code} {error.read()[:600].decode(errors='replace')}") from error

    def upload(self, name: str, content: bytes) -> int:
        edge = uuid.uuid4().hex
        head = f'--{edge}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n\r\n'
        body = head.encode() + content + f"\r\n--{edge}--\r\n".encode()
        return self.call("POST", "/library/files", raw=body, kind=f"multipart/form-data; boundary={edge}")["id"]

    def sources(self) -> dict:
        return self.call("GET", "/slicer/sources")

    def choose(self, source: str) -> None:
        self.call(
            "PUT", "/settings/", {"use_slicer_api": True, **{f"slicer_source_{kind}": source for kind in KINDS}}
        )

    def wait_ready(self, seconds: int, versions: dict[str, str] | None = None) -> None:
        begun, last = time.monotonic(), None
        while True:
            now = {kind: self.sources()[kind]["installed"] for kind in KINDS}
            seen = {kind: (one["state"], one["reason"], one["version"]) for kind, one in now.items()}
            if seen != last:
                print(f"  {time.monotonic() - begun:6.1f} s", seen, flush=True)
                last = seen
            if all(one["state"] == "ready" for one in now.values()) and all(
                now[kind]["version"] == version for kind, version in (versions or {}).items()
            ):
                return
            if time.monotonic() - begun > seconds:
                raise SystemExit(f"not ready within {seconds} s: {now}")
            time.sleep(0.5)

    def start(self, file_id: int, slicer: str, printer: str, process: str, filaments: list[str], **more) -> int:
        def preset(name: str) -> dict:
            return {"source": "standard", "id": name}

        body = {
            "printer_preset": preset(printer),
            "process_preset": preset(process),
            "filament_presets": [preset(name) for name in filaments],
            "filament_colours": ["#FF0000", "#00FF00"][: len(filaments)],
            "slicer": slicer,
            "bed_type": "Textured PEI Plate",
            "export_3mf": True,
            **more,
        }
        return self.call("POST", f"/library/files/{file_id}/slice", body)["job_id"]

    def finish(self, job: int, seconds: int = 900) -> dict:
        begun = time.monotonic()
        while True:
            state = self.call("GET", f"/slice-jobs/{job}")
            if state["status"] not in ("pending", "queued", "running"):
                return state
            if time.monotonic() - begun > seconds:
                raise SystemExit(f"job {job} still {state['status']} after {seconds} s")
            time.sleep(0.5)


def cube(side: float = 20) -> bytes:
    corners = [(x, y, z) for z in (0, side) for x, y in ((0, 0), (side, 0), (side, side), (0, side))]
    faces = ["021", "032", "456", "467", "015", "054", "126", "165", "237", "276", "304", "347"]
    return _stl([[corners[int(c)] for c in face] for face in faces])


def wavy(cells: int = 130, side: float = 120, high: float = 12) -> bytes:
    """A plate with a rippled top: enough triangles for a slice of tens of seconds."""
    import math

    step = side / cells

    def top(i: int, j: int) -> tuple[float, float, float]:
        return i * step, j * step, high + 3 * math.sin(i / 6) * math.cos(j / 7)

    faces = []
    for i in range(cells):
        for j in range(cells):
            a, b, c, d = top(i, j), top(i + 1, j), top(i + 1, j + 1), top(i, j + 1)
            low = [(x, y, 0.0) for x, y, _ in (a, b, c, d)]
            faces += [[a, b, c], [a, c, d], [low[0], low[2], low[1]], [low[0], low[3], low[2]]]
    for k in range(cells):
        for first, second in (
            (top(k, 0), top(k + 1, 0)),
            (top(k + 1, cells), top(k, cells)),
            (top(0, k + 1), top(0, k)),
            (top(cells, k), top(cells, k + 1)),
        ):
            one, two = (*first[:2], 0.0), (*second[:2], 0.0)
            faces += [[one, two, second], [one, second, first]]
    return _stl(faces)


def _stl(faces) -> bytes:
    body = b"".join(struct.pack("<12fH", 0, 0, 0, *(c for corner in face for c in corner), 0) for face in faces)
    return b"\0" * 80 + struct.pack("<I", len(faces)) + body


def painted(tower: tuple[str, str] | None = None) -> bytes:
    """The project Cube.3mf, three times as large, of two filaments: half of its faces are painted with the second.

    ``tower``: where the prime tower stands, for a bed the project's own place is off."""
    out = io.BytesIO()
    with zipfile.ZipFile(CUBE) as project, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as copy:
        for entry in project.infolist():
            data = project.read(entry)
            if entry.filename == "3D/Objects/Cube.stl_1.model":
                count = iter(range(1000))
                text = re.sub(r"(<triangle [^>]*?)\s*/>", lambda m: _paint(m[1], next(count)), data.decode())
                data = text.encode()
            elif entry.filename == "3D/3dmodel.model":
                text = data.decode()
                assert text.count('transform="1 0 0 0 1 0 0 0 1 128 128 5"') == 1
                data = text.replace(
                    'transform="1 0 0 0 1 0 0 0 1 128 128 5"', 'transform="3 0 0 0 3 0 0 0 3 128 128 15"'
                ).encode()
            elif entry.filename == "Metadata/project_settings.config":
                settings = json.loads(data)
                for key, value in settings.items():
                    if key.startswith("filament_") and isinstance(value, list) and len(value) == 1:
                        settings[key] = value * 2
                settings["filament_colour"] = ["#FF0000", "#00FF00"]
                settings["flush_volumes_matrix"] = ["0", "280", "280", "0"]
                if tower:
                    settings |= {"wipe_tower_x": [tower[0]], "wipe_tower_y": [tower[1]]}
                data = json.dumps(settings).encode()
            copy.writestr(entry.filename, data)
    return out.getvalue()


def _paint(triangle: str, number: int) -> str:
    return f'{triangle} paint_color="8"/>' if number % 2 else f"{triangle}/>"


A1 = ("Bambu Lab A1 0.4 nozzle", "0.20mm Standard @BBL A1", "Bambu PLA Basic @BBL A1")
H2D = ("Bambu Lab H2D 0.4 nozzle", "0.20mm Standard @BBL H2D", "Bambu PLA Basic @BBL H2D")


def models() -> list[tuple[str, bytes, tuple[str, str, str], int]]:
    return [
        ("куб д'Артаньяна.stl", cube(), A1, 1),
        ("хвилі.stl", wavy(), A1, 1),
        ("розфарбований.3mf", painted(("15", "140")), A1, 2),
        ("два сопла.3mf", painted(), H2D, 2),
    ]


def slice_all(farm: BamDude, note: str) -> None:
    failed = []
    versions = {kind: source["installed"]["version"] for kind, source in farm.sources().items()}
    for name, content, (printer, process, filament), count in models():
        file_id = farm.upload(name, content)
        for kind in KINDS:
            begun = time.monotonic()
            job = farm.finish(farm.start(file_id, kind, printer, process, [filament] * count))
            took = time.monotonic() - begun
            result = job.get("result") or {}
            if job["status"] != "completed":
                failed.append(f"{name} {kind}: {json.dumps(job, ensure_ascii=False)[:700]}")
                print(f"| {name} | {kind} | {job['status']} | {took:.1f} s |", flush=True)
                continue
            path = f"/library/files/{result['library_file_id']}"
            file = farm.call("GET", path)
            facts = file.get("file_metadata") or file
            with zipfile.ZipFile(io.BytesIO(farm.call("GET", f"{path}/download", whole=True))) as sliced:
                gcode = sliced.read("Metadata/plate_1.gcode")[:2000].decode(errors="replace")
            maker = re.search(r"(?:generated by )?((?:Orca|Bambu)\s?(?:Slicer|Studio) \S+)", gcode)
            weights = [one.get("used_grams") for one in facts.get("filament_slots") or []]
            print(
                f"| {name} | {kind} | {note} | {took:.1f} s | print {facts.get('print_time_seconds')} s | "
                f"{facts.get('filament_used_grams')} g {weights or ''} | {maker and maker[1]} |",
                flush=True,
            )
            if not maker or maker[1].split()[-1] != versions[kind]:
                failed.append(f"{name} {kind}: BamDude names {versions[kind]}, the file {maker and maker[1]}")
    if failed:
        raise SystemExit("\n".join(failed))


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8000")
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("action", choices=["sources", "choose", "ready", "slice", "during", "started"])
    parser.add_argument("rest", nargs="*")
    args = parser.parse_args()
    farm = BamDude(args.base, args.state)
    if args.action == "sources":
        print(json.dumps(farm.sources(), indent=1, ensure_ascii=False))
    elif args.action == "choose":
        farm.choose(args.rest[0])
    elif args.action == "ready":  # ready [seconds] [kind=version …]
        farm.wait_ready(int(args.rest[0]), dict(pair.split("=", 1) for pair in args.rest[1:]))
    elif args.action == "slice":
        slice_all(farm, args.rest[0])
    elif args.action == "started":  # one long slice of each slicer, left running; prints the jobs
        file_id = farm.upload("довга.stl", wavy(420))
        print(*(farm.start(file_id, kind, *A1[:2], [A1[2]]) for kind in KINDS))
    else:  # during JOB…: how the slices left running ended
        for job in args.rest:
            state = farm.finish(int(job))
            print(job, state["status"], json.dumps(state.get("error_detail") or "", ensure_ascii=False)[:400])
            if state["status"] != "completed":
                raise SystemExit(1)


if __name__ == "__main__":
    main()
