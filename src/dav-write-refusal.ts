import { DavHttpError } from '@plaindo/dav-core';
import { CalDavError } from '@plaindo/dav-core/discovery';

/**
 * Returns the HTTP status when the server definitely did not apply a write.
 * Timeouts, connection failures and other server errors leave the outcome unknown.
 */
export function refusedWrite(error: unknown): number | undefined {
  if (!(error instanceof DavHttpError || error instanceof CalDavError)) return;
  const { status } = error;
  if (status === 507 || status !== undefined && status >= 400 && status < 500 && status !== 408) return status;
}

export function refusalReason(status: number, item: string) {
  if (status === 401) return `The server rejected the credentials while saving ${item}. Reconnect in MCP settings.`;
  if (status === 403) return `The server denied write access to ${item}.`;
  if (status === 423) return `The server has locked ${item}. Try again after it is unlocked.`;
  if (status === 507) return `The server has no space left to save ${item}.`;
  return `The server refused the change to ${item} (HTTP ${status}).`;
}
