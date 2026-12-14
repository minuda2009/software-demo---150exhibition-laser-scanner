/*
 * frontend/visitor/visitor.js
 *
 * What it does:
 *   Visitor display (local Three.js, no CDN), driven by the backend WebSocket.
 *     - Live point cloud: every point the cameras triangulate appears as a dot
 *       that pops in, coloured by the camera that saw it. The object slowly
 *       spins and the view zooms to fit as it grows. A laser sheet sweeps round
 *       the object in step with the turntable.
 *     - Idle: an attract loop builds a sample mug dot by dot, plus the quiz QR
 *       code and live leaderboard.
 *     - Result: three views side by side (laser only / AI only / combined).
 */

import * as THREE from "three";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const SCALE = 0.01; // 100 mm = 1 scene unit
const MAX_POINTS = 160000;
const $ = (id) => document.getElementById(id);

// Camera colours (sRGB 0..1). Same on every screen: top blue, side green, bottom orange.
const CAM_RGB = {
  1: [0.231, 0.424, 1.0],   // #3B6CFF
  2: [0.071, 0.722, 0.525], // #12B886
  3: [1.0, 0.541, 0.122],   // #FF8A1F
};
const HOT_RGB = [1.0, 0.239, 0.431]; // #FF3D6E, new dots flash this colour

// ============================================================================
// Renderer
// ============================================================================
const canvas = $("sceneCanvas");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.05, 60);
scene.add(new THREE.AmbientLight(0xffffff, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(2, 4, 3);
scene.add(sun);

// Everything that spins for display lives in `spin`.
const spin = new THREE.Group();
scene.add(spin);

// ---------- Turntable: soft disc, rim ring and degree ticks ----------
const PLATE_R = 1.25;
const plate = new THREE.Mesh(
  new THREE.CircleGeometry(PLATE_R, 96),
  new THREE.MeshBasicMaterial({ color: 0x9fb4ff, transparent: true, opacity: 0.16, depthWrite: false })
);
plate.rotation.x = -Math.PI / 2;
spin.add(plate);

const rim = new THREE.Mesh(
  new THREE.RingGeometry(PLATE_R - 0.018, PLATE_R, 128),
  new THREE.MeshBasicMaterial({ color: 0x6d83f2, transparent: true, opacity: 0.55, side: THREE.DoubleSide })
);
rim.rotation.x = -Math.PI / 2;
spin.add(rim);

{
  const tickPos = [];
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    const r0 = PLATE_R - (i % 6 === 0 ? 0.12 : 0.06);
    tickPos.push(Math.cos(a) * r0, 0.001, Math.sin(a) * r0, Math.cos(a) * (PLATE_R - 0.02), 0.001, Math.sin(a) * (PLATE_R - 0.02));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(tickPos, 3));
  spin.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x6d83f2, transparent: true, opacity: 0.45 })));
}

