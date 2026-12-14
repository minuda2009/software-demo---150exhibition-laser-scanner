"""
scanner/capture.py

What it does:
  Executes the two-round 3D scan capture sequence:
    Round 1 (LASER): lights OFF, steps by step_deg (2 deg full / 4 deg quick),
      optionally captures dark frames (all lasers off), then captures each
      camera with only its matching laser turned on.
    Round 2 (PHOTO): lights ON, lasers OFF, continues rotating in the same
      direction from 360 deg every photo_deg (15 deg = 24 steps) for AI.
  Locks camera exposure/gain/WB separately before each round, retries failed
  captures 3 times without crashing, writes scans/<name>/scan.json, and emits
  progress, ETA, angle, laser, lights, and capture events.

How to run:
  python -m scanner.capture --help

Example commands:
  python -m scanner.capture --name mug_test
  python -m scanner.capture --name cube_quick --quick --no-dark
"""

from __future__ import annotations

import argparse
import json
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from scanner.common import (
    EventEmitter,
    HardwareClient,
    ensure_runtime_dirs,
    load_config,
)


class ScanControl:
    """Thread-safe pause and stop flags controlled by the backend UI."""

    def __init__(self) -> None:
        self.stop_event = threading.Event()
        self.pause_event = threading.Event()

    def pause(self) -> None:
        self.pause_event.set()

    def resume(self) -> None:
        self.pause_event.clear()

    def stop(self) -> None:
        self.stop_event.set()
        self.pause_event.clear()

    def wait_if_paused(self, emitter: EventEmitter) -> bool:
        """Block while paused; return False if stop was requested."""
        if self.pause_event.is_set():
            emitter.log("Scan paused. Waiting for resume...")
            while self.pause_event.is_set() and not self.stop_event.is_set():
                time.sleep(0.2)
            if not self.stop_event.is_set():
                emitter.log("Scan resumed.")
        return not self.stop_event.is_set()


def _lock_round_exposure(
    client: HardwareClient,
    cam_ids: List[int],
    settle_s: float,
    emitter: EventEmitter,
) -> None:
    """Unlock auto-exposure/WB, let OV2640 sensors adapt, then lock them."""
    emitter.log(f"Adjusting camera exposure ({settle_s:.1f}s)...")
    for cid in cam_ids:
        try:
            client.unlock_camera(cid)
        except Exception as exc:
            emitter.log(f"Cam {cid} unlock warning: {exc}", level="warn")

    time.sleep(settle_s)

    for cid in cam_ids:
        try:
            client.lock_camera(cid)
        except Exception as exc:
            emitter.log(f"Cam {cid} lock warning: {exc}", level="warn")


def _safe_capture_to_file(
    client: HardwareClient,
    cam_id: int,
    out_file: Path,
    round_name: str,
    kind: str,
    step_idx: int,
    angle_deg: float,
    failed_captures: List[Dict[str, Any]],
    emitter: EventEmitter,
) -> Optional[Path]:
    """Capture a JPEG with built-in 3x retry; log and continue on failure."""
    try:
        jpg = client.capture_jpeg(cam_id)
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_bytes(jpg)
        emitter.emit(
            "capture",
            round=round_name,
            kind=kind,
            cam_id=cam_id,
            step=step_idx,
            angle_deg=angle_deg,
            file=str(out_file),
        )
        return out_file
    except Exception as exc:
        err_msg = str(exc)
        emitter.error(
            f"Cam {cam_id} {kind} capture skipped at step {step_idx} ({angle_deg:.2f} deg): {err_msg}",
            fix="Check camera Wi-Fi signal and 5V power; scan will continue.",
        )
        failed_captures.append(
            {
                "round": round_name,
                "kind": kind,
                "step": step_idx,
                "cam_id": cam_id,
                "angle_deg": round(angle_deg, 2),
                "error": err_msg,
            }
        )
        return None


