import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function send(response, status, body, type = 'application/json; charset=utf-8') {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  response.end(body);
}

const documents = new WeakMap();
async function handler(request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'POST' && url.pathname === '/documents/attachment') {
    let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 2 * 1024 * 1024) { send(response,413,'{}');return; } }
    let name;
    try { name = decodeURIComponent(request.headers['x-file-name'] || '').replaceAll('\\','/').split('/').pop().replace(/[\u0000-\u001f]/g,'').slice(0,180); } catch (_) { send(response,400,'{}');return; }
    if (!name || !/\.(txt|csv)$/i.test(name) || !size) { send(response,400,'{}');return; }
    const doc=documents.get(request.socket.server) || {};
    documents.set(request.socket.server,{...doc,attachmentName:name,attachmentBytes:size});
    send(response,200,JSON.stringify({name,size}));return;
  }
  if (url.pathname === '/documents/data') {
    if (request.method === 'POST') {
      const chunks = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > 12000) { send(response, 413, '{}'); return; } chunks.push(chunk); }
      try { const d=JSON.parse(Buffer.concat(chunks).toString()); documents.set(request.socket.server, {title:String(d.title || '').slice(0,120),description:String(d.description || '').slice(0,2000)}); }
      catch (_) { send(response,400,'{}'); return; }
    }
    send(response,200,JSON.stringify(documents.get(request.socket.server) || {title:'',description:''})); return;
  }
  if (url.pathname.startsWith('/documents/export.')) {
    const kind=url.pathname.split('.').pop();
    if (!['txt','csv','empty','broken','slow'].includes(kind)) { send(response,404,'{}'); return; }
    const doc=documents.get(request.socket.server) || {title:'Sprint planning',description:'Quarterly review'};
    const quote = value => '"' + String(value).replaceAll('"','""') + '"';
    const body=kind==='empty' ? '' : kind==='csv' ? 'title,description\n'+quote(doc.title)+','+quote(doc.description)+'\n' : doc.title+'\n'+doc.description+'\n';
    response.writeHead(200, {'content-type':kind==='csv'?'text/csv':'text/plain', 'content-disposition':`attachment; filename="document.${kind==='csv'?'csv':'txt'}"`, 'cache-control':'no-store', ...(kind==='broken'?{'content-length':'99999'}:{})});
    if (kind==='broken') { response.write('partial'); setTimeout(()=>response.destroy(),200); return; }
    if (kind==='slow') { response.write('pending'.repeat(2048)); setTimeout(()=>response.end(body),3000); return; }
    response.end(body);return;
  }
  if (request.method === 'POST' && url.pathname === '/api/login') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch (error) {
      send(response, 400, JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    if (body.username === 'demo' && body.password === 'demo123') {
      send(response, 200, JSON.stringify({ ok: true, name: 'Demo' }));
      return;
    }
    send(response, 401, JSON.stringify({ error: 'Invalid credentials' }));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/profile') {
    send(response, 200, JSON.stringify({ id: 1, name: 'Demo User' }));
    return;
  }
  const requested = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.normalize(path.join(root, requested));
  if (!filePath.startsWith(root)) {
    send(response, 403, JSON.stringify({ error: 'Forbidden' }));
    return;
  }
  try {
    const file = await readFile(filePath);
    send(response, 200, file, types[path.extname(filePath)] || 'application/octet-stream');
  } catch (error) {
    send(response, 404, JSON.stringify({ error: 'Not found' }));
  }
}

export function startDemo(port = 0) {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT || 4173);
  startDemo(port).then((demo) => {
    console.log(`Demo running at ${demo.url}`);
  });
}
