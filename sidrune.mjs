import http from 'node:http';
import https from 'node:https';
import { randomBytes, createHash } from 'node:crypto';
import { pipeline } from 'node:stream';

export const upstream = 'https://cn2.sidrune.ai';
export const eligible = (url, enabled) => url === upstream && enabled === true;
export const fingerprint = token => createHash('sha256').update(token).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function standalone(part) {
  if (!object(part) || Object.keys(part).length !== 1) return false;
  const f = part.functionResponse;
  return object(f) && typeof f.name === 'string' && f.name.trim() !== '' && object(f.response)
    && (f.id === undefined || typeof f.id === 'string')
    && (f.parts === undefined || Array.isArray(f.parts))
    && (f.willContinue === undefined || typeof f.willContinue === 'boolean')
    && (f.scheduling === undefined || ['SCHEDULING_UNSPECIFIED','SILENT','WHEN_IDLE','INTERRUPT'].includes(f.scheduling));
}

// Keep the wire bytes of all other fields, including large integers and signed parts.
export function normalize(raw) {
  const body = JSON.parse(raw);
  if (!Array.isArray(body?.contents)) return raw;
  const targets = new Set(body.contents.filter(c => c?.role === 'model' &&
    Array.isArray(c.parts) && c.parts.length && c.parts.every(standalone)));
  if (!targets.size) return raw;
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s,:"{}[\]]+/g;
  const next = () => tokens.exec(raw);
  const edits = [];
  function visit(value, token) {
    if (token[0] !== '{' && token[0] !== '[') return;
    const map = token[0] === '{';
    let i = 0;
    const keys = new Set();
    for (let t = next(); !['}',']'].includes(t[0]); t = next()) {
      const k = map ? JSON.parse(t[0]) : i++;
      if (keys.has(k)) throw Error('duplicate field');
      keys.add(k);
      const v = map ? next() : t;
      if (targets.has(value) && k === 'role') edits.push([v.index, tokens.lastIndex]);
      visit(value[k], v);
    }
  }
  try { visit(body, next()); } catch { return raw; }
  let pos = 0, result = '';
  for (const [start,end] of edits) {
    result += raw.slice(pos,start) + '"user"';
    pos = end;
  }
  return result + raw.slice(pos);
}

export async function listen(key) {
  const token = 'agy-local-' + randomBytes(32).toString('hex');
  let authority;
  const server = http.createServer({ maxHeaderSize: 16384 }, async (req,res) => {
    const reject = status => { res.writeHead(status, {connection:'close'}); res.end(); };
    if (req.headers.host !== authority || req.headers['x-goog-api-key'] !== token ||
        req.headers.origin || req.headers.authorization) return reject(403);
    if (req.method !== 'POST' ||
        !/^\/v1beta\/models\/gemini-[a-zA-Z0-9._-]+:(?:streamGenerateContent\?alt=sse|generateContent)$/.test(req.url))
      return reject(404);
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || req.headers['content-encoding'])
      return reject(415);
    let size = 0, chunks = [], data;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32*1024*1024) return reject(413);
        chunks.push(chunk);
      }
      data = Buffer.from(normalize(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
    } catch { return reject(400); }
    if (res.destroyed) return;
    const out = https.request(upstream + req.url, { method:'POST', headers:{
      'x-goog-api-key':key, 'content-type':'application/json', 'content-length':data.length,
      accept:req.url.endsWith('alt=sse') ? 'text/event-stream' : 'application/json'
    }}, reply => {
      const status = reply.statusCode;
      if (status >= 300 && status < 400) { reply.destroy(); return reject(502); }
      res.writeHead(status, {'content-type':reply.headers['content-type'] || 'application/json',
        'cache-control':'no-store', 'x-content-type-options':'nosniff'});
      pipeline(reply,res,() => {});
    });
    res.on('close', () => out.destroy());
    out.on('error', () => { if (!res.headersSent) reject(502); else res.destroy(); });
    out.setTimeout(300000, () => out.destroy());
    out.end(data);
  });
  server.maxConnections = 32;
  await new Promise((resolve,reject) => {
    server.once('error', reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  authority = '127.0.0.1:' + server.address().port;
  return { url:'http://' + authority, token, close() { server.close(); server.closeAllConnections(); } };
}