def _save_scan_json(scan_dir: Path, meta: Dict[str, Any]) -> None:
    out_path = scan_dir / "scan.json"
    with out_path.open("w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)



# ---------------------------------------------------------------------------
# Live preview: triangulate each laser frame as soon as it is saved, so the
# Visitor screen can show the object forming dot by dot during the scan.
# This is display-only. The full-quality cloud is still built later by
# scanner.laser_scan (with masks, outlier removal and yaw alignment).
# Any failure here is swallowed so it can never interrupt a capture.
# ---------------------------------------------------------------------------
class _LivePreview:
    def __init__(self, cfg: Dict[str, Any], emitter: EventEmitter) -> None:
        self.cfg = cfg
        self.emitter = emitter
        self.stride = max(1, int(cfg.get("processing", {}).get("live_preview_stride", 3)))
        self.enabled = bool(cfg.get("processing", {}).get("live_preview", True))
        self._calib: Dict[int, Any] = {}
        self._cam_cfg = {int(c["id"]): c for c in cfg["hardware"]["cameras"]}

    def _get_calib(self, cid: int) -> Optional[Dict[str, Any]]:
        if cid not in self._calib:
            try:
                from scanner.common import load_calib
                calib = load_calib(self.cfg, cid)
                ok = calib is not None and "laser_plane" in calib and "R_table" in calib
                self._calib[cid] = calib if ok else None
            except Exception:
                self._calib[cid] = None
        return self._calib[cid]

    def frame(self, cid: int, laser_path: Path, dark_path: Optional[Path], angle_deg: float) -> None:
        if not self.enabled:
            return
        calib = self._get_calib(cid)
        if calib is None:
            return
        try:
            import cv2
            import numpy as np
            from scanner.common import rotation_matrix_z
            from scanner.laser_scan import process_laser_frame

            laser_bgr = cv2.imread(str(laser_path))
            if laser_bgr is None:
                return
            dark_bgr = cv2.imread(str(dark_path)) if dark_path is not None and dark_path.exists() else None
            cam_cfg = self._cam_cfg.get(cid, {})
            pts = process_laser_frame(
                laser_bgr=laser_bgr,
                dark_bgr=dark_bgr,
                calib=calib,
                angle_deg=angle_deg,
                cfg=self.cfg,
                scan_axis=str(cam_cfg.get("laser_scan_axis", "row")),
            )
            if pts.shape[0] == 0:
                return
            pts = pts[:: self.stride]
            yaw_deg = float(calib.get("yaw_offset_deg", 0.0))
            if yaw_deg:
                pts = pts @ rotation_matrix_z(yaw_deg).T
            color = [int(v) for v in cam_cfg.get("color_rgb", [200, 200, 200])]
            self.emitter.emit(
                "points",
                cam_id=cid,
                live=True,
                points=np.round(pts, 1).tolist(),
                colors=[color] * int(pts.shape[0]),
            )
        except Exception:
            # Preview only: never let it break the scan.
            pass


def run_capture(
    cfg: Dict[str, Any],
    scan_name: str,
    quick: bool = False,
    step_deg_override: Optional[float] = None,
    photo_deg_override: Optional[float] = None,
    capture_dark: Optional[bool] = None,
    emitter: Optional[EventEmitter] = None,
    control: Optional[ScanControl] = None,
) -> Path:
    """Run full Round 1 (Laser) + Round 2 (Photo) capture and return scan folder."""
    emitter = emitter or EventEmitter()
    control = control or ScanControl()

    _, scans_dir = ensure_runtime_dirs(cfg)
    scan_dir = scans_dir / scan_name
    scan_dir.mkdir(parents=True, exist_ok=True)

    scan_cfg = cfg["scan"]
    step_deg = float(
        step_deg_override
        if step_deg_override is not None
        else (scan_cfg["quick_step_deg"] if quick else scan_cfg["full_step_deg"])
    )
    photo_deg = float(
        photo_deg_override if photo_deg_override is not None else scan_cfg["photo_step_deg"]
    )
    use_dark = bool(
        scan_cfg["capture_dark_default"] if capture_dark is None else capture_dark
    )
    settle_s = float(scan_cfg["exposure_settle_s"])

    cam_ids = [int(c["id"]) for c in cfg["hardware"]["cameras"]]
    for cid in cam_ids:
        (scan_dir / f"cam{cid}").mkdir(parents=True, exist_ok=True)

    laser_steps = max(1, int(round(360.0 / step_deg)))
    photo_steps = max(1, int(round(360.0 / photo_deg)))
    total_units = laser_steps + photo_steps

    meta: Dict[str, Any] = {
        "name": scan_name,
        "date": datetime.now().isoformat(timespec="seconds"),
        "settings": {
            "mode": "quick" if quick else "full",
            "step_deg": step_deg,
            "photo_deg": photo_deg,
            "capture_dark": use_dark,
            "laser_steps": laser_steps,
            "photo_steps": photo_steps,
        },
        "steps": [],
        "failed_captures": [],
        "completed": False,
        "stopped_early": False,
    }
    _save_scan_json(scan_dir, meta)

    client = HardwareClient(cfg)
    live_preview = _LivePreview(cfg, emitter)
    t_start = time.monotonic()
    completed_units = 0
    current_angle_deg = 0.0

    try:
        health = client.check_health()
        if not health["controller"]:
            raise RuntimeError(
                "Controller at 192.168.4.1 is unreachable. "
                "Connect to Scanner3D Wi-Fi (192.168.4.2) and power on the ESP32 controller."
            )
        online_cams = [cid for cid in cam_ids if health["cameras"].get(str(cid), False)]
        if not online_cams:
            raise RuntimeError(
                "No cameras are reachable (cam1/cam2/cam3 all offline). "
                "Verify ESP32-CAM 5V power and static IPs 192.168.4.11..13."
            )
        if len(online_cams) < len(cam_ids):
            missing = [cid for cid in cam_ids if cid not in online_cams]
            emitter.log(
                f"Warning: Camera(s) {missing} offline at start; continuing with {online_cams}.",
                level="warn",
            )

        # Prepare starting state: zero angle, lights off, lasers off.
        client.set_laser(0, False)
        client.set_lights(False)
        client.zero_plate()
        emitter.emit("lights", on=False)
        emitter.emit("laser", active_laser=0)
        emitter.emit("angle", angle_deg=0.0)

        # -----------------------------------------------------------------
        # ROUND 1: LASER ROUND (lights OFF)
        # -----------------------------------------------------------------
        emitter.log(
            f"Starting Round 1 (Laser): {laser_steps} steps x {step_deg:.2f} deg "
            f"(dark frames={'ON' if use_dark else 'OFF'})"
        )
        _lock_round_exposure(client, cam_ids, settle_s, emitter)

        for step_idx in range(laser_steps):
            if not control.wait_if_paused(emitter):
                meta["stopped_early"] = True
                break

            step_files: Dict[str, Dict[str, str]] = {}

            if use_dark:
                client.set_laser(0, False)
                emitter.emit("laser", active_laser=0)
                for cid in cam_ids:
                    fname = f"dark_{step_idx:03d}_{current_angle_deg:07.2f}.jpg"
                    saved = _safe_capture_to_file(
                        client,
                        cid,
                        scan_dir / f"cam{cid}" / fname,
                        "laser",
                        "dark",
                        step_idx,
                        current_angle_deg,
                        meta["failed_captures"],
                        emitter,
                    )
                    if saved is not None:
                        step_files.setdefault(f"cam{cid}", {})["dark"] = fname

            # Turn on one laser at a time so cameras never see another camera's beam.
            for cid in cam_ids:
                if control.stop_event.is_set():
                    break
                client.set_laser(cid, True)
                emitter.emit("laser", active_laser=cid)
                fname = f"laser_{step_idx:03d}_{current_angle_deg:07.2f}.jpg"
                saved = _safe_capture_to_file(
                    client,
                    cid,
                    scan_dir / f"cam{cid}" / fname,
                    "laser",
                    "laser",
                    step_idx,
                    current_angle_deg,
                    meta["failed_captures"],
                    emitter,
                )
                client.set_laser(cid, False)
                emitter.emit("laser", active_laser=0)
                if saved is not None:
                    step_files.setdefault(f"cam{cid}", {})["laser"] = fname
                    dark_name = step_files.get(f"cam{cid}", {}).get("dark")
                    live_preview.frame(
                        cid,
                        scan_dir / f"cam{cid}" / fname,
                        (scan_dir / f"cam{cid}" / dark_name) if dark_name else None,
                        current_angle_deg,
                    )

            meta["steps"].append(
                {
                    "round": "laser",
                    "step": step_idx,
                    "angle_deg": round(current_angle_deg, 2),
                    "files": step_files,
                }
            )

            completed_units += 1
            elapsed = time.monotonic() - t_start
            avg_per_unit = elapsed / max(1, completed_units)
            eta_s = max(0.0, (total_units - completed_units) * avg_per_unit)
            pct = (completed_units / total_units) * 100.0
            emitter.emit(
                "progress",
                round="laser",
                step=step_idx + 1,
                total_steps=laser_steps,
                percent=round(pct, 1),
                eta_s=round(eta_s, 1),
                angle_deg=round(current_angle_deg, 2),
                message=f"Laser round step {step_idx + 1}/{laser_steps}",
            )

            if control.stop_event.is_set():
                meta["stopped_early"] = True
                break

            # Advance turntable forward to next angle (reaching 360 deg at end of round).
            current_angle_deg = client.step_deg(step_deg)
            emitter.emit("angle", angle_deg=current_angle_deg)

            if step_idx % 10 == 0:
                _save_scan_json(scan_dir, meta)

        # -----------------------------------------------------------------
        # ROUND 2: PHOTO ROUND (lights ON, lasers OFF, continues past 360 deg)
        # -----------------------------------------------------------------
        if not meta["stopped_early"]:
            emitter.log(
                f"Starting Round 2 (Photo): {photo_steps} steps x {photo_deg:.2f} deg, lights ON"
            )
            client.set_laser(0, False)
            client.set_lights(True)
            emitter.emit("laser", active_laser=0)
            emitter.emit("lights", on=True)

            _lock_round_exposure(client, cam_ids, settle_s, emitter)

            for step_idx in range(photo_steps):
                if not control.wait_if_paused(emitter):
                    meta["stopped_early"] = True
                    break

                step_files = {}
                for cid in cam_ids:
                    if control.stop_event.is_set():
                        break
                    fname = f"photo_{step_idx:03d}_{current_angle_deg:07.2f}.jpg"
                    saved = _safe_capture_to_file(
                        client,
                        cid,
                        scan_dir / f"cam{cid}" / fname,
                        "photo",
                        "photo",
                        step_idx,
                        current_angle_deg,
                        meta["failed_captures"],
                        emitter,
                    )
                    if saved is not None:
                        step_files.setdefault(f"cam{cid}", {})["photo"] = fname

                meta["steps"].append(
                    {
                        "round": "photo",
                        "step": step_idx,
                        "angle_deg": round(current_angle_deg, 2),
                        "files": step_files,
                    }
                )

                completed_units += 1
                elapsed = time.monotonic() - t_start
                avg_per_unit = elapsed / max(1, completed_units)
                eta_s = max(0.0, (total_units - completed_units) * avg_per_unit)
                pct = (completed_units / total_units) * 100.0
                emitter.emit(
                    "progress",
                    round="photo",
                    step=step_idx + 1,
                    total_steps=photo_steps,
                    percent=round(pct, 1),
                    eta_s=round(eta_s, 1),
                    angle_deg=round(current_angle_deg, 2),
                    message=f"Photo round step {step_idx + 1}/{photo_steps}",
                )

                if control.stop_event.is_set():
                    meta["stopped_early"] = True
                    break

                current_angle_deg = client.step_deg(photo_deg)
                emitter.emit("angle", angle_deg=current_angle_deg)

        meta["completed"] = not meta["stopped_early"]
        _save_scan_json(scan_dir, meta)

        if meta["completed"]:
            emitter.log(
                f"Capture complete! Saved to {scan_dir} "
                f"(failed captures: {len(meta['failed_captures'])})."
            )
        else:
            emitter.log(f"Capture stopped early. Partial data saved to {scan_dir}.", level="warn")

    finally:
        # Always turn off lasers/lights and release stepper coils so motor stays cool.
        for fn in (
            lambda: client.set_laser(0, False),
            lambda: client.set_lights(False),
            lambda: client.release_motor(),
        ):
            try:
                fn()
            except Exception:
                pass
        emitter.emit("laser", active_laser=0)
        emitter.emit("lights", on=False)

    return scan_dir


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run a two-round 3D scan capture (laser round + lit photo round)."
    )
    parser.add_argument(
        "--name",
        default=datetime.now().strftime("scan_%Y%m%d_%H%M%S"),
        help="Scan folder name under scans/ (default: timestamp).",
    )
    parser.add_argument(
        "--quick",
        action="store_true",
        help="Quick mode: 4 deg laser steps instead of 2 deg.",
    )
    parser.add_argument(
        "--step-deg",
        type=float,
        default=None,
        help="Override laser round step angle in degrees.",
    )
    parser.add_argument(
        "--photo-deg",
        type=float,
        default=None,
        help="Override photo round step angle in degrees.",
    )
    parser.add_argument(
        "--no-dark",
        action="store_true",
        help="Skip capturing dark (lasers-off) reference frames during Round 1.",
    )
    args = parser.parse_args()

    cfg = load_config()
    run_capture(
        cfg=cfg,
        scan_name=args.name,
        quick=args.quick,
        step_deg_override=args.step_deg,
        photo_deg_override=args.photo_deg,
        capture_dark=not args.no_dark,
    )


if __name__ == "__main__":
    main()
