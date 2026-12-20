import { z } from 'zod'
import { ApiError } from './error'
import { tools } from './tools'
import type { Whoop } from './whoop'

const latest = '2025-11-25'
const versions = new Set([latest, '2025-06-18', '2025-03-26', '2024-11-05'])
const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.int()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})
const initialize = z.object({
  protocolVersion: z.string(),
  capabilities: z.object({}),
  clientInfo: z.object({ name: z.string(), version: z.string() }),
})
const invocation = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() })

function failure(id: string | number | null, code: number, message: string, status = 200) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status })
}

function output(value: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError }
}

// Stateless JSON response mode. No server-initiated requests or persistent SSE stream.
export async function mcp(request: Request, api: Whoop) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  const version = request.headers.get('MCP-Protocol-Version')
  if (version !== null && !versions.has(version)) return failure(null, -32600, 'Unsupported MCP version', 400)
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return failure(null, -32600, 'Expected application/json', 415)
  const accept = request.headers.get('accept')
  if (accept && !/application\/(?:json|\*)|\*\/\*/i.test(accept))
    return failure(null, -32600, 'Client must accept JSON', 406)
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return failure(null, -32700, 'Parse error', 400)
  }
  const parsed = envelope.safeParse(body)
  if (!parsed.success) return failure(null, -32600, 'Invalid request', 400)
  const { method, id, params } = parsed.data
  if (id === undefined) return new Response(null, { status: 202 })
  const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
  switch (method) {
    case 'initialize': {
      const init = initialize.safeParse(params)
      if (!init.success) return failure(id, -32602, 'Invalid initialize parameters')
      const requested = init.data.protocolVersion
      return ok({
        protocolVersion: versions.has(requested) ? requested : latest,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'whoop-mcp', version: '1.0.0' },
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: tools.map((t) => t.definition) })
    case 'tools/call': {
      const call = invocation.safeParse(params)
      if (!call.success) return failure(id, -32602, 'Expected a tool name and optional arguments object')
      const tool = tools.find((t) => t.definition.name === call.data.name)
      if (!tool) return failure(id, -32602, 'Unknown tool')
      try {
        return ok(output(await tool.run(api, call.data.arguments ?? {})))
      } catch (e) {
        const error =
          e instanceof ApiError
            ? e
            : new ApiError('service_error', 'Unable to complete the WHOOP request.', 503)
        const { code, message, status, details } = error
        return ok(output({ error: { code, message, status, details } }, true))
      }
    }
    default:
      return failure(id, -32601, 'Method not found')
  }
}
