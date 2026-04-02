require('dotenv').config();
const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3099;
const AUTH_TOKEN = process.env.AUTH_TOKEN || 'claude-terminal-2026';

// CORS headers for all origins (Netlify support)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/health', (req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Rate limiting: track failed auth attempts by IP
const failedAttempts = new Map();
const MAX_FAILURES = 3;

// #81: /status endpoint
app.get('/status', (req, res) => {
  res.json({ clientCount: wss.clients.size, uptime: process.uptime(), status: 'running', port: PORT });
});

// #86: /sessions endpoint - list session log files
app.get('/sessions', (req, res) => {
  const sessDir = path.join(__dirname, 'sessions');
  if (!fs.existsSync(sessDir)) return res.json([]);
  const files = fs.readdirSync(sessDir).filter(f => f.endsWith('.log'));
  res.json(files);
});

// #86: /session/:filename - get session content for replay
app.get('/session/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(__dirname, 'sessions', filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Content-Type', 'text/plain');
  res.send(fs.readFileSync(filePath));
});

wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress;

  // Rate limiting check
  const attempts = failedAttempts.get(ip) || 0;
  if (attempts >= MAX_FAILURES) {
    console.log(`[BLOCKED] IP ${ip} exceeded max failed auth attempts`);
    ws.close(1008, 'Too many failed attempts');
    return;
  }

  // Auth check via query param
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');
  if (token !== AUTH_TOKEN) {
    failedAttempts.set(ip, attempts + 1);
    console.log(`[AUTH FAIL] IP ${ip} attempt ${attempts + 1}/${MAX_FAILURES}`);
    ws.send(JSON.stringify({ type: 'error', data: 'Unauthorized' }));
    ws.close();
    return;
  }

  // Reset failed attempts on success
  failedAttempts.delete(ip);
  console.log(`[+] Client connected from ${ip}`);

  // Spawn powershell via child_process
  const shell = spawn('powershell.exe', ['-NoLogo', '-NoProfile'], {
    cwd: process.env.USERPROFILE || process.env.HOME || 'C:\\',
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let alive = true;

  shell.stdout.on('data', d => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'output', data: d.toString() }));
  });
  shell.stderr.on('data', d => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'output', data: d.toString() }));
  });
  shell.on('exit', code => {
    alive = false;
    console.log(`[-] Shell exited with code ${code} for ${ip}`);
    try {
      ws.send(JSON.stringify({ type: 'exit', code }));
      ws.close();
    } catch (e) {}
  });

  ws.on('message', msg => {
    try {
      const m = JSON.parse(msg);
      if (m.type === 'input' && alive && shell.stdin.writable) shell.stdin.write(m.data);
    } catch (e) {
      // raw text fallback
      if (alive && shell.stdin.writable) shell.stdin.write(msg);
    }
  });

  ws.on('close', () => {
    alive = false;
    console.log(`[-] Client disconnected from ${ip}`);
    if (!shell.killed) shell.kill();
  });

  ws.on('error', err => {
    console.error(`[WS ERROR] ${ip}: ${err.message}`);
  });

  // Ping/pong keepalive every 30s
  const pingInterval = setInterval(() => {
    if (ws.readyState === 1) {
      ws.ping();
    } else {
      clearInterval(pingInterval);
    }
  }, 30000);

  ws.on('pong', () => { /* client alive */ });
});

server.listen(PORT, () => {
  console.log('Claude Web Terminal running on http://localhost:' + PORT);
  console.log('Auth token: ' + AUTH_TOKEN);
  console.log('Status: http://localhost:' + PORT + '/status');
  console.log('\nTo expose publicly: cloudflared tunnel --url http://localhost:' + PORT + '\n');
});
