import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { readCollection } from '../dist/collection.js';
import { fileRevision } from '../dist/replace-local-file.js';
import { createWebDavCollectionStorage } from '../dist/webdav-collection-storage.js';

const endpoint = 'https://dav.example.test/gtd/';
const davEntry = (href, collection, etag = '') => `<d:response><d:href>${href}</d:href>
  <d:propstat><d:prop><d:resourcetype>${collection ? '<d:collection/>' : ''}</d:resourcetype><d:getetag>${etag}</d:getetag></d:prop>
  <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const multistatus = (...entries) => new Response(
  `<d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`, { status: 207 },
);
const hasStatus = (status) => (error) => error.status === status;

test('opens the configured WebDAV root and reads bytes without treating forbidden resources as missing', async () => {
  const calls = [];
  const storage = createWebDavCollectionStorage(endpoint.slice(0, -1), {
    headers: { Authorization: 'Basic fixture', Range: 'bytes=0-4' },
    fetch: async (url, init) => {
      const request = new URL(url);
      calls.push(request.pathname);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.headers.get('authorization'), 'Basic fixture');
      assert.equal(init.headers.has('range'), false);
      if (init.method === 'PROPFIND') {
        assert.equal(init.headers.get('depth'), '0');
        return multistatus(davEntry('/gtd/', true));
      }
      assert.equal(init.method, 'GET');
      if (request.pathname === '/gtd/inbox.txt') {
        return new Response('\uFEFFHello\r\n', { headers: { ETag: '"v1"' } });
      }
      if (request.pathname === '/gtd/files/50%2541%20notes.md') return new Response('Test');
      if (request.pathname === '/gtd/todo.txt') return new Response(null, { status: 404 });
      return new Response(null, { status: 403 });
    },
  });
  const read = await storage.open();
  assert.deepEqual(await read('inbox.txt'), new TextEncoder().encode('\uFEFFHello\r\n'));
  assert.equal((await storage.get('inbox.txt')).etag, '"v1"');
  assert.equal(await read('todo.txt'), undefined);
  assert.equal(new TextDecoder().decode(await read('files/50%41 notes.md')), 'Test');
  await assert.rejects(read('done.txt'), hasStatus(403));
  assert.deepEqual(calls, [
    '/gtd/', '/gtd/inbox.txt', '/gtd/inbox.txt', '/gtd/todo.txt', '/gtd/files/50%2541%20notes.md', '/gtd/done.txt',
  ]);
});

test('shares the collection reader’s BOM, missing list, and invalid UTF-8 behavior over WebDAV', async () => {
  const storage = createWebDavCollectionStorage(endpoint, {
    fetch: async (url, { method }) => {
      if (method === 'PROPFIND') return multistatus(davEntry('/gtd/', true));
      switch (new URL(url).pathname) {
        case '/gtd/inbox.txt': return new Response('\uFEFFΚαταγραφή\r\n');
        case '/gtd/todo.txt': return new Response(null, { status: 404 });
        case '/gtd/done.txt': return new Response(Uint8Array.of(0xff));
        default: return new Response(null, { status: 403 });
      }
    },
  });
  assert.deepEqual(await readCollection(storage, ['inbox.txt', 'todo.txt', 'done.txt', 'projects.txt']), {
    folderError: null,
    lists: [
      { file: 'inbox.txt', status: 'found', text: '\uFEFFΚαταγραφή\r\n' },
      { file: 'todo.txt', status: 'missing' },
      { file: 'done.txt', status: 'unreadable', reason: 'INVALID_UTF8' },
      { file: 'projects.txt', status: 'unreadable', reason: 'HTTP_403' },
    ],
  });
});

test('lists literal member paths and returns only strong versions', async () => {
  const storage = createWebDavCollectionStorage(endpoint, {
    fetch: async (url, { method, headers }) => {
      assert.equal(method, 'PROPFIND');
      assert.equal(url, endpoint);
      assert.equal(headers.get('depth'), '1');
      return multistatus(
        davEntry('/gtd/', true), davEntry('/gtd/.gtd/', true),
        davEntry('/gtd/contexts.txt', false, '"v1"'), davEntry('/gtd/Files%2050%2520/', true, 'W/"v2"'),
      );
    },
  });
  assert.deepEqual(await storage.list(), [
    { path: 'contexts.txt', collection: false, etag: '"v1"' },
    { path: 'Files 50%20', collection: true },
  ]);
});

test('validates roots and literal paths before requests and keeps a missing root distinct', async () => {
  let calls = 0;
  const options = { fetch: async () => {
    calls++;
    return new Response(null, { status: 404 });
  } };
  for (const address of ['http://dav.example.test/gtd/', 'https://a:b@dav.example.test/', endpoint + '?x', endpoint + '#', endpoint + 'nested%2Ffolder']) {
    assert.throws(() => createWebDavCollectionStorage(address, options), TypeError);
  }
  const storage = createWebDavCollectionStorage(endpoint, options);
  for (const path of ['../test.txt', 'files/../todo.txt', 'files\\notes.md', '/test', 'https://example.test/test', '.gtd/state.json']) {
    await assert.rejects(storage.get(path), TypeError);
  }
  assert.equal(calls, 0);
  await assert.rejects(storage.open(), hasStatus(404));
  assert.equal(calls, 1);
});

test('applies conditional mutations and preserves the HTTP failure status', async () => {
  const responses = [
    new Response(null, { status: 201, headers: { ETag: '"v1"' } }),
    new Response(null, { status: 412 }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 204, headers: { ETag: 'W/"v2"' } }),
  ];
  const calls = [];
  const storage = createWebDavCollectionStorage(endpoint, {
    fetch: async (url, init) => {
      assert.equal(url, endpoint + 'todo.txt');
      calls.push([init.method, init.headers.get('If-None-Match'), init.headers.get('If-Match')]);
      return responses.shift();
    },
  });
  const bytes = new TextEncoder().encode('A task\n');
  await assert.rejects(storage.update('todo.txt', bytes, 'W/"v1"'), TypeError);
  await assert.rejects(storage.remove('todo.txt', '*'), TypeError);
  assert.deepEqual(await storage.create('todo.txt', bytes), { etag: '"v1"' });
  await assert.rejects(storage.update('todo.txt', bytes, '"v1"'), hasStatus(412));
  await assert.rejects(storage.remove('todo.txt', '"v1"'), hasStatus(403));
  await assert.rejects(storage.remove('todo.txt', '"v1"'), hasStatus(404));
  assert.deepEqual(await storage.update('todo.txt', bytes, '"v1"'), {});
  assert.deepEqual(calls, [
    ['PUT', '*', null], ['PUT', null, '"v1"'], ['DELETE', null, '"v1"'], ['DELETE', null, '"v1"'], ['PUT', null, '"v1"'],
  ]);
});
test('WebDAV lists keep byte revisions across split UTF-8 chunks and cancel error bodies', async () => {
  const chunks = [Uint8Array.of(0xef, 0xbb), Uint8Array.of(0xbf, 0xce), Uint8Array.of(0xb1, 13, 10)];
  let cancelled = false;
  const storage = createWebDavCollectionStorage(endpoint, {
    fetch: async (url, { method }) => {
      if (method === 'PROPFIND') return multistatus(davEntry('/gtd/', true));
      if (url === endpoint + 'todo.txt') {
        return new Response(new ReadableStream({
          cancel() { cancelled = true; },
        }), { status: 503 });
      }
      return new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }), { headers: { ETag: '"bytes-v1"' } });
    },
  });
  const expected = Uint8Array.of(0xef, 0xbb, 0xbf, 0xce, 0xb1, 0x0d, 0x0a);
  const read = await storage.open();
  assert.deepEqual(await storage.get('inbox.txt'), { bytes: expected, etag: '"bytes-v1"' });
  const bytes = await read('inbox.txt');
  assert.deepEqual(bytes, expected);
  assert.equal(fileRevision(bytes), createHash('sha256').update(expected).digest('hex'));
  await assert.rejects(read('todo.txt'), hasStatus(503));
  assert.equal(cancelled, true);
});

test('WebDAV collection text still reads a chunked response over the CalDAV limit', async () => {
  const block = new Uint8Array(1024 * 1024).fill(0x41);
  const storage = createWebDavCollectionStorage(endpoint, {
    fetch: async (_url, { method }) => {
      if (method === 'PROPFIND') return multistatus(davEntry('/gtd/', true));
      let chunks = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (chunks < 32) controller.enqueue(block);
          else if (chunks === 32) controller.enqueue(Uint8Array.of(0x0a));
          else controller.close();
          chunks++;
        },
      }));
    },
  });
  const result = await readCollection(storage, ['inbox.txt']);
  assert.equal(result.folderError, null);
  const [list] = result.lists;
  assert.equal(list.status, 'found');
  assert.equal(list.text.length, 32 * 1024 * 1024 + 1);
  assert.ok(list.text === 'A'.repeat(32 * 1024 * 1024) + '\n', 'The complete chunked text is preserved');
});
