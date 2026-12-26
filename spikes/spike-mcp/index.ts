import express from 'express';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response } from 'express';

const startedAt = Date.now();

function log(level: 'info' | 'error', event: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...fields,
    })
  );
}

interface JsonRpcMessage {
  method?: string;
  params?: Record<string, unknown>;
}

function createMcpServer(): Server {
  const server = new Server(
    { name: 'spike-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'Echo back the provided text plus the server time.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Text to echo back' },
          },
          required: ['text'],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (name !== 'echo') {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }
    const args = request.params.arguments ?? {};
    const text = typeof args.text === 'string' ? args.text : '';
    const serverTime = new Date().toISOString();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ echo: text, server_time: serverTime }),
        },
      ],
    };
  });

  return server;
}

function extractMessageInfo(
  body: unknown
): Array<{ method?: string; tool?: string; conversationId?: string }> {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages
    .filter((m): m is JsonRpcMessage => !!m && typeof m === 'object')
    .map((m) => {
      const params = (m.params ?? {}) as Record<string, unknown>;
      const tool =
        m.method === 'tools/call' && typeof params.name === 'string'
          ? params.name
          : undefined;
      const meta = params._meta as Record<string, unknown> | undefined;
      const conversationId =
        meta && typeof meta.telnyx_conversation_id === 'string'
          ? meta.telnyx_conversation_id
          : undefined;
      return { method: m.method, tool, conversationId };
    });
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).send('OK');
});
app.get('/health/*', (_req: Request, res: Response) => {
  res.status(200).send('OK');
});

app.use(async (req: Request, res: Response) => {
  const requestId = randomUUID();
  const t0 = Date.now();
  const infos = extractMessageInfo(req.body);
  // Probe: record exactly what a real Telnyx call carries (header names only
  // for credentials), because the docs do not say.
  const hdrs = Object.fromEntries(
    Object.entries(req.headers).map(([k, v]) => [k, /auth|cookie|key|token/i.test(k) ? '<redacted>' : v])
  );
  log('info', 'probe', { headers: hdrs, rpc: req.body?.method, meta: req.body?.params?._meta ?? null });

  const logLines = () => {
    infos.forEach((info, i) =>
      log('info', 'mcp_request', {
        request_id: requestId,
        http_method: req.method,
        path: req.path,
        status: res.statusCode,
        duration_ms: Date.now() - t0,
        uptime_ms: Date.now() - startedAt,
        rpc_method: info.method,
        tool: info.tool,
        telnyx_conversation_id: info.conversationId,
        message_index: i,
      })
    );
  };

  if (req.method !== 'POST') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method Not Allowed: MCP requires POST' },
      id: null,
    });
    logLines();
    return;
  }

  try {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    logLines();
  } catch (err) {
    log('error', 'mcp_request_error', {
      request_id: requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
    logLines();
  }
});

const port = parseInt(process.env.PORT || '8080', 10);
app.listen(port, () => {
  log('info', 'server_start', { port });
});