// ---------- Laser sheet: sweeps round the object as the plate turns ----------
const laserGroup = new THREE.Group();
spin.add(laserGroup);
const laserSheet = new THREE.Mesh(
  new THREE.PlaneGeometry(PLATE_R, 1.6),
  new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: { uOn: { value: 0 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      varying vec2 vUv; uniform float uOn;
      void main(){
        float edge = smoothstep(0.0, 0.25, vUv.y) * (1.0 - smoothstep(0.8, 1.0, vUv.y));
        float fade = mix(0.35, 1.0, vUv.x);
        gl_FragColor = vec4(1.0, 0.24, 0.43, 0.28 * edge * fade * uOn);
      }`,
  })
);
laserSheet.position.set(PLATE_R / 2, 0.8, 0);
laserGroup.add(laserSheet);
const laserEdge = new THREE.Mesh(
  new THREE.BoxGeometry(0.008, 1.6, 0.008),
  new THREE.MeshBasicMaterial({ color: 0xff3d6e, transparent: true, opacity: 0 })
);
laserEdge.position.set(0.0, 0.8, 0);
laserGroup.add(laserEdge);

// ---------- Point cloud: round beads that pop in, coloured by camera ----------
const positions = new Float32Array(MAX_POINTS * 3);
const colors = new Float32Array(MAX_POINTS * 3);
const born = new Float32Array(MAX_POINTS);
const cloudGeo = new THREE.BufferGeometry();
cloudGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
cloudGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
cloudGeo.setAttribute("born", new THREE.BufferAttribute(born, 1));
cloudGeo.setDrawRange(0, 0);
cloudGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10);

const cloudMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: true,
  uniforms: {
    uTime: { value: 0 },
    uSize: { value: 26 },
    uFade: { value: 1 },
    uObj: { value: 1 },
    uHot: { value: new THREE.Vector3(...HOT_RGB) },
  },
  vertexShader: `
    attribute vec3 color; attribute float born;
    uniform float uTime; uniform float uSize; uniform float uObj;
    varying vec3 vColor; varying float vHeat;
    void main(){
      float age = max(uTime - born, 0.0);
      vHeat = exp(-age * 3.0);
      float pop = 1.0 + 1.8 * exp(-age * 7.0);
      vColor = color;
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      gl_PointSize = uSize * uObj * pop / -mv.z;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `
    uniform vec3 uHot; uniform float uFade;
    varying vec3 vColor; varying float vHeat;
    void main(){
      vec2 p = gl_PointCoord * 2.0 - 1.0;
      float r2 = dot(p, p);
      if (r2 > 1.0) discard;
      vec3 c = mix(vColor, uHot, vHeat);
      // bead shading: bright centre, slightly deeper edge
      c = mix(c * 0.78, min(c * 1.25 + 0.08, 1.0), 1.0 - r2);
      float a = (1.0 - smoothstep(0.75, 1.0, r2)) * uFade;
      gl_FragColor = vec4(c, a);
    }`,
});
const cloud = new THREE.Points(cloudGeo, cloudMat);
cloud.frustumCulled = false;
spin.add(cloud);

let pointCount = 0;
const camCounts = { 1: 0, 2: 0, 3: 0 };
let maxR = 0.5; // scene units, for auto-framing
let maxY = 0.5;
let minY = 0;

function resetCloud() {
  pointCount = 0;
  cloudGeo.setDrawRange(0, 0);
  camCounts[1] = camCounts[2] = camCounts[3] = 0;
  maxR = 0.5; maxY = 0.5; minY = 0;
  updateCounts();
}

function guessCam(zMm) {
  // Demo data has no camera id: top faces -> top camera, base -> bottom camera.
  if (zMm < 1.5) return 3;
  if (zMm > maxY / SCALE - 1.5) return 1;
  return 2;
}

function addPoints(points, camId) {
  if (!Array.isArray(points)) return;
  const t = clock.getElapsedTime();
  const n = points.length;
  for (let i = 0; i < n && pointCount < MAX_POINTS; i++) {
    const p = points[i];
    const k = pointCount * 3;
    // scanner (X, Y, Z-up, mm) -> scene (X, Y-up, -Y)
    const x = p[0] * SCALE, y = p[2] * SCALE, z = -p[1] * SCALE;
    positions[k] = x; positions[k + 1] = y; positions[k + 2] = z;
    if (y > maxY) maxY = y;
    if (y < minY) minY = y;
    const r = Math.hypot(x, z);
    if (r > maxR) maxR = r;
    const cid = camId || guessCam(p[2]);
    const rgb = CAM_RGB[cid] || CAM_RGB[2];
    colors[k] = rgb[0]; colors[k + 1] = rgb[1]; colors[k + 2] = rgb[2];
    // stagger arrivals inside one batch so a batch ripples in, not blinks in
    born[pointCount] = t + (i / n) * 0.35;
    camCounts[cid] = (camCounts[cid] || 0) + 1;
    pointCount++;
  }
  cloudGeo.attributes.position.needsUpdate = true;
  cloudGeo.attributes.color.needsUpdate = true;
  cloudGeo.attributes.born.needsUpdate = true;
  cloudGeo.setDrawRange(0, pointCount);
  updateCounts();
}

let countsDirty = false;
function updateCounts() { countsDirty = true; }
function flushCounts() {
  if (!countsDirty) return;
  countsDirty = false;
  setStat("pointsPill", "Points", pointCount.toLocaleString());
  [1, 2, 3].forEach((c) => ($(`camCount${c}`).textContent = camCounts[c].toLocaleString()));
}

// ============================================================================
// Idle attract loop: a mug built dot by dot, the way a real scan builds it
// ============================================================================
function makeSampleMug() {
  const pts = [];
  const R = 40, Rin = 36, H = 92;
  const rnd = (a, b) => a + Math.random() * (b - a);
  // outer wall (side camera), inner wall (top camera looks in), base (bottom camera), rim (top)
  for (let i = 0; i < 9000; i++) { const a = rnd(0, 6.283); const z = rnd(0, H); pts.push({ a, p: [R * Math.cos(a), R * Math.sin(a), z], c: 2 }); }
  for (let i = 0; i < 3500; i++) { const a = rnd(0, 6.283); const z = rnd(H * 0.35, H); pts.push({ a, p: [Rin * Math.cos(a), Rin * Math.sin(a), z], c: 1 }); }
  for (let i = 0; i < 1200; i++) { const a = rnd(0, 6.283); const r = rnd(Rin, R); pts.push({ a, p: [r * Math.cos(a), r * Math.sin(a), H], c: 1 }); }
  for (let i = 0; i < 2600; i++) { const a = rnd(0, 6.283); const r = Math.sqrt(Math.random()) * R; pts.push({ a, p: [r * Math.cos(a), r * Math.sin(a), 0.5], c: 3 }); }
  // handle: half torus on the +X side
  for (let i = 0; i < 2600; i++) {
    const u = rnd(-Math.PI / 2, Math.PI / 2), v = rnd(0, 6.283);
    const rr = 26 + 6 * Math.cos(v);
    const x = R - 4 + rr * Math.cos(u), z = H / 2 + rr * Math.sin(u), y = 6 * Math.sin(v);
    pts.push({ a: Math.atan2(y, x), p: [x, y, z], c: x > R + 22 ? 2 : (z > H / 2 ? 1 : 2) });
  }
  pts.forEach((q) => (q.a = (q.a + Math.PI * 2) % (Math.PI * 2)));
  pts.sort((m, n) => m.a - n.a);
  return pts;
}
const SAMPLE = makeSampleMug();
const attract = { t0: 0, idx: 0, phase: "build" };
const ATTRACT_BUILD_S = 11, ATTRACT_HOLD_S = 4, ATTRACT_FADE_S = 1.2;

function restartAttract() {
  resetCloud();
  cloudMat.uniforms.uFade.value = 1;
  attract.t0 = clock.getElapsedTime();
  attract.idx = 0;
  attract.phase = "build";
}

function tickAttract(t) {
  const e = t - attract.t0;
  if (attract.phase === "build") {
    const sweep = Math.min(e / ATTRACT_BUILD_S, 1) * Math.PI * 2;
    laserGroup.rotation.y = -sweep;
    setLaser(1);
    const batch = [];
    const byCam = { 1: [], 2: [], 3: [] };
    while (attract.idx < SAMPLE.length && SAMPLE[attract.idx].a <= sweep) {
      const q = SAMPLE[attract.idx++];
      byCam[q.c].push(q.p);
    }
    [1, 2, 3].forEach((c) => byCam[c].length && addPoints(byCam[c], c));
    if (attract.idx >= SAMPLE.length) { attract.phase = "hold"; attract.t0 = t; setLaser(0); }
    void batch;
  } else if (attract.phase === "hold") {
    if (e > ATTRACT_HOLD_S) { attract.phase = "fade"; attract.t0 = t; }
  } else if (attract.phase === "fade") {
    cloudMat.uniforms.uFade.value = Math.max(0, 1 - e / ATTRACT_FADE_S);
    if (e > ATTRACT_FADE_S) restartAttract();
  }
}

// ============================================================================
// Result: three viewports side by side
// ============================================================================
const resultScenes = [0, 1, 2].map(() => {
  const s = new THREE.Scene();
  s.add(new THREE.AmbientLight(0xffffff, 1.2));
  const d1 = new THREE.DirectionalLight(0xffffff, 2.0);
  d1.position.set(3, 4, 4);
  s.add(d1);
  const d2 = new THREE.DirectionalLight(0xc9d4ff, 0.8);
  d2.position.set(-3, -1, -3);
  s.add(d2);
  return s;
});
const resultCamera = new THREE.PerspectiveCamera(36, 1, 0.05, 30);
resultCamera.position.set(0, 0.6, 2.1);
resultCamera.lookAt(0, 0, 0);
const resultGroups = resultScenes.map((s) => { const g = new THREE.Group(); s.add(g); return g; });

const plyLoader = new PLYLoader();
const stlLoader = new STLLoader();

function clearGroup(group) {
  while (group.children.length > 0) {
    const child = group.children.pop();
    if (child.geometry) child.geometry.dispose();
    if (child.material) child.material.dispose();
  }
}

function centerAndScaleToDisplay(obj, target = 1.1) {
  const box = new THREE.Box3().setFromObject(obj);
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);
  // Scale first, then move the scaled centre to the origin (the offset must be scaled too).
  const k = target / Math.max(size.x, size.y, size.z, 1e-5);
  obj.scale.multiplyScalar(k);
  obj.position.copy(center).multiplyScalar(-k);
}

function loadScanResultModels(scanName, summary) {
  resultGroups.forEach(clearGroup);
  const base = `/scans/${encodeURIComponent(scanName)}`;

  plyLoader.load(`${base}/laser_all.ply?t=${Date.now()}`, (geo) => {
    geo.rotateX(-Math.PI / 2);
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 0.013,
      vertexColors: geo.hasAttribute("color"),
      color: geo.hasAttribute("color") ? 0xffffff : 0x3b6cff,
    }));
    centerAndScaleToDisplay(pts, 1.05);
    resultGroups[0].add(pts);
  }, undefined, () => {});

  plyLoader.load(`${base}/ai_only.ply?t=${Date.now()}`, (geo) => {
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x9b7bff, roughness: 0.5 }));
    centerAndScaleToDisplay(mesh, 1.15);
    resultGroups[1].add(mesh);
  }, undefined, () => {});

  stlLoader.load(`${base}/final.stl?t=${Date.now()}`, (geo) => {
    geo.rotateX(-Math.PI / 2);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x12b886, roughness: 0.35, metalness: 0.05 }));
    centerAndScaleToDisplay(mesh, 1.05);
    resultGroups[2].add(mesh);
  }, undefined, () => {});

  $("resultTitle").textContent = `Measured size of ${scanName}`;
  const dims = (summary && summary.final_size_mm) || (summary && summary.laser_size_mm);
  $("resultDims").textContent = dims ? `${dims[0]} × ${dims[1]} × ${dims[2]} mm` : "Size not measured yet";
  if (summary && summary.low_confidence) {
    $("resultBadge").textContent = "Showing the laser scan";
    $("aiColDesc").textContent = "The AI shape didn't match the laser well enough, so the laser scan is shown instead.";
    $("statusText").textContent = "Showing the laser scan";
  } else if (summary && summary.ai_used === false) {
    $("resultBadge").textContent = "Laser-only model ready";
    $("aiColDesc").textContent = "AI was skipped this time (offline or busy). The laser model is shown on the right.";
  } else {
    $("resultBadge").textContent = "True-size model ready";
    if (summary && summary.ai_only_size_mm) {
      const a = summary.ai_only_size_mm;
      $("aiColDesc").textContent = `A complete shape, but AI guessed the size: about ${a[0]} × ${a[1]} × ${a[2]} mm.`;
    } else {
      $("aiColDesc").textContent = "A complete shape from photos, but the size is a guess.";
    }
  }
}

