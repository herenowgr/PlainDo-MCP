import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getAsset, isSea } from 'node:sea';

import { CalDavError } from '@plaindo/dav-core/discovery';

import type { CalendarState } from './calendar-accounts.js';
import { createCalendarSetup, setupRequest } from './calendar-setup-form.js';
import { setupPage, setupScript, setupStyle } from './calendar-setup-page.js';
import { collectionPage, collectionSetupScript, settingsPage, settingsScript, settingsStyle } from './mcp-setup-page.js';
import { CollectionSetupError } from './webdav-setup.js';
import type { createCollectionSetup } from './webdav-setup.js';

const setupFonts = new Set(['manrope-700.woff2', 'inter-latin-wght-normal.woff2', 'inter-greek-wght-normal.woff2']);

const host = '127.0.0.1';
const sessionLifetime = 5 * 60_000;

function answer(response: ServerResponse, status: number, content: unknown, type = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(type.startsWith('application/json') ? JSON.stringify(content) : content as string | Buffer);
}

async function readOperation(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > 16_384) throw new CalDavError('The request is too large.');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function tokenMatches(supplied: string | string[] | undefined, expected: string) {
  if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/u.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(expected, 'hex'));
}

export async function openCalendarSetup(
  current: CalendarState, commit: Parameters<typeof createCalendarSetup>[1],
  send: typeof fetch = fetch,
  lifetime = sessionLifetime, credentialCleanupPending = false,
  collection?: ReturnType<typeof createCollectionSetup>,
) {
  const calendar = createCalendarSetup(current, commit, send);
  let token = randomBytes(32).toString('hex');
  let claimed: 'calendar' | 'collection' | undefined;
  let busy = false;
  let savingCalendar = false;
  let expiredDuringSave = false;
  let closed = false;
  let origin = '';
  let expiry: NodeJS.Timeout | undefined;
  let settle: (result: { status: 'saved' | 'cancelled' | 'expired'; calendarCount?: number; message?: string }) => void;
  const completion = new Promise<Parameters<typeof settle>[0]>((resolve) => { settle = resolve; });

  function close(result: Parameters<typeof settle>[0] = { status: 'cancelled' }) {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    calendar.dispose();
    collection?.dispose();
    server.close();
    server.closeIdleConnections();
    settle(result);
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (request, response) => {
    const address = server.address();
    if (closed || typeof address !== 'object' || !address ||
      request.headers.host !== host + ':' + address.port ||
      request.headers.origin && request.headers.origin !== origin) {
      answer(response, 403, { message: 'This settings session is unavailable.' });
      return;
    }

    if (request.method === 'GET') {
      // Some chat clients append tracking parameters to the setup page link.
      if (request.url === '/' || request.url?.startsWith('/?')) answer(response, 200, setupPage, 'text/html; charset=utf-8');
      else if (collection && (request.url === '/settings' || request.url?.startsWith('/settings?'))) {
        answer(response, 200, settingsPage, 'text/html; charset=utf-8');
      } else if (collection && request.url === '/collection') answer(response, 200, collectionPage, 'text/html; charset=utf-8');
      else if (collection && request.url === '/calendar') answer(response, 200, setupPage, 'text/html; charset=utf-8');
      else if (collection && request.url === '/settings.js') answer(response, 200, settingsScript, 'text/javascript; charset=utf-8');
      else if (collection && request.url === '/collection.js') answer(response, 200, collectionSetupScript, 'text/javascript; charset=utf-8');
      else if (collection && request.url === '/settings.css') answer(response, 200, settingsStyle, 'text/css; charset=utf-8');
      else if (request.url === '/setup.js') answer(response, 200, setupScript, 'text/javascript; charset=utf-8');
      else if (request.url === '/setup.css') answer(response, 200, setupStyle, 'text/css; charset=utf-8');
      else {
        const font = request.url?.slice(1) ?? '';
        if (!setupFonts.has(font)) {
          answer(response, 404, { message: 'Page not found.' });
          return;
        }
        try {
          const bytes = isSea()
            ? Buffer.from(getAsset(font))
            : await readFile(new URL('../assets/calendar-setup/' + font, import.meta.url));
          answer(response, 200, bytes, 'font/woff2');
        } catch {
          answer(response, 404, { message: 'Font unavailable.' });
        }
      }
      return;
    }
    const channel = collection && request.url === '/collection-session' ? 'collection' : request.url === '/session' ? 'calendar' : undefined;
    if (request.method !== 'POST' || !channel || request.headers.origin !== origin ||
      request.headers['content-type'] !== 'application/json' || !tokenMatches(request.headers['x-plaindo-session'], token)) {
      answer(response, 403, { message: 'Use the active settings link from the local client.' });
      return;
    }
    if (busy) {
      answer(response, 409, { message: 'A settings request is in progress.' });
      return;
    }
    busy = true;
    try {
      const body = await readOperation(request);
      if (closed) throw new CalDavError('This settings session has expired.');
      if (channel === 'collection' && collection) {
        if (setupRequest.safeParse(body).data?.operation === 'claim') {
          claimed = channel;
          token = randomBytes(32).toString('hex');
          answer(response, 200, { ...collection.snapshot(), token });
          return;
        }
        if (claimed !== channel) throw new CollectionSetupError('Open Collection settings before making changes.');
        const result = await collection.handle(body, () => !closed);
        if (closed) throw new CollectionSetupError('This settings session has expired.');
        answer(response, 200, result.response);
        if (result.outcome) close({ status: result.outcome });
        return;
      }
      const parsed = setupRequest.safeParse(body);
      if (!parsed.success) throw new CalDavError('Check the values in the form.');
      const input = parsed.data;
      if (input.operation === 'claim') {
        if (claimed && !collection) throw new CalDavError('This settings link has already been used.');
        claimed = channel;
        token = randomBytes(32).toString('hex');
        answer(response, 200, { ...calendar.snapshot(), token, credentialCleanupPending, ...(collection && { backToSettings: true }) });
        return;
      }
      if (claimed !== channel) throw new CalDavError('Open the settings page before making changes.');
      const result = await calendar.handle(input, (startSaving) => {
        if (closed) return false;
        if (startSaving) savingCalendar = true;
        return true;
      });
      if (closed) throw new CalDavError('This settings session has expired.');
      answer(response, 200, result.response);
      if (result.outcome) close(result.outcome);
    } catch (error) {
      const message = error instanceof CalDavError || error instanceof CollectionSetupError
        ? error.message : 'The settings request could not be completed.';
      answer(response, 400, { message });
      if (expiredDuringSave) close({ status: 'cancelled', message });
    } finally {
      savingCalendar = false;
      busy = false;
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not start calendar settings.');
  origin = 'http://' + host + ':' + address.port;
  expiry = setTimeout(() => {
    // A write can already be durable while password cleanup is still running.
    if (savingCalendar) expiredDuringSave = true;
    else close({ status: 'expired' });
  }, lifetime).unref();
  server.unref();
  return { url: origin + (collection ? '/settings' : '/') + '#' + token, completion, close };
}
