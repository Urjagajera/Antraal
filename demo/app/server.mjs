// Campus Guestbook: the "student project" Antraal puts to sleep in the demo.
//
// Plain Node, no framework. Notes live in DynamoDB. A small file on the root disk
// records which instance first installed the app, so after a wake the page shows
// that the disk came back from the AMI while the instance itself is new.
//
// Env: PORT (default 80), TABLE_NAME, AWS_REGION, INSTALL_FILE.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MAX_BODY_BYTES = 4096;
const MAX_NAME = 40;
const MAX_MESSAGE = 280;

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Notes in DynamoDB: pk = "note", sk = "<createdAt>#<uuid>", so a Query gives newest first. */
export function dynamoStore(tableName, region) {
  let sdk;
  async function load() {
    if (!sdk) {
      const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
      const lib = await import('@aws-sdk/lib-dynamodb');
      sdk = { lib, doc: lib.DynamoDBDocumentClient.from(new DynamoDBClient({ region })) };
    }
    return sdk;
  }
  return {
    async list() {
      const { lib, doc } = await load();
      const res = await doc.send(
        new lib.QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': 'note' },
          ScanIndexForward: false,
          Limit: 50,
        }),
      );
      return res.Items ?? [];
    },
    async add(note) {
      const { lib, doc } = await load();
      await doc.send(
        new lib.PutCommand({ TableName: tableName, Item: { pk: 'note', sk: `${note.createdAt}#${randomUUID()}`, ...note } }),
      );
    },
  };
}

/** Instance ID and AZ from IMDSv2. Falls back to "local" when not on EC2. */
export async function instanceInfo() {
  const base = 'http://169.254.169.254/latest';
  try {
    const token = await fetch(`${base}/api/token`, {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '300' },
      signal: AbortSignal.timeout(1000),
    }).then((r) => r.text());
    const get = (path) =>
      fetch(`${base}/meta-data/${path}`, {
        headers: { 'X-aws-ec2-metadata-token': token },
        signal: AbortSignal.timeout(1000),
      }).then((r) => (r.ok ? r.text() : 'unknown'));
    return { instanceId: await get('instance-id'), az: await get('placement/availability-zone') };
  } catch {
    return { instanceId: 'local', az: 'local' };
  }
}

/** Written once by user data on first install; it survives sleep/wake inside the AMI. */
export async function installInfo(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export function renderPage({ notes, instance, install, startedAt }) {
  const items = notes.length
    ? notes
        .map(
          (n) => `<li><p>${escapeHtml(n.message)}</p><small>${escapeHtml(n.name || 'anonymous')} · ${escapeHtml(
            n.createdAt,
          )} · written on ${escapeHtml(n.instanceId ?? '?')}</small></li>`,
        )
        .join('')
    : '<li class="empty">No notes yet. Be the first.</li>';
  const installLine = install
    ? `App installed on <b>${escapeHtml(install.instanceId)}</b> at ${escapeHtml(install.installedAt)}`
    : 'Install record not found';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Campus Guestbook</title>
<style>
body{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#1f2937;background:#f8fafc}
h1{margin-bottom:.2rem}form{display:grid;gap:.5rem;margin:1.5rem 0}input,textarea,button{font:inherit;padding:.6rem;border:1px solid #cbd5e1;border-radius:8px}
button{background:#0f766e;color:#fff;border:0;cursor:pointer}ul{list-style:none;padding:0}li{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:.8rem;margin:.5rem 0}
li p{margin:0 0 .3rem}small,.meta{color:#64748b}.empty{color:#64748b}.meta{font-size:.85rem;border-top:1px solid #e2e8f0;padding-top:1rem;margin-top:2rem}
</style></head><body>
<h1>Campus Guestbook</h1><p class="meta" style="border:0;margin:0;padding:0">Leave a note for the next person who visits.</p>
<form method="post" action="/notes">
<input name="name" maxlength="${MAX_NAME}" placeholder="Your name (optional)">
<textarea name="message" maxlength="${MAX_MESSAGE}" rows="3" placeholder="Your note" required></textarea>
<button type="submit">Post note</button></form>
<ul>${items}</ul>
<p class="meta">Served by <b>${escapeHtml(instance.instanceId)}</b> (${escapeHtml(instance.az)}), up since ${escapeHtml(
    startedAt,
  )}<br>${installLine}</p>
</body></html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const onData = (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // Stop buffering, throw the rest away, and let the handler answer 413.
        req.off('data', onData);
        req.resume();
        reject(Object.assign(new Error('body too large'), { status: 413 }));
      } else chunks.push(c);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

/** `store` has list() and add(note); `instance` and `install` are resolved once at startup. */
export function createApp({ store, instance, install, now = () => new Date() }) {
  const startedAt = now().toISOString();
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, 'application/json', JSON.stringify({ status: 'ok', instanceId: instance.instanceId }));
      }
      if (req.method === 'GET' && url.pathname === '/') {
        const notes = await store.list();
        return send(res, 200, 'text/html; charset=utf-8', renderPage({ notes, instance, install, startedAt }));
      }
      if (req.method === 'POST' && url.pathname === '/notes') {
        const form = new URLSearchParams(await readBody(req));
        const name = (form.get('name') ?? '').trim().slice(0, MAX_NAME);
        const message = (form.get('message') ?? '').trim();
        if (!message || message.length > MAX_MESSAGE) {
          return send(res, 400, 'text/plain; charset=utf-8', `A note needs 1-${MAX_MESSAGE} characters.`);
        }
        await store.add({ name, message, createdAt: now().toISOString(), instanceId: instance.instanceId });
        return send(res, 303, 'text/plain; charset=utf-8', 'Saved', { location: '/' });
      }
      return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    } catch (e) {
      if (e.status === 413) return send(res, 413, 'text/plain; charset=utf-8', 'Too large', { connection: 'close' });
      console.error(e);
      return send(res, 500, 'text/plain; charset=utf-8', 'Something went wrong');
    }
  });
}

async function main() {
  const port = Number(process.env.PORT ?? 80);
  const table = process.env.TABLE_NAME;
  if (!table) throw new Error('TABLE_NAME is not set');
  const app = createApp({
    store: dynamoStore(table, process.env.AWS_REGION),
    instance: await instanceInfo(),
    install: await installInfo(process.env.INSTALL_FILE ?? '/var/lib/guestbook/install.json'),
  });
  app.listen(port, () => console.log(`guestbook listening on :${port}`));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
