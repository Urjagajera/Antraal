import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, escapeHtml } from '../app/server.mjs';

type Note = { name: string; message: string; createdAt: string; instanceId: string };

function memoryStore(initial: Note[] = []) {
  const notes = [...initial];
  return {
    notes,
    async list() {
      return [...notes].reverse();
    },
    async add(note: Note) {
      notes.push(note);
    },
  };
}

let server: Server | undefined;
async function start(store = memoryStore()) {
  server = createApp({
    store,
    instance: { instanceId: 'i-0new', az: 'ap-south-1a' },
    install: { instanceId: 'i-0old', installedAt: '2026-12-17T18:00:00Z' },
    now: () => new Date('2026-12-18T07:00:00.000Z'),
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, store };
}

afterEach(async () => {
  if (!server) return;
  const s = server;
  server = undefined;
  s.closeAllConnections();
  await new Promise((resolve) => s.close(resolve));
});

const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
  redirect: 'manual' as const,
});

describe('guestbook app', () => {
  it('answers the health check Antraal uses after a wake', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', instanceId: 'i-0new' });
  });

  it('shows notes, the serving instance and where the app was first installed', async () => {
    const { base } = await start(
      memoryStore([{ name: 'Asha', message: 'Hello from day one', createdAt: '2026-12-17T19:00:00Z', instanceId: 'i-0old' }]),
    );
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('Hello from day one');
    expect(html).toContain('written on i-0old');
    expect(html).toContain('Served by <b>i-0new</b>');
    expect(html).toContain('App installed on <b>i-0old</b>');
  });

  it('saves a note and redirects back to the list', async () => {
    const { base, store } = await start();
    const res = await fetch(`${base}/notes`, form({ name: ' Ravi ', message: ' Still here after a nap ' }));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/');
    expect(store.notes).toEqual([
      { name: 'Ravi', message: 'Still here after a nap', createdAt: '2026-12-18T07:00:00.000Z', instanceId: 'i-0new' },
    ]);
  });

  it('escapes notes so nobody can inject HTML', async () => {
    const { base } = await start();
    await fetch(`${base}/notes`, form({ name: '<b>x</b>', message: '<script>alert(1)</script>' }));
    const html = await (await fetch(`${base}/`)).text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('rejects empty and oversized notes', async () => {
    const { base, store } = await start();
    expect((await fetch(`${base}/notes`, form({ message: '   ' }))).status).toBe(400);
    expect((await fetch(`${base}/notes`, form({ message: 'x'.repeat(281) }))).status).toBe(400);
    expect((await fetch(`${base}/notes`, form({ message: 'x'.repeat(5000) }))).status).toBe(413);
    expect(store.notes).toHaveLength(0);
  });

  it('returns 404 for unknown paths and 500 when the store fails', async () => {
    const { base } = await start({
      notes: [],
      list: async () => {
        throw new Error('dynamodb down');
      },
      add: async () => undefined,
    });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/`)).status).toBe(500);
  });

  it('escapeHtml covers the usual characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});
