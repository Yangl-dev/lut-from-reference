#!/usr/bin/env node
// MCP server over stdio, for Claude Desktop, Codex and other MCP clients.
// It speaks the current protocol (2026-07-28: every request names its version)
// and the older ones that open with an initialize handshake.
// It answers with file paths and numbers. It never sends pictures.
import process from 'node:process';
import { explain, makeLut, previewLut, VERSION } from '../skills/lut-from-reference/scripts/lib/core.mjs';
import { ADJUSTMENTS, COLORS } from '../skills/lut-from-reference/scripts/lib/grade.mjs';

const MODERN = ['2026-07-28'];
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META = 'io.modelcontextprotocol/';
const SERVER = { name: 'lut-from-reference', title: 'LUT from reference', version: VERSION };

const INSTRUCTIONS =
  'Makes color-grading LUTs (.cube) on the user\'s own computer. Work with full file paths. ' +
  'If the user pasted a picture into the chat, ask where that file is on disk. ' +
  'Do not open or attach the pictures yourself; give the user the paths from the result and let them look.';

const file = (description) => ({ type: 'string', description });
const footage = file('Full path of the user\'s own video, or of a still frame from it. Video files need a Mac or ffmpeg.');
const time = { type: 'number', minimum: 0, description: 'Which moment of the video to use, in seconds. make_lut matches the LUT to that frame, so another moment gives another LUT. frame_time_seconds in the result is the moment that was really used.' };
const outputDir = file('Full path of the folder to save in. Leave out to save next to the footage.');
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'make_lut',
    title: 'Make a LUT',
    description:
      'Make a 33-point .cube LUT that gives the user\'s footage the look of a reference picture, or a look the user described in words, or both. ' +
      'With footage it also saves a before/after picture of one frame. Always pass footage when the user has any: the match depends on it. ' +
      'For a look in words, translate it into the adjustment numbers; 0.3 is a visible step, above 0.7 is strong. ' +
      'Needs full file paths on the user\'s computer. Returns paths and numbers, never pictures.',
    inputSchema: {
      type: 'object',
      properties: {
        reference: file('Full path of the picture whose look the user wants (JPEG, PNG, HEIC and others). Optional if adjustments are given.'),
        footage,
        time,
        strength: { type: 'number', minimum: 0, maximum: 1, description: '1 is the full look (default) and the most there is, 0.5 is half of it, 0 changes nothing. For a stronger look, keep 1 and add contrast or saturation. Adjustments on top of a reference count in full, whatever the strength is.' },
        name: { type: 'string', description: 'Short name for the files.' },
        output_dir: outputDir,
        ...Object.fromEntries(Object.entries(ADJUSTMENTS).map(([key, v]) => [key, { type: 'number', minimum: v.min, maximum: v.max, description: v.about }])),
        shadow_color: { type: 'string', enum: Object.keys(COLORS), description: 'Color to tint the dark areas with.' },
        highlight_color: { type: 'string', enum: Object.keys(COLORS), description: 'Color to tint the bright areas with.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Make a LUT', ...annotations },
    run: makeLut,
  },
  {
    name: 'preview_lut',
    title: 'Preview a LUT',
    description:
      'Apply an existing 3D .cube file to one frame of the user\'s footage and save a before/after picture. ' +
      'Use it to check a LUT on another clip. Returns paths and numbers, never pictures.',
    inputSchema: {
      type: 'object',
      properties: { lut: file('Full path of the .cube file.'), footage, time, output_dir: outputDir },
      required: ['lut', 'footage'],
      additionalProperties: false,
    },
    annotations: { title: 'Preview a LUT', ...annotations },
    run: previewLut,
  },
];
const listed = TOOLS.map(({ run, ...tool }) => tool);

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function callTool(params) {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) throw new RpcError(-32602, `Unknown tool: ${params.name}`);
  try {
    return { content: [{ type: 'text', text: JSON.stringify(tool.run(params.arguments ?? {}), null, 2) }], isError: false };
  } catch (e) {
    return { content: [{ type: 'text', text: explain(e) }], isError: true };
  }
}

let handshake = false;

function answer(method, params) {
  if (method === 'initialize') {
    handshake = true;
    const protocolVersion = LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0];
    return { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS };
  }
  if (method === 'ping') return {};

  const meta = params._meta ?? {};
  const version = meta[`${META}protocolVersion`];
  if (version === undefined && !handshake) {
    throw new RpcError(-32602, `Missing ${META}protocolVersion in _meta. Supported: ${MODERN.join(', ')}. Older clients start with initialize.`);
  }
  if (version !== undefined) {
    if (!MODERN.includes(version)) throw new RpcError(-32022, 'Unsupported protocol version', { supported: MODERN, requested: version });
    if (typeof meta[`${META}clientCapabilities`] !== 'object') throw new RpcError(-32602, `Missing ${META}clientCapabilities in _meta.`);
  }
  const modern = (result, cache) =>
    version === undefined
      ? result
      : { resultType: 'complete', ...result, ...(cache && { ttlMs: 3600000, cacheScope: 'public' }), _meta: { [`${META}serverInfo`]: SERVER } };

  if (method === 'server/discover' && version !== undefined) {
    return modern({ supportedVersions: MODERN, capabilities: { tools: {} }, instructions: INSTRUCTIONS }, true);
  }
  if (method === 'tools/list') return modern({ tools: listed }, true);
  if (method === 'tools/call') return modern(callTool(params), false);
  throw new RpcError(-32601, `Method not found: ${method}`);
}

function handle(message) {
  if (message === null || typeof message !== 'object' || typeof message.method !== 'string') {
    // Replies to us are not expected; anything else without a method is broken.
    if (message && typeof message === 'object' && ('result' in message || 'error' in message)) return null;
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  }
  const { id, method, params } = message;
  if (id === undefined || id === null) return null; // a notification
  try {
    return { jsonrpc: '2.0', id, result: answer(method, params ?? {}) };
  } catch (e) {
    if (e instanceof RpcError) return { jsonrpc: '2.0', id, error: { code: e.code, message: e.message, ...(e.data && { data: e.data }) } };
    return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } };
  }
}

function receive(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  if (!Array.isArray(message)) return handle(message);
  const replies = message.map(handle).filter(Boolean); // batches exist in 2025-03-26
  return replies.length ? replies : null;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    const reply = line && receive(line);
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
});
// Nothing keeps the process alive once the client closes the input.
process.stdout.on('error', () => process.exit(0));
