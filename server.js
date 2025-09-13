// Minimal static server + WebSocket (RFC6455) without external deps
// Usage: `node server.js` then open http://<your-ip>:3000

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const ROOT = __dirname; // serve from repo root

// --- Static file server ----------------------------------------------------
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

function serveFile(req, res){
  let urlPath = decodeURIComponent((req.url || '/'));
  if (urlPath === '/' || urlPath === '/viewer') urlPath = '/viewer.html';
  if (urlPath === '/controller') urlPath = '/index.html';

  // Prevent path traversal
  const safePath = path.normalize(path.join(ROOT, urlPath));
  if (!safePath.startsWith(ROOT)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(safePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
    const ext = path.extname(safePath).toLowerCase();
    const ctype = mime[ext] || 'application/octet-stream';
    res.writeHead(200, {'Content-Type': ctype});
    fs.createReadStream(safePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET') { res.writeHead(405); return res.end('Method Not Allowed'); }
  return serveFile(req, res);
});

// --- Tiny WebSocket implementation ----------------------------------------
const clients = new Set();

server.on('upgrade', (req, socket, head) => {
  if (!/websocket/i.test(req.headers['upgrade'])) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`
  ];
  socket.write(headers.join('\r\n') + '\r\n\r\n');
  if (head && head.length) socket.unshift(head);

  const client = { socket, buffer: Buffer.alloc(0), role: 'unknown', room: 'default' };
  clients.add(client);

  socket.on('data', (chunk) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    parseFrames(client);
  });
  socket.on('end', () => { clients.delete(client); });
  socket.on('close', () => { clients.delete(client); });
  socket.on('error', () => { clients.delete(client); });
});

function parseFrames(client){
  const buf = client.buffer;
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const b1 = buf[offset+1];
    const masked = (b1 & 0x80) !== 0;
    let len = (b1 & 0x7f);
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break; // incomplete
      len = buf.readUInt16BE(pos); pos += 2;
    } else if (len === 127) {
      // messages are small; we don't expect this, bail until full
      if (pos + 8 > buf.length) break;
      // Only read lower 32bits (safe for small messages)
      const high = buf.readUInt32BE(pos); const low = buf.readUInt32BE(pos+4); pos += 8;
      if (high !== 0) { // too big
        close(client, 1009); return;
      }
      len = low >>> 0;
    }
    if (!masked) { close(client, 1002); return; } // client->server must be masked
    if (pos + 4 > buf.length) break; // incomplete
    const mask = buf.slice(pos, pos+4); pos += 4;
    if (pos + len > buf.length) break; // incomplete
    const payload = buf.slice(pos, pos+len);
    // unmask
    for (let i=0;i<payload.length;i++) payload[i] ^= mask[i & 3];

    offset = pos + len;

    if (!fin) continue; // ignore fragmented for simplicity
    if (opcode === 0x8) { // close
      close(client, 1000); return;
    } else if (opcode === 0x9) { // ping
      // pong
      sendFrame(client.socket, payload, 0xA);
    } else if (opcode === 0x1) { // text
      handleText(client, payload.toString('utf8'));
    }
  }
  client.buffer = buf.slice(offset);
}

function close(client, code=1000){
  try { sendFrame(client.socket, Buffer.from([]), 0x8); } catch {}
  try { client.socket.end(); } catch {}
  clients.delete(client);
}

function sendFrame(sock, data, opcode=0x1){ // server->client frames are not masked
  if (!Buffer.isBuffer(data)) data = Buffer.from(String(data));
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 0x10000) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127;
    // write 64-bit length (we only support up to 2^32-1)
    header.writeUInt32BE(0, 2); header.writeUInt32BE(len, 6);
  }
  sock.write(Buffer.concat([header, data]));
}

function handleText(client, text){
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg && msg.type === 'join') {
    client.role = msg.role === 'controller' ? 'controller' : 'viewer';
    client.room = (msg.room && String(msg.room)) || 'default';
    return;
  }
  if (msg && msg.type === 'orient') {
    const room = (msg.room && String(msg.room)) || 'default';
    // forward to viewers in the same room
    const out = JSON.stringify({ type:'orient', room, beta: msg.beta, gamma: msg.gamma, alpha: msg.alpha, t: Date.now() });
    for (const c of clients) {
      if (c === client) continue;
      if (c.role !== 'viewer') continue;
      if (c.room !== room) continue;
      try { sendFrame(c.socket, out); } catch {}
    }
    return;
  }
  if (msg && msg.type === 'shoot') {
    const room = (msg.room && String(msg.room)) || 'default';
    // forward shoot event to viewers in the same room
    const out = JSON.stringify({ type:'shoot', room, t: Date.now() });
    for (const c of clients) {
      if (c === client) continue;
      if (c.role !== 'viewer') continue;
      if (c.room !== room) continue;
      try { sendFrame(c.socket, out); } catch {}
    }
    return;
  }
}

server.listen(PORT, '0.0.0.0', () => {
  const nets = require('os').networkInterfaces();
  const addrs = Object.values(nets).flat().filter(Boolean).filter(n => n.family === 'IPv4' && !n.internal).map(n => n.address);
  console.log(`Server on http://localhost:${PORT}`);
  for (const a of addrs) console.log(`       or http://${a}:${PORT}`);
  console.log('Controller: /index.html  Viewer: /viewer.html');
});
