/*
 * frontend/operator/operator.js
 *
 * What it does:
 *   Powers the Operator control screen:
 *     - Connects to /ws for live progress, angle, laser, and plain-English logs.
 *     - Polls hardware health, CPU/RAM/charger, network diagnostics (Scanner3D
 *       vs internet adapter), startup checklist, and calibration status.
 *     - Drives Scan Start/Pause/Stop, Demo Mode, Calibration Wizard, Processing
 *       (SAM 2, Laser, Keyframes, Auto HF AI / Retry AI, Manual AI import),
 *       and Visitor Screen result selection.
 *     - Handles Ctrl+Shift+Alt+Q + 4-digit PIN exit via window.kioskBridge.
 */

const $ = (id) => document.getElementById(id);

let ws = null;
let laserStates = { 1: false, 2: false, 3: false };

async function api(url, options = {}) {
  const resp = await fetch(url, options);
  if (!resp.ok) {
    let msg = `${resp.status} ${resp.statusText}`;
    try {
      const data = await resp.json();
      if (data.detail) msg = data.detail;
    } catch (_) {}
    throw new Error(msg);
  }
  return resp.json();
}

function appendLog(message, level = "info", fix = "") {
  const box = $("logBox");
  const div = document.createElement("div");
  div.className = `log-entry ${level}`;
  const time = new Date().toLocaleTimeString([], { hour12: false });
  div.textContent = `[${time}] ${message}${fix ? " — Fix: " + fix : ""}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

// Plate dial: hand follows the turntable; the active laser's camera beam lights up.
function setDialAngle(deg) {
  const a = ((Number(deg) || 0) % 360 + 360) % 360;
  $("dialHand").setAttribute("transform", `rotate(${a})`);
  $("dialRead").textContent = `${Math.round(a)}°`;
}

function setDialLaser(id) {
  [1, 2, 3].forEach((n) => $(`dialCam${n}`).classList.toggle("lasing", Number(id) === n));
}

function connectWebSocket() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  const badge = $("wsBadge");

  ws.onopen = () => {
    badge.textContent = "WS: live";
    badge.className = "badge ok";
  };

  ws.onclose = () => {
    badge.textContent = "WS: reconnecting";
    badge.className = "badge bad";
    setTimeout(connectWebSocket, 1500);
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state_snapshot") {
      applyState(msg.state);
      (msg.state.logs || []).forEach((l) => appendLog(l.message, l.level, l.fix));
    } else if (msg.type === "state") {
      applyState(msg);
    } else if (msg.type === "angle") {
      $("angleDisplay").textContent = `Angle: ${Number(msg.angle_deg).toFixed(1)}°`;
      setDialAngle(msg.angle_deg);
    } else if (msg.type === "laser") {
      $("headerLaserDot").classList.toggle("active", Number(msg.active_laser) > 0);
      setDialLaser(msg.active_laser);
    } else if (msg.type === "progress") {
      $("progressFill").style.width = `${msg.percent || 0}%`;
      $("progressText").textContent = msg.message || `${msg.percent}%`;
      $("etaText").textContent = msg.eta_s != null ? `ETA: ${Math.round(msg.eta_s)}s` : "ETA: --";
    } else if (msg.type === "log" || msg.type === "error") {
      appendLog(msg.message, msg.type === "error" ? "error" : msg.level || "info", msg.fix || "");
    } else if (msg.type === "result_ready") {
      refreshResults();
    }
  };
}

function applyState(st) {
  if (!st) return;
  if (typeof st.demo_mode === "boolean") {
    $("demoToggle").checked = st.demo_mode;
  }
  if (st.angle_deg != null) {
    $("angleDisplay").textContent = `Angle: ${Number(st.angle_deg).toFixed(1)}°`;
    setDialAngle(st.angle_deg);
  }
  if (st.active_laser != null) setDialLaser(st.active_laser);
  if (st.progress != null) {
    $("progressFill").style.width = `${st.progress}%`;
  }
  if (st.status_text) {
    $("progressText").textContent = st.status_text;
  }
  if (st.current_scan) {
    const sel = $("procScanSelect");
    if ([...sel.options].some((o) => o.value === st.current_scan)) {
      sel.value = st.current_scan;
    }
  }
}

async function refreshHealth() {
  try {
    const h = await api("/api/health");
    setPill("healthCtrl", "Controller", h.controller);
    setPill("healthCam1", "Cam 1 (Top)", h.cameras["1"]);
    setPill("healthCam2", "Cam 2 (Side)", h.cameras["2"]);
    setPill("healthCam3", "Cam 3 (Bottom)", h.cameras["3"]);
    $("cpuRamMetric").textContent = `CPU: ${Math.round(h.cpu_percent)}% | RAM: ${Math.round(h.ram_percent)}%`;
    if (h.charger_plugged === true) {
      $("chargerMetric").textContent = "Power: Charger Plugged In";
    } else if (h.charger_plugged === false) {
      $("chargerMetric").textContent = "Power: ON BATTERY (Plug in!)";
    } else {
      $("chargerMetric").textContent = "Power: AC";
    }
    await refreshChecklist(h.charger_plugged);
  } catch (err) {
    appendLog(`Health check failed: ${err.message}`, "warn");
  }
}

function setPill(id, label, online) {
  const el = $(id);
  el.textContent = `${label}: ${online ? "ONLINE" : "OFFLINE"}`;
  el.className = `status-item ${online ? "online" : "offline"}`;
}

async function refreshNetwork() {
  try {
    const n = await api("/api/network");
    const inetTxt = n.internet.reachable
      ? `ONLINE via ${n.internet.adapter || "adapter"} (${n.internet.outbound_ip || ""})`
      : "OFFLINE (laser-only works; connect Ethernet/tethering for cloud AI)";
    const hwTxt = n.hardware_reachable
      ? "ONLINE (192.168.4.x reachable)"
      : "OFFLINE (join Wi-Fi Scanner3D with static IP 192.168.4.2)";

    $("networkSummary").innerHTML = `
      <div><strong>Scanner Wi-Fi:</strong> ${hwTxt}</div>
      <div><strong>Internet:</strong> ${inetTxt}</div>
      <div><strong>Quiz URL (QR):</strong> ${n.quiz_url}</div>
      <div><strong>Remote Visitor URL(s):</strong> ${(n.visitor_urls || []).join(" , ") || "--"}</div>
    `;
  } catch (err) {
    appendLog(`Network check failed: ${err.message}`, "warn");
  }
}

async function refreshChecklist(chargerPlugged) {
  let powerInfo = null;
  if (window.kioskBridge) {
    try {
      const data = await window.kioskBridge.getStartupChecklist();
      powerInfo = data.power_plan;
    } catch (_) {}
  }
  const items = [
    {
      label: chargerPlugged === false ? "Plug in laptop charger!" : "Charger plugged in",
      cls: chargerPlugged === false ? "warn" : "done",
    },
    {
      label:
        powerInfo && powerInfo.high_performance === true
          ? "High performance power plan active"
          : "Set High performance power plan",
      cls: powerInfo && powerInfo.high_performance === true ? "done" : "warn",
    },
    { label: "Windows Update paused for exhibition", cls: "" },
    { label: "Windows Focus Assist ON", cls: "" },
  ];
  $("startupChecklist").innerHTML = items
    .map((it) => `<li class="${it.cls}">${it.label}</li>`)
    .join("");
}

async function refreshCalibration() {
  try {
    const data = await api("/api/calibration/status");
    const rows = Object.entries(data.cameras).map(([cid, info]) => {
      const err = info.errors || {};
      const intTxt = info.has_intrinsics ? `OK (${err.intrinsics_rms_px ?? "?"} px)` : "Missing";
      const ttTxt = info.has_turntable
        ? `OK (sign ${err.rotation_sign ?? info.rotation_sign ?? "?"}, ${err.turntable_radial_std_mm ?? "?"} mm)`
        : "Missing";
      const lasTxt = info.has_laser ? `OK (${err.laser_rms_mm ?? "?"} mm)` : "Missing";
      return `
        <div class="calib-row">
          <strong>Cam ${cid} (${info.name}, ${info.board_face})</strong>
          <span>Intrinsics: ${intTxt} | Turntable: ${ttTxt} | Laser: ${lasTxt}</span>
        </div>`;
    });
    $("calibStatusTable").innerHTML = rows.join("");
  } catch (err) {
    appendLog(`Calibration status error: ${err.message}`, "warn");
  }
}

async function refreshResults() {
  try {
    const data = await api("/api/results");
    const list = $("resultsList");
    const sel = $("procScanSelect");
    const prevVal = sel.value;
    sel.innerHTML = "";

    if (!data.results.length) {
      list.textContent = "No scans saved in scans/ yet.";
      return;
    }

    list.innerHTML = "";
    data.results.forEach((r) => {
      const opt = document.createElement("option");
      opt.value = r.name;
      opt.textContent = r.name;
      sel.appendChild(opt);

      const sz = r.final_size_mm ? r.final_size_mm.join(" x ") + " mm" : "Not merged yet";
      const row = document.createElement("div");
      row.className = "result-item";
      row.innerHTML = `
        <div>
          <strong>${r.name}</strong>
          <div class="muted">Size: ${sz} | ${r.ai_used ? "AI + Laser" : r.has_final ? "Laser-only" : "Raw"} ${
        r.fit_error_mm != null ? `| Fit: ${r.fit_error_mm} mm` : ""
      }</div>
        </div>
        <button class="btn btn-primary btn-sm">Show on Visitor</button>
      `;
      row.querySelector("button").onclick = async () => {
        await api(`/api/visitor/show/${encodeURIComponent(r.name)}`, { method: "POST" });
        appendLog(`Showing '${r.name}' on Visitor screen.`);
      };
      list.appendChild(row);
    });

    if (prevVal && [...sel.options].some((o) => o.value === prevVal)) {
      sel.value = prevVal;
    }
  } catch (err) {
    appendLog(`Failed to load results: ${err.message}`, "warn");
  }
}

function grabThumbnails() {
  const ts = Date.now();
  [1, 2, 3].forEach((cid) => {
    $(`thumb${cid}`).src = `/api/camera/${cid}/snapshot?t=${ts}`;
  });
}

function selectedScan() {
  return $("procScanSelect").value || $("scanNameInput").value.trim();
}

function openPinModal() {
  $("pinInput").value = "";
  $("pinError").textContent = "";
  $("pinModal").classList.remove("hidden");
  $("pinInput").focus();
}

function closePinModal() {
  $("pinModal").classList.add("hidden");
}

function wireEvents() {
  $("demoToggle").onchange = async (e) => {
    await api(`/api/demo?enabled=${e.target.checked}`, { method: "POST" });
    refreshHealth();
    refreshNetwork();
  };

  $("btnRefreshAll").onclick = () => {
    refreshHealth();
    refreshNetwork();
    refreshCalibration();
    refreshResults();
  };

  $("btnCheckNetwork").onclick = refreshNetwork;
  $("btnCaptureThumbs").onclick = grabThumbnails;

  $("btnStartScan").onclick = async () => {
    try {
      const res = await api("/api/scan/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: $("scanNameInput").value.trim() || null,
          quick: $("scanModeSelect").value === "quick",
          capture_dark: $("darkFramesCheck").checked,
          demo: $("demoToggle").checked,
        }),
      });
      appendLog(`Started scan '${res.scan_name}' (demo=${res.demo}).`);
    } catch (err) {
      appendLog(err.message, "error");
    }
  };

  $("btnPauseScan").onclick = () => api("/api/scan/pause", { method: "POST" }).catch((e) => appendLog(e.message, "error"));
  $("btnStopScan").onclick = () => api("/api/scan/stop", { method: "POST" }).catch((e) => appendLog(e.message, "error"));

  $("btnLightsOn").onclick = () => api("/api/hardware/lights", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: true }) });
  $("btnLightsOff").onclick = () => api("/api/hardware/lights", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: false }) });

  [1, 2, 3].forEach((cid) => {
    $(`btnLaser${cid}`).onclick = async () => {
      laserStates[cid] = !laserStates[cid];
      await api("/api/hardware/laser", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: cid, on: laserStates[cid] }),
      });
    };
  });
  $("btnLasersOff").onclick = () => {
    laserStates = { 1: false, 2: false, 3: false };
    return api("/api/hardware/laser", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: 0, on: false }) });
  };
  $("btnStep2").onclick = () => api("/api/hardware/step", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deg: 2 }) });
  $("btnStep45").onclick = () => api("/api/hardware/step", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deg: 45 }) });
  $("btnZero").onclick = () => api("/api/hardware/zero", { method: "POST" });
  $("btnRelease").onclick = () => api("/api/hardware/release", { method: "POST" });

  // Calibration Wizard
  $("btnCalibIntCap").onclick = async () => {
    const cid = $("calibCamSelect").value;
    try {
      const r = await api(`/api/calibration/${cid}/intrinsics/capture`, { method: "POST" });
      appendLog(
        r.detected
          ? `Cam ${cid} board detected (${r.count} photos captured).`
          : `Cam ${cid} checkerboard NOT detected—hold flatter and better lit.`,
        r.detected ? "info" : "warn"
      );
    } catch (e) {
      appendLog(e.message, "error");
    }
  };
  $("btnCalibIntSolve").onclick = async () => {
    const cid = $("calibCamSelect").value;
    try {
      await api(`/api/calibration/${cid}/intrinsics/solve`, { method: "POST" });
      refreshCalibration();
    } catch (e) {
      appendLog(e.message, "error");
    }
  };
  $("btnCalibTurntable").onclick = async () => {
    const cid = $("calibCamSelect").value;
    try {
      await api(`/api/calibration/${cid}/turntable`, { method: "POST" });
      appendLog(`Started 15° turntable sweep for Cam ${cid}...`);
      setTimeout(refreshCalibration, 6000);
    } catch (e) {
      appendLog(e.message, "error");
    }
  };
  $("btnCalibLaserCap").onclick = async () => {
    const cid = $("calibCamSelect").value;
    try {
      const r = await api(`/api/calibration/${cid}/laser/capture_pose`, { method: "POST" });
      appendLog(`Cam ${cid} laser pose captured (${r.poses} poses stored).`);
    } catch (e) {
      appendLog(e.message, "error");
    }
  };
  $("btnCalibLaserSolve").onclick = async () => {
    const cid = $("calibCamSelect").value;
    try {
      await api(`/api/calibration/${cid}/laser/solve`, { method: "POST" });
      refreshCalibration();
    } catch (e) {
      appendLog(e.message, "error");
    }
  };

  // Processing pipeline
  const runProc = (step) => async () => {
    const scan = selectedScan();
    if (!scan) return appendLog("Select or enter a scan name first.", "warn");
    try {
      await api(`/api/process/${encodeURIComponent(scan)}/${step}`, { method: "POST" });
    } catch (e) {
      appendLog(e.message, "error");
    }
  };

  $("btnProcMask").onclick = runProc("mask");
  $("btnProcLaser").onclick = runProc("laser");
  $("btnProcKeyframes").onclick = runProc("keyframes");
  $("btnProcAI").onclick = runProc("ai");
  $("btnProcLaserOnly").onclick = runProc("merge?laser_only=true");

  $("btnImportAi").onclick = async () => {
    const scan = selectedScan();
    const file = $("importAiFile").files[0];
    if (!scan || !file) return appendLog("Choose both a scan and an AI mesh file.", "warn");
    const fd = new FormData();
    fd.append("file", file);
    try {
      await api(`/api/process/${encodeURIComponent(scan)}/import-ai`, { method: "POST", body: fd });
      appendLog(`Imported ${file.name} and started merge...`);
    } catch (e) {
      appendLog(e.message, "error");
    }
  };

  $("btnVisitorIdle").onclick = () => api("/api/visitor/idle", { method: "POST" });
  $("btnClearLog").onclick = () => {
    $("logBox").innerHTML = "";
  };

  // Kiosk & PIN modal
  $("btnReopenVisitor").onclick = () => {
    if (window.kioskBridge) window.kioskBridge.reopenVisitorWindow();
    else window.open("/visitor/", "_blank");
  };
  $("btnOpenPinModal").onclick = openPinModal;
  $("btnPinCancel").onclick = closePinModal;
  $("btnPinConfirm").onclick = async () => {
    const pin = $("pinInput").value.trim();
    if (!window.kioskBridge) {
      $("pinError").textContent = "Exit PIN only applies inside Electron kiosk mode.";
      return;
    }
    const res = await window.kioskBridge.verifyAndExit(pin);
    if (!res.ok) $("pinError").textContent = res.error || "Wrong PIN";
  };

  if (window.kioskBridge) {
    window.kioskBridge.onPromptExitPin(openPinModal);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  wireEvents();
  connectWebSocket();
  refreshHealth();
  refreshNetwork();
  refreshCalibration();
  refreshResults();
  setInterval(refreshHealth, 5000);
});