// ============================================================================
// State
// ============================================================================
let currentMode = "idle";
let plateDeg = 0;

function setLaser(id) {
  const on = Number(id) > 0 ? 1 : 0;
  laserSheet.material.uniforms.uOn.value = on;
  laserEdge.material.opacity = on ? 0.9 : 0;
  $("liveDot").classList.toggle("active", on === 1 || currentMode === "scanning");
}

function setMode(mode, resultSummary = null, scanName = null) {
  const prev = currentMode;
  currentMode = mode || "idle";
  document.body.className = `mode-${currentMode}`;
  $("idleOverlay").classList.toggle("hidden", currentMode !== "idle");
  $("resultOverlay").classList.toggle("hidden", currentMode !== "result");
  $("liveDot").classList.toggle("active", currentMode === "scanning");

  if (currentMode === "idle" && prev !== "idle") restartAttract();
  if (currentMode === "scanning" && prev !== "scanning") { resetCloud(); cloudMat.uniforms.uFade.value = 1; }
  if (currentMode === "processing" && prev === "idle") { resetCloud(); cloudMat.uniforms.uFade.value = 1; }
  if (currentMode !== "idle") setLaser(0);
  if (currentMode === "result" && scanName) loadScanResultModels(scanName, resultSummary);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setStat(id, label, value) {
  $(id).innerHTML = `<span class="stat-label">${label}</span><span class="stat-value">${value}</span>`;
}

function setProgress(percent) {
  const pc = Math.max(0, Math.min(100, Math.round(percent)));
  setStat("progressPill", "Progress", `${pc}%`);
  $("scanProgressFill").style.width = `${pc}%`;
}

function setAngle(deg) {
  plateDeg = ((Number(deg) || 0) % 360 + 360) % 360;
  setStat("anglePill", "Plate", `${Math.round(plateDeg)}°`);
  // Points are in the object's frame, so the fixed laser appears to sweep backwards round it.
  if (currentMode !== "idle") laserGroup.rotation.y = -THREE.MathUtils.degToRad(plateDeg);
}

function updateLeaderboard(rows) {
  const el = $("leaderboardList");
  if (!rows || !rows.length) {
    el.innerHTML = '<div class="empty-msg">No scores yet. Be the first to get 8 out of 8!</div>';
    return;
  }
  el.innerHTML = rows.slice(0, 5).map((r, i) => `
      <div class="lb-row ${r.free_print_winner ? "winner" : ""}">
        <span class="lb-rank">${i + 1}</span>
        <span class="lb-name">${escapeHtml(r.nickname)}${r.free_print_winner ? '<span class="win-tag">Print unlocked</span>' : ""}</span>
        <strong>${r.score}/${r.total}</strong>
      </div>`).join("");
}

function connectWebSocket() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onclose = () => setTimeout(connectWebSocket, 1500);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state_snapshot") {
      const st = msg.state || {};
      setAngle(st.angle_deg || 0);
      $("statusText").textContent = st.status_text || "Ready";
      setMode(st.mode, st.active_result, st.current_scan);
      setLaser(st.active_laser || 0);
      updateLeaderboard(msg.leaderboard);
    } else if (msg.type === "state") {
      if (msg.status_text) $("statusText").textContent = msg.status_text;
      setMode(msg.mode || currentMode, msg.active_result, msg.current_scan);
    } else if (msg.type === "angle") {
      setAngle(msg.angle_deg);
    } else if (msg.type === "laser") {
      if (currentMode !== "idle") setLaser(msg.active_laser || 0);
    } else if (msg.type === "points") {
      if (currentMode === "idle") setMode("scanning");
      addPoints(msg.points, Number(msg.cam_id) || 0);
    } else if (msg.type === "progress") {
      $("statusText").textContent = msg.message || $("statusText").textContent;
      setProgress(msg.percent || 0);
    } else if (msg.type === "result_ready") {
      const res = msg.result || {};
      $("statusText").textContent = res.low_confidence ? "Showing the laser scan" : "Scan complete";
      setProgress(100);
      setMode("result", res, res.scan_name);
    } else if (msg.type === "quiz_leaderboard") {
      updateLeaderboard(msg.leaderboard);
    }
  };
}

