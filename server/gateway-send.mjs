/**
 * Calls one tool on an MCP stdio server and returns its text: how Agentville itself sends an
 * owner-approved message as the gateway (gateway v2), with no model in the loop.
 * - The child gets PATH plus the given env only, never the rest of this process's environment.
 * - Its stderr is discarded and errors are fixed strings: server diagnostics can carry credentials.
 * - The child is always stopped (SIGTERM, then SIGKILL after 2 s) once there is an answer or on timeout.
 */
import { spawn } from 'node:child_process'

export async function callTool({ command, args = [], env = {}, cwd, tool, input, timeoutMs = 30000 }) {
  let child
  try {
    child = spawn(command, args, { cwd, env: { PATH: process.env.PATH, ...env }, stdio: 'pipe' })
  } catch {
    return { ok: false, error: 'Cannot start MCP server' }
  }
  return new Promise((resolve) => {
    let done = false, id = 1, buffer = ''
    const timer = setTimeout(() => fail('MCP timeout'), timeoutMs)
    function finish(result) {
      if (done) return
      done = true
      clearTimeout(timer)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
        child.once('exit', () => clearTimeout(kill))
        child.kill('SIGTERM')
      }
      resolve(result)
    }
    function fail(error) { finish({ ok: false, error }) }
    function send(message) {
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') } catch { fail('Cannot send MCP request') }
    }
    child.on('error', () => fail('MCP server error'))
    child.on('close', () => fail('MCP server closed'))
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('error', () => fail('MCP pipe error'))
    child.stderr.resume()
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (done) return
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg?.id !== id || msg.method !== undefined) continue
        if (msg.error) return fail('MCP request failed')
        const result = msg.result
        if (!result || typeof result !== 'object') return fail('Invalid MCP response')
        if (id === 1) {
          id = 2
          send({ method: 'notifications/initialized' })
          send({ id, method: 'tools/call', params: { name: tool, arguments: input } })
          continue
        }
        if (!Array.isArray(result.content)) return fail('Invalid MCP tool result')
        const text = result.content.map((part) => part?.text).filter((t) => typeof t === 'string').join('\n')
        finish({ ok: true, text, isError: result.isError === true, ...(result.structuredContent !== undefined && { structured: result.structuredContent }) })
      }
    })
    send({ id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agentville-gateway', version: '1' } } })
  })
}
