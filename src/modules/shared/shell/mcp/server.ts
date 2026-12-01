/**
 * Shared Kernel — MCP server bootstrap (foundation §6.3).
 *
 * Builds one `McpServer`, registering the kernel tools + any module-contributed
 * tools. Each tool's handler returns the structured `McpToolOutput`; we wrap it
 * in the SDK's `{ content, structuredContent }` envelope (errors → `isError`).
 *
 * Tools that declare `ui` and resources with `ui://` URIs follow the MCP Apps
 * extension (SEP-1865): the `_meta.ui.resourceUri` link (plus the legacy
 * `ui/resourceUri` and ChatGPT `openai/outputTemplate` aliases) tells a
 * supporting host to render the tool's `structuredContent` in the referenced
 * HTML template; non-supporting hosts fall back to the text `content`.
 */

import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard subpath exports
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { inputHoldsCnp, maskCnpDeep } from '@/common/privacy/cnp.js';

import { kernelToolInputSchema } from './input-schema.js';
import {
  AUTH_REQUIRED_CODE,
  AUTH_REQUIRED_MESSAGE,
  type PagingDecision,
} from '../../core/paging-access.js';

import type { KernelMcpResource, KernelMcpTool, McpToolOutput } from './types.js';

/**
 * A tool whose output is CNP-masked at value level (owner decision of 30 Nov 2026), before it is
 * stringified: `content[].text` is JSON inside a JSON string, so a byte-level mask of the HTTP
 * body could break it. Its arguments are checked too. Used for the MCP server and for the agent, which calls tools in-process and
 * never passes through the response hook.
 */
/**
 * The output exactly as JSON.stringify writes it (toJSON with its key, arrays, instances), so the
 * masked `structuredContent` and the stringified `content[].text` are the same value.
 */
const asSerialized = (output: McpToolOutput): McpToolOutput =>
  // eslint-disable-next-line no-restricted-syntax -- re-reading this process's own JSON.stringify
  JSON.parse(JSON.stringify(output)) as McpToolOutput;

export const withCnpMaskedOutput = (tool: KernelMcpTool): KernelMcpTool => ({
  ...tool,
  handler: async (args) =>
    // Arguments holding a CNP (a caller's, or one the agent's model wrote) never reach the tool.
    inputHoldsCnp(args)
      ? {
          ok: false,
          kind: 'error',
          errorType: 'InvalidInput',
          errorCode: 'BAD_USER_INPUT',
          error:
            'The request carries a personal numeric code (CNP), which this API does not accept.',
        }
      : maskCnpDeep(asSerialized(await tool.handler(args))).value,
});

const toolResponse = (output: McpToolOutput) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(output) }],
  structuredContent: output as unknown as Record<string, unknown>,
  ...(output.ok ? {} : { isError: true as const }),
});

/** The server is read-only over the serving DB (binding contract) — every tool is. */
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

/**
 * A per-request paging gate (owner decision, 1 Dec 2026): the decision for one tool call, made
 * on the arguments as validated and defaulted. A refusal answers the ordinary tool error with
 * `errorCode: AUTH_REQUIRED` and no data.
 */
export type McpToolGate = (toolName: string, args: Record<string, unknown>) => PagingDecision;

export interface KernelMcpServerOptions {
  readonly gate?: McpToolGate;
}

/** The tool error a refused later page answers with: no data, the shared code and message. */
export const authRequiredToolOutput = (): McpToolOutput => ({
  ok: false,
  kind: 'error',
  errorCode: AUTH_REQUIRED_CODE,
  error: AUTH_REQUIRED_MESSAGE,
});

export interface KernelMcpServerConfig {
  readonly name?: string;
  readonly version?: string;
  readonly instructions?: string;
}

export const createKernelMcpServer = (
  tools: readonly KernelMcpTool[],
  config: KernelMcpServerConfig = {},
  resources: readonly KernelMcpResource[] = [],
  options: KernelMcpServerOptions = {}
): McpServer => {
  const server = new McpServer(
    {
      name: config.name ?? 'Transparenta.eu Redesign MCP',
      version: config.version ?? '1.0.0',
    },
    {
      ...(config.instructions !== undefined && { instructions: config.instructions }),
      capabilities: { tools: {}, ...(resources.length > 0 ? { resources: {} } : {}) },
    }
  );

  for (const tool of tools.map(withCnpMaskedOutput)) {
    const base = {
      ...(tool.title !== undefined && { title: tool.title }),
      description: tool.description,
      inputSchema: kernelToolInputSchema(tool),
      // Unannotated tools are assumed destructive/open-world by hosts (ChatGPT
      // brands them WRITE/DESTRUCTIVE and prompts accordingly) — false here.
      annotations: READ_ONLY_ANNOTATIONS,
    };
    const handler = async (args: Record<string, unknown>) => {
      // The CNP refusal comes first, for any identity (the masked tool answers it); only then the
      // paging gate, on the arguments the tool reads.
      if (options.gate !== undefined && !inputHoldsCnp(args)) {
        const decision = options.gate(tool.name, args);
        if (decision.kind === 'deny') return toolResponse(authRequiredToolOutput());
        return toolResponse(await tool.handler({ ...decision.args }));
      }
      return toolResponse(await tool.handler(args));
    };
    if (tool.ui !== undefined) {
      const { resourceUri, visibility } = tool.ui;
      registerAppTool(
        server,
        tool.name,
        {
          ...base,
          _meta: {
            ui: { resourceUri, ...(visibility !== undefined && { visibility: [...visibility] }) },
            // ChatGPT's pre-standard alias; harmless elsewhere.
            'openai/outputTemplate': resourceUri,
          },
        },
        handler
      );
    } else {
      server.registerTool(tool.name, base, handler);
    }
  }

  for (const resource of resources) {
    const mimeType = resource.mimeType ?? RESOURCE_MIME_TYPE;
    registerAppResource(
      server,
      resource.name,
      resource.uri,
      {
        mimeType,
        ...(resource.title !== undefined && { title: resource.title }),
        ...(resource.description !== undefined && { description: resource.description }),
        ...(resource.meta !== undefined && { _meta: { ...resource.meta } }),
      },
      () => ({
        contents: [
          {
            uri: resource.uri,
            mimeType,
            text: resource.text,
            ...(resource.meta !== undefined && { _meta: { ...resource.meta } }),
          },
        ],
      })
    );
  }

  return server;
};
