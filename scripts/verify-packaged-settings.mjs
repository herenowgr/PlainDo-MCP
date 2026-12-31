import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

export async function verifyPackagedSettings(client) {
  const endpoint = 'https://dav.example.test/gtd/';
  const setup = await client.callTool({ name: 'open_mcp_settings', arguments: { webdav_url: endpoint } });
  assert.equal(setup.isError, undefined);
  const url = new URL(setup.structuredContent.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/settings');

  for (const [path, contentType, content] of [
    ['/settings', 'text/html', /MCP settings/u],
    ['/collection', 'text/html', /WebDAV URL/u],
    ['/calendar', 'text/html', /Calendar settings/u],
    ['/settings.js', 'text/javascript', /location/u],
    ['/collection.js', 'text/javascript', /suggestedEndpoint/u],
    ['/settings.css', 'text/css', /collection-controls/u],
    ['/setup.css', 'text/css', /@font-face/u],
  ]) {
    const response = await fetch(url.origin + path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get('content-type')?.startsWith(contentType), path);
    assert.match(await response.text(), content, path);
  }

  const assets = new URL('../assets/calendar-setup/', import.meta.url);
  const fonts = (await readdir(assets)).filter((name) => name.endsWith('.woff2'));
  assert.ok(fonts.length > 0);
  for (const name of fonts) {
    const response = await fetch(url.origin + '/' + name);
    assert.equal(response.status, 200, name);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL(name, assets)), name);
  }

  const post = (operation, token) => fetch(url.origin + '/collection-session', {
    method: 'POST', headers: { Origin: url.origin, 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
    body: JSON.stringify({ operation }),
  });
  const claim = await post('claim', url.hash.slice(1));
  assert.equal(claim.status, 200);
  const { token, suggestedEndpoint } = await claim.json();
  assert.equal(suggestedEndpoint, endpoint);
  const cancelled = await post('cancel', token);
  assert.equal(cancelled.status, 200);
  await cancelled.json();
  const status = await client.callTool({ name: 'mcp_setup_status', arguments: {} });
  assert.equal(status.structuredContent.status, 'cancelled');
}
