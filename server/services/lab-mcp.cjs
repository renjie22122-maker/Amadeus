'use strict';
// Executed INSIDE the offline disposable container. The supervisor and the
// single-use stdio MCP worker share only a fixed protocol and projected flags.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const version = '2025-06-18';
const tool = 'audit_inventory';
const identity = { name: 'amadeus-defensive-lab', version: '1.0.0' };
const rpc = { jsonrpc: '2.0' };
const send = (stream, data) => stream.write(JSON.stringify({ ...rpc, ...data }) + '\n');

function audit({ assets, findings, evidence, credentials }) {
  const count = (rows, i, expected = false) => rows.filter((row) => row[i] === expected).length;
  return {
    assets: assets.length,
    unowned: count(assets, 0),
    outsideScope: count(assets, 1),
    unreviewed: count(assets, 2),
    findings: findings.length,
    open: count(findings, 0, true),
    urgent: findings.filter(([open, high]) => open && high).length,
    unverifiedFixes: findings.filter(([, , fixed, verified]) => fixed && !verified).length,
    missingEvidence: count(findings, 4),
    evidence: evidence.length,
    notRedacted: count(evidence, 0),
    unchecked: count(evidence, 1),
    credentials: credentials.length,
    nonVault: count(credentials, 0),
    plaintext: count(credentials, 1, true),
    notRotated: count(credentials, 2),
  };
}

function worker(inventory) {
  let phase = 0;
  const input = createInterface({ input: process.stdin });
  input.on('line', (line) => {
    const { method, id, jsonrpc, params } = JSON.parse(line);
    if (jsonrpc !== '2.0') throw Error();
    const reply = (result) => send(process.stdout, { id, result });
    if (!phase && method === 'initialize' && params.protocolVersion === version) {
      phase = 1;
      reply({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: identity });
    } else if (phase === 1 && method === 'notifications/initialized' && id === undefined) {
      phase = 2;
    } else if (phase === 2 && method === 'tools/list') {
      phase = 3;
      reply({
        tools: [
          {
            name: tool,
            description: 'Check the projected offline inventory once.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      });
    } else if (
      phase === 3 &&
      method === 'tools/call' &&
      params.name === tool &&
      Object.keys(params.arguments).length === 0
    ) {
      phase = 4;
      const summary = audit(inventory);
      reply({
        structuredContent: summary,
        content: [{ type: 'text', text: JSON.stringify(summary) }],
        isError: false,
      });
      input.close();
    } else {
      send(process.stdout, { id, error: { code: -32600, message: 'Unexpected request' } });
      process.exitCode = 1;
      input.close();
    }
  });
}

async function collect() {
  const child = spawn(process.execPath, ['--disable-proto=throw', __filename, 'worker'], {
    cwd: '/workspace',
    env: { HOME: '/tmp' },
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 6000,
    killSignal: 'SIGKILL',
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(Error())));
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function ask(id, method, params) {
    send(child.stdin, { id, method, params });
    const { value, done } = await lines.next();
    if (done || value.length > 4096) throw Error();
    const r = JSON.parse(value);
    if (r.jsonrpc !== '2.0' || r.id !== id || r.error || !r.result) throw Error();
    return r.result;
  }
  try {
    const hello = await ask(1, 'initialize', {
      protocolVersion: version,
      capabilities: {},
      clientInfo: identity,
    });
    if (
      hello.protocolVersion !== version ||
      hello.serverInfo.name !== identity.name ||
      !hello.capabilities.tools
    )
      throw Error();
    send(child.stdin, { method: 'notifications/initialized' });
    const { tools } = await ask(2, 'tools/list', {});
    if (tools.length !== 1 || tools[0].name !== tool) throw Error();
    const result = await ask(3, 'tools/call', { name: tool, arguments: {} });
    child.stdin.end();
    if (result.isError || !(await lines.next()).done) throw Error();
    await closed;
    return result.structuredContent;
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
}