async function loadNetworkInfo() {
  try {
    const resp = await fetch("/api/network");
    const data = await resp.json();
    if (data.quiz_url) $("quizUrlText").textContent = data.quiz_url;
  } catch (_) {}
}

// ============================================================================
// Render loop
// ============================================================================
const clock = new THREE.Clock();
const camTarget = new THREE.Vector3(0, 0.4, 0);
let camDist = 3.2;

function handleResize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  cloudMat.uniforms.uSize.value = 0.0115 * h * renderer.getPixelRatio();
}
window.addEventListener("resize", handleResize);
handleResize();

function frameCamera(dt) {
  // Fit the plate and whatever has been scanned so far, smoothly.
  // Frame the object, not the whole plate, so small things fill the screen.
  const radius = Math.max(0.42, maxR * 1.45, (maxY - minY) * 0.78);
  // Idle shares the screen with text, so the sample object sits further back.
  const room = currentMode === "idle" ? 2.0 : 1.05;
  const wantDist = radius / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * room;
  camDist += (wantDist - camDist) * Math.min(1, dt * 1.5);
  cloudMat.uniforms.uObj.value = Math.min(2.2, Math.max(0.8, camDist / (currentMode === "idle" ? 3.6 : 2.2)));
  const wantY = (minY + maxY) * 0.42;
  camTarget.y += (wantY - camTarget.y) * Math.min(1, dt * 1.5);
  const elev = 0.42;
  camera.position.set(0, camTarget.y + Math.sin(elev) * camDist, Math.cos(elev) * camDist);
  camera.lookAt(camTarget);
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.1);
  const t = clock.getElapsedTime();
  cloudMat.uniforms.uTime.value = t;
  flushCounts();

  const w = window.innerWidth, h = window.innerHeight;

  if (currentMode === "result") {
    const gap = Math.round(w * 0.025);
    const colW = Math.floor((w - gap * 4) / 3);
    const viewTop = Math.round(h * 0.27);
    const viewH = Math.max(200, h - viewTop - Math.round(h * 0.25));
    renderer.setScissorTest(true);
    renderer.clear();
    resultCamera.aspect = colW / viewH;
    resultCamera.updateProjectionMatrix();
    resultGroups.forEach((grp, i) => {
      grp.rotation.y += 0.008;
      const vx = gap + i * (colW + gap);
      const vy = h - viewTop - viewH;
      renderer.setViewport(vx, vy, colW, viewH);
      renderer.setScissor(vx, vy, colW, viewH);
      renderer.render(resultScenes[i], resultCamera);
    });
    renderer.setScissorTest(false);
    return;
  }

  if (currentMode === "idle") tickAttract(t);
  spin.rotation.y += dt * 0.32;
  // Laser sheet hugs the object: from the centre out past its edge, a bit taller than it.
  const lw = Math.max(maxR * 1.35, 0.35), lh = Math.max(maxY * 1.15, 0.35);
  laserSheet.scale.set(lw / PLATE_R, lh / 1.6, 1);
  laserSheet.position.set(lw / 2, lh / 2, 0);
  laserEdge.scale.set(1, lh / 1.6, 1);
  laserEdge.position.set(lw * 0.98, lh / 2, 0);
  frameCamera(dt);

  // Idle: panels on the right, so move the object into the free space on the left.
  if (currentMode === "idle") camera.setViewOffset(w, h, w * 0.2, h * 0.2, w, h);
  else camera.setViewOffset(w, h, w * 0.0, h * 0.04, w, h);

  renderer.setViewport(0, 0, w, h);
  renderer.render(scene, camera);
}

restartAttract();
setMode("idle");
connectWebSocket();
loadNetworkInfo();
requestAnimationFrame(animate);
