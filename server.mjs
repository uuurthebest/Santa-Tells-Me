import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectPool, initialize, openStore, Problem } from './store.mjs';

const publicFiles = {
  '/assets/site.css': ['style.css','text/css'],
  '/assets/site.js': ['site.js','text/javascript'],
  '/assets/bow.png': ['bow.png','image/png'],
  '/assets/tree.png': ['tree.png','image/png'],
  '/assets/grain.svg': ['grain.svg','image/svg+xml'],
  '/assets/envelope.svg': ['envelope.svg','image/svg+xml'],
  '/assets/gift.svg': ['gift.svg','image/svg+xml']
};

async function json(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new Problem(415, 'Expected a form submission.');
  }
  let bytes = 0;
  const buffers = [];
  for await (const buffer of request) {
    bytes += buffer.length;
    if (bytes > 12000) throw new Problem(413, 'The form is too large.');
    buffers.push(buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(buffers));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new Problem(400, 'Invalid form submission.');
  }
}

export function handler(store, { origin, secure = false } = {}) {
  const files = Object.fromEntries(Object.entries(publicFiles).map(([url, [file,type]]) =>
    [url, [readFileSync(new URL('./public/' + file, import.meta.url)), type]]));
  const page = readFileSync(new URL('./public/index.html', import.meta.url));
  return async (request, response) => {
    const send = (status, body, type = 'application/json') => {
      response.writeHead(status, { 'Content-Type': type + (type.startsWith('image/') ? '' : '; charset=utf-8') });
      response.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    response.setHeader('Cache-Control','no-store');
    response.setHeader('Referrer-Policy','no-referrer');
    response.setHeader('X-Content-Type-Options','nosniff');
    response.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (secure) response.setHeader('Strict-Transport-Security','max-age=31536000');
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      const method = request.method;
      if (method === 'GET' && Object.hasOwn(files, path)) return send(200, ...files[path]);
      const route = /^\/e\/([a-f0-9]{24})(?:\/api\/([a-z]+))?$/.exec(path);
      if (method === 'GET' && (path === '/' || (route && !route[2]))) return send(200,page,'text/html');
      if (method === 'GET' && path === '/health') return send(200,{ok:true});
      if (method === 'POST') {
        const expected = origin ?? 'http://' + request.headers.host;
        if (request.headers['sec-fetch-site'] === 'cross-site' || request.headers.origin !== expected) {
          throw new Problem(403, 'Open the form on this site before submitting.');
        }
      }
      function issue(eventId, role, key) {
        response.setHeader('Set-Cookie', 'santa_' + role + '=' + key + '; Path=/e/' + eventId +
          '; Max-Age=2592000; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : ''));
      }
      if (method === 'POST' && path === '/api/invitation') return send(200,await store.invitation(await json(request)));
      if (method === 'POST' && path === '/api/events') {
        const {eventId, access, session} = await store.create(await json(request));
        issue(eventId,'manager',session);
        return send(201,{eventId,access});
      }
      if (!route?.[2]) throw new Problem(404,'Page not found.');
      const [,eventId,action] = route;
      const cookies = Object.fromEntries((request.headers.cookie ?? '').split(';').map(value => value.trim().split('=')));
      const bearer = /^Bearer ([\w-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
      const remembered = request.headers['x-santa-participant'] === '1' && action !== 'join'
        ? cookies.santa_participant_v2 : undefined;
      const keys = { manager: cookies.santa_manager, person: bearer ?? remembered };
      if (method === 'GET' && action === 'organizer') return send(200,await store.organizer(eventId,keys.manager));
      if (method === 'GET' && action === 'participant') return send(200,await store.participant(eventId,keys.person));
      if (method === 'GET' && action === 'state') return send(200,await store.read(eventId,keys));
      if (method === 'GET' && action === 'result') return send(200,await store.result(eventId,keys.person));
      if (method !== 'POST') throw new Problem(404,'Page not found.');
      const data = await json(request);
      if (action === 'access') {
        const {role,session} = await store.exchange(eventId,data);
        issue(eventId,role === 'person' ? 'participant_v2' : role,session);
        return send(200,role === 'person' ? {role,session} : {role});
      }
      if (action === 'join') {
        const {access,session} = await store.join(eventId,data,keys.person,keys.manager);
        issue(eventId,'participant_v2',session);
        return send(201,{access,session});
      }
      if (action === 'edit') return send(200,await store.edit(eventId,data,keys.person));
      if (action === 'reveal') return send(200,await store.result(eventId,keys.person,true));
      if (['close','remove','draw','settings'].includes(action)) return send(200,await store.manage(eventId,action,data,keys.manager));
      throw new Problem(404,'Page not found.');
    } catch (error) {
      if (!(error instanceof Problem)) console.error('Request failed:', error.code ?? error.name);
      if (!response.headersSent) send(error.status ?? 500,{error: error.status ? error.message : 'Try again in a moment.'});
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let pool;
  try {
    pool = connectPool(process.env.DATABASE_URL);
    await initialize(pool);
    const origin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).origin : undefined;
    const server = createServer({requestTimeout:15000}, handler(openStore(pool), {origin, secure: origin?.startsWith('https:')}));
    server.listen(Number(process.env.PORT ?? 4173), process.env.HOST ?? '127.0.0.1', () => {
      console.log('Santa Tells Me listening on port %s', server.address().port);
    });
  } catch (error) {
    console.error('Database setup failed (%s). Check DATABASE_URL, TLS and Supabase project status.', error.code ?? error.name);
    await pool?.end();
    process.exitCode = 1;
  }
}
