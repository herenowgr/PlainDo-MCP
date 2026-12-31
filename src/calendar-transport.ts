import { createDavClient } from '@plaindo/dav-core';
import { CalDavError, discoverCalendars } from '@plaindo/dav-core/discovery';
import type { EventTransport } from '@plaindo/dav-core/events';

export type CalDavLogin = { endpoint: string; username: string; password: string };

function calendarAddress(value: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new CalDavError('Enter a valid HTTPS CalDAV address.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new CalDavError('Enter an HTTPS CalDAV address without embedded credentials, query, or fragment.');
  }
  if (base && url.origin !== base.origin) {
    throw new CalDavError('CalDAV returned a different origin. Verify it and connect to it separately.');
  }
  return url;
}

const redirects = new Set([301, 302, 303, 307, 308]);
const maximumResponseBytes = 32 * 1024 * 1024;
const tlsFailures = new Set([
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

async function responseText(response: Response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maximumResponseBytes) {
        await reader.cancel();
        throw new CalDavError('The CalDAV response is too large.');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export function calDavTransport(login: CalDavLogin, send: typeof fetch = fetch) {
  const endpoint = calendarAddress(login.endpoint);
  if (!login.username || login.username.includes(':') || !login.password) {
    throw new CalDavError('Enter a CalDAV username and password or app password.');
  }
  const authorization = 'Basic ' + Buffer.from(login.username + ':' + login.password).toString('base64');

  const guardedFetch = (allowDiscoveryRedirect: boolean): typeof fetch => async (url, init) => {
    const target = calendarAddress(String(url), endpoint);
    const signal = AbortSignal.timeout(15_000);
    const headers = new Headers(init?.headers);
    if (init?.method === 'PROPFIND' || init?.method === 'REPORT') {
      headers.set('Content-Type', 'application/xml; charset=utf-8');
    }
    try {
      const response = await send(target, { ...init, headers, redirect: 'manual', signal });
      const responseHeaders = new Headers(response.headers);
      if (redirects.has(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('Location');
        if (location) {
          responseHeaders.set('Location', calendarAddress(location, target).href);
          if (!allowDiscoveryRedirect) {
            throw new CalDavError('The calendar request was redirected. Rediscover the calendar and try again.');
          }
        }
        return new Response(null, { status: response.status, headers: responseHeaders });
      }
      const text = await responseText(response);
      return new Response(text || null, { status: response.status, statusText: response.statusText, headers: responseHeaders });
    } catch (error) {
      if (error instanceof CalDavError) throw error;
      if (signal.aborted) throw new CalDavError('The CalDAV server timed out.');
      const code = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
      if (code && tlsFailures.has(code)) throw new CalDavError('The CalDAV server certificate could not be verified.');
      throw new CalDavError('Could not reach the CalDAV server.');
    }
  };

  const headers = { Authorization: authorization };
  const { calendarTransport } = createDavClient(endpoint.href, { fetch: guardedFetch(true), headers });
  const { eventTransport } = createDavClient(endpoint.href, { fetch: guardedFetch(false), headers });
  const events: EventTransport = async (event) => {
    calendarAddress(event.calendar, endpoint);
    calendarAddress(event.url, endpoint);
    return eventTransport(event);
  };
  return {
    discover: async () => {
      const calendars = await discoverCalendars(endpoint.href, calendarTransport);
      for (const { url } of calendars) calendarAddress(url, endpoint);
      return calendars;
    },
    events,
  };
}
