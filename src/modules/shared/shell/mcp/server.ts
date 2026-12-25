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
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';

import { maskCnpDeep, toolInputHoldsCnp } from '@/common/privacy/cnp.js';

import { registerExamples } from './guides.js';
import { kernelToolInputSchema } from './input-schema.js';
import { toolTitle } from './tool-title.js';
import { GRAPHQL_ERROR_CODE } from '../../core/errors.js';
import {
  AUTH_REQUIRED_CODE,
  AUTH_REQUIRED_MESSAGE,
  type PagingDecision,
} from '../../core/paging-access.js';

import type { KernelMcpResource, KernelMcpTool, McpToolOutput } from './types.js';
import type { HiddenNames, NameHits } from '@/common/privacy/hidden-names.js';
import type { Implementation } from '@modelcontextprotocol/sdk/types.js';

/**
 * The output exactly as JSON.stringify writes it (toJSON with its key, arrays, instances), so the
 * masked `structuredContent` and the stringified `content[].text` are the same value.
 */
const asSerialized = (output: McpToolOutput): McpToolOutput =>
  // eslint-disable-next-line no-restricted-syntax -- re-reading this process's own JSON.stringify
  JSON.parse(JSON.stringify(output)) as McpToolOutput;

const cnpRefusal = (): McpToolOutput => ({
  ok: false,
  kind: 'error',
  errorType: 'InvalidInput',
  errorCode: 'BAD_USER_INPUT',
  error: 'The request carries a personal numeric code (CNP), which this API does not accept.',
});

/** Both the SDK and the in-process agent run tools through this privacy boundary. */
export const withCnpMaskedOutput = (
  tool: KernelMcpTool,
  options: KernelMcpServerOptions = {}
): KernelMcpTool => ({
  ...tool,
  handler: async (args) => {
    try {
      if (toolInputHoldsCnp(tool.name, args)) {
        return cnpRefusal();
      }
      const decision = options.gate?.(tool.name, args);
      if (decision?.kind === 'deny') return authRequiredToolOutput();
      const effectiveArgs = decision?.args ?? args;
      if (effectiveArgs !== args && toolInputHoldsCnp(tool.name, effectiveArgs))
        return cnpRefusal();
      const names = options.hiddenNames?.();
      const mask = (value: McpToolOutput) => {
        const safe = maskCnpDeep(value).value;
        if (names?.hasNames !== true) return safe;
        const { value: masked, count, requestNos } = names.maskDeep(safe);
        if (count > 0) options.onNamesHidden?.({ count, requestNos });
        return masked;
      };
      const output = await tool.handler(
        names?.hasSearchNames === true ? names.rewriteSearch(effectiveArgs) : effectiveArgs
      );
      if (!output.ok && (output.errorType === 'Database' || output.errorType === 'Upstream')) {
        options.onToolError?.(tool.name);
        return mask({
          ok: false,
          kind: output.kind,
          errorType: output.errorType,
          errorCode: GRAPHQL_ERROR_CODE[output.errorType],
          error:
            output.errorType === 'Database' ? 'Internal server error' : 'Upstream service failed',
        });
      }
      return mask(asSerialized(output));
    } catch {
      // The SDK otherwise returns the thrown message verbatim, including driver details.
      options.onToolError?.(tool.name);
      return {
        ok: false,
        kind: 'error',
        errorCode: 'INTERNAL_SERVER_ERROR',
        error: 'Internal server error',
      };
    }
  },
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
  readonly hiddenNames?: () => HiddenNames;
  readonly onNamesHidden?: (hits: NameHits) => void;
  readonly gate?: McpToolGate;
  readonly onToolError?: (toolName: string) => void;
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
  readonly icons?: Implementation['icons'];
  readonly version?: string;
  readonly instructions?: string;
  readonly includeExamples?: boolean;
}

export const createKernelMcpServer = (
  tools: readonly KernelMcpTool[],
  config: KernelMcpServerConfig = {},
  resources: readonly KernelMcpResource[] = [],
  options: KernelMcpServerOptions = {}
): McpServer => {
  const name = config.name ?? 'Transparenta.eu';
  const server = new McpServer(
    {
      name,
      title: name,
      ...(config.icons !== undefined && { icons: config.icons }),
      version: config.version ?? '1.0.0',
    },
    {
      ...(config.instructions !== undefined && { instructions: config.instructions }),
      capabilities: { tools: {}, ...(resources.length > 0 ? { resources: {} } : {}) },
    }
  );

  for (const definition of tools) {
    const tool = withCnpMaskedOutput(definition, options);
    // Every tool carries a display title: the curated one, else one derived from its name.
    const title = toolTitle(tool);
    const base = {
      title,
      description: tool.description,
      inputSchema: kernelToolInputSchema(tool),
      // Unannotated tools are assumed destructive/open-world by hosts (ChatGPT
      // brands them WRITE/DESTRUCTIVE and prompts accordingly) — false here.
      // Directory scanners read the display name from `annotations.title`, so the
      // same title is sent there as well as at the top level.
      annotations: { ...READ_ONLY_ANNOTATIONS, title },
    };
    const handler = async (args: Record<string, unknown>) => toolResponse(await tool.handler(args));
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
    const metadata = {
      mimeType,
      ...(resource.title !== undefined && { title: resource.title }),
      ...(resource.description !== undefined && { description: resource.description }),
      ...(resource.meta !== undefined && { _meta: { ...resource.meta } }),
    };
    const read = (uri: URL) => ({
      contents: [
        {
          uri: uri.href,
          mimeType,
          text: resource.text,
          ...(resource.meta !== undefined && { _meta: { ...resource.meta } }),
        },
      ],
    });
    if (resource.uri.startsWith('ui://'))
      registerAppResource(server, resource.name, resource.uri, metadata, read);
    else server.registerResource(resource.name, resource.uri, metadata, read);
    for (const oldUri of resource.previousUris ?? []) {
      // Retained descriptors can still request this exact address. A literal
      // template with no list callback keeps resources/list on current versions.
      // Fetches receive the corrected renderer; already-cached HTML stays with its host.
      server.registerResource(
        `${resource.name}-previous-${oldUri.slice(oldUri.lastIndexOf('/') + 1)}`,
        new ResourceTemplate(oldUri, { list: undefined }),
        metadata,
        read
      );
    }
  }

  const hasPrompts = config.includeExamples === true && registerExamples(server, tools);
  // The registry is fixed at startup and the stateless HTTP endpoint offers no
  // notification stream. Override the dynamic-registry hints set by registerTool/Resource.
  server.server.registerCapabilities({
    tools: { listChanged: false },
    ...(hasPrompts && { prompts: { listChanged: false } }),
    ...(resources.length > 0 && { resources: { listChanged: false } }),
  });
  return server;
};
