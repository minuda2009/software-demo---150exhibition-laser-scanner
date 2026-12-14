import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parsePort(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

function parseHost(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  return net.isIP(s) || s === "localhost" ? s : fallback;
}

const LISTEN_HOST = parseHost(process.env.HOST, "0.0.0.0");
const parsedEnvPort = parsePort(process.env.PORT, 3000);
const LISTEN_PORT = parsedEnvPort === 8080 || parsedEnvPort === 8000 ? 3000 : parsedEnvPort;
const BACKEND_HOST = "127.0.0.1";
const PREFERRED_BACKEND_PORT = parsePort(process.env.TRISCAN_BACKEND_PORT, 8100);

const venvPython = path.join(__dirname, ".venv", "bin", "python");
const pythonBin = fs.existsSync(venvPython) ? venvPython : "python3";

let backendProc = null;
let backendPort = null;
let backendReady = false;
let shuttingDown = false;

process.on("uncaughtException", (err) => {
  console.error("[launcher] Uncaught exception:", err);
  cleanup();
  process.exit(1);
});

function findFreePort(preferredPort) {
  const safePreferred = parsePort(preferredPort, 8100);
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, BACKEND_HOST, () => {
        const addr = fallback.address();
        const port =
          addr && typeof addr === "object" && Number.isInteger(addr.port) && addr.port > 0
            ? addr.port
            : safePreferred + 1;
        fallback.close(() => resolve(port));
      });
    });
    probe.listen(safePreferred, BACKEND_HOST, () => {
      probe.close(() => resolve(safePreferred));
    });
  });
}

function pollBackendReady(port) {
  const sock = net.connect(port, BACKEND_HOST);
  sock.once("connect", () => {
    sock.destroy();
    backendReady = true;
  });
  sock.once("error", () => {
    sock.destroy();
    if (!shuttingDown) {
      setTimeout(() => pollBackendReady(port), 100);
    }
  });
}

function cleanup() {
  shuttingDown = true;
  if (backendProc && !backendProc.killed) {
    try {
      backendProc.kill("SIGTERM");
    } catch {}
  }
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
process.on("exit", cleanup);

function buildProxyHeaders(headers, port) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (lower === "x-forwarded-for" || lower === "x-real-ip" || lower === "forwarded") {
      continue;
    }
    out[k] = v;
  }
  out.host = `${BACKEND_HOST}:${port}`;
  return out;
}

function serveWarmupRoot(res) {
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="1;url=/operator/"><title>TriScan 3D Scanner</title></head><body style="background:#0b1120;color:#e2e8f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div>Starting TriScan 3D Scanner...</div></body></html>';
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function forwardHttp(req, res, bodyBuffer, attempt = 0) {
  if (!backendReady && (req.url === "/" || req.url === "") && (req.method === "GET" || req.method === "HEAD") && attempt >= 2) {
    serveWarmupRoot(res);
    return;
  }

  if (!backendPort) {
    if (attempt < 60) {
      setTimeout(() => forwardHttp(req, res, bodyBuffer, attempt + 1), 150);
      return;
    }
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "1" });
    }
    res.end("TriScan backend port not ready yet");
    return;
  }

  const targetPort = backendPort;
  const proxyReq = http.request(
    {
      hostname: BACKEND_HOST,
      port: targetPort,
      path: req.url,
      method: req.method,
      headers: buildProxyHeaders(req.headers, targetPort),
    },
    (proxyRes) => {
      backendReady = true;
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    }
  );

  proxyReq.on("error", (err) => {
    if (err.code === "ECONNREFUSED" && attempt < 60) {
      setTimeout(() => forwardHttp(req, res, bodyBuffer, attempt + 1), 150);
      return;
    }
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "1" });
    }
    res.end(`TriScan backend starting or unavailable: ${err.message}`);
  });

  if (bodyBuffer && bodyBuffer.length > 0) {
    proxyReq.write(bodyBuffer);
  }
  proxyReq.end();
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const bodyBuffer = chunks.length > 0 ? Buffer.concat(chunks) : null;
    forwardHttp(req, res, bodyBuffer, 0);
  });
});

server.on("upgrade", (req, socket, head) => {
  if (!backendPort) {
    socket.destroy();
    return;
  }
  const targetPort = backendPort;
  const upstream = net.connect(targetPort, BACKEND_HOST, () => {
    const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      const val = req.rawHeaders[i + 1];
      const lower = key.toLowerCase();
      if (lower === "x-forwarded-for" || lower === "x-real-ip" || lower === "forwarded") {
        continue;
      }
      if (lower === "host") {
        headerLines.push(`${key}: ${BACKEND_HOST}:${targetPort}`);
      } else {
        headerLines.push(`${key}: ${val}`);
      }
    }
    upstream.write(headerLines.join("\r\n") + "\r\n\r\n");
    if (head && head.length > 0) {
      upstream.write(head);
    }
    socket.pipe(upstream);
    upstream.pipe(socket);
  });

  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

server.on("error", (err) => {
  console.error("[launcher] HTTP proxy server error:", err);
  cleanup();
  process.exit(1);
});

server.listen(LISTEN_PORT, LISTEN_HOST, async () => {
  console.log(`[launcher] TriScan proxy listening on http://${LISTEN_HOST}:${LISTEN_PORT}`);
  try {
    backendPort = await findFreePort(PREFERRED_BACKEND_PORT);
    if (shuttingDown) return;

    backendProc = spawn(
      pythonBin,
      ["demo_launcher.py", "--host", BACKEND_HOST, "--port", String(backendPort)],
      {
        cwd: __dirname,
        env: {
          ...process.env,
          TRISCAN_BACKEND_HOST: BACKEND_HOST,
          TRISCAN_BACKEND_PORT: String(backendPort),
          PYTHONUNBUFFERED: "1",
        },
        stdio: "inherit",
      }
    );

    pollBackendReady(backendPort);

    backendProc.on("exit", (code, signal) => {
      if (!shuttingDown) {
        console.error(`[launcher] Python backend exited (code=${code}, signal=${signal})`);
        process.exit(code ?? 1);
      }
    });
  } catch (err) {
    console.error("[launcher] Failed to start Python backend:", err);
    cleanup();
    process.exit(1);
  }
});
