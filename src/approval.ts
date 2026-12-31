import { CLIENT_CAPABILITIES_META_KEY, inputRequired, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import type { ClientCapabilities, ElicitInputParams, McpServer, ServerContext } from '@modelcontextprotocol/server';

import { toolError } from './tool-output.js';

export function requestApproval(server: McpServer, ctx: ServerContext, key: string, form: ElicitInputParams) {
  const envelope = ctx.mcpReq.envelope as {
    [PROTOCOL_VERSION_META_KEY]?: string;
    [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities;
  } | undefined;
  const capabilities = envelope?.[PROTOCOL_VERSION_META_KEY]
    ? envelope[CLIENT_CAPABILITIES_META_KEY]
    : server.server.getClientCapabilities();
  const elicitation = capabilities?.elicitation;
  if (!elicitation || (elicitation.form === undefined && elicitation.url !== undefined)) {
    return toolError('APPROVAL_FORM_UNAVAILABLE',
      'This MCP client cannot show the approval form for this operation. No change was made by this request. Use a client that supports MCP approval forms.');
  }
  return inputRequired({ inputRequests: { [key]: inputRequired.elicit(form) } });
}
