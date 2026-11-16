/**
 * lanProxy 的测试。用本地假上游代替真实 DSH，
 * 不依赖任何运行中的服务。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'

import { createLanProxy } from '../index.js'

/** 取一个空闲端口（分配后立刻释放）。 */
async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** 假上游：记录收到的头，并按路径给出不同响应。 */
async function startUpstream() {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: { ...req.headers } })
    if (req.url.startsWith('/redirect')) {
      res.writeHead(303, {
        location: './',
        'set-cookie': ['dsh-auth-test=v1.payload.sig; Path=/; HttpOnly'],
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('upstream-ok')
  })
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: { ...req.headers }, upgrade: true })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.destroy()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, seen, port: server.address().port }
}

async function startProxy(upstreamPort) {
  const port = await freePort()
  const proxy = createLanProxy({
    listenHost: '127.0.0.1',
    listenPort: port,
    targetPort: upstreamPort,
    publicAuthority: `127.0.0.1:${port}`,
    log: () => {},
  })
  await new Promise((resolve) => proxy.server.once('listening', resolve))
  return { proxy, port }
}

function rawUpgrade(port, headers) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${headers}\r\n`)
    })
    let buffer = ''
    const timer = setTimeout(() => { socket.destroy(); resolve('timeout') }, 4000)
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      if (buffer.includes('\r\n')) {
        clearTimeout(timer)
        socket.destroy()
        resolve(buffer.split('\r\n')[0])
      }
    })
    socket.on('error', (error) => { clearTimeout(timer); resolve(`error: ${error.message}`) })
  })
}

test('入口把 Host 改写成回环', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/probe`)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'upstream-ok')
    assert.equal(upstream.seen[0].headers.host, `127.0.0.1:${upstream.port}`)
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('同源的 Origin / Referer 一起改写，跨源的不动', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  const publicAuthority = `127.0.0.1:${port}`
  const upstreamAuthority = `127.0.0.1:${upstream.port}`
  try {
    await fetch(`http://127.0.0.1:${port}/a`, {
      headers: { origin: `http://${publicAuthority}`, referer: `http://${publicAuthority}/page` },
    })
    // 围栏比较的是 .host，规范化产生的尾斜杠不影响判定
    assert.equal(new URL(upstream.seen[0].headers.origin).host, upstreamAuthority)
    assert.equal(new URL(upstream.seen[0].headers.referer).host, upstreamAuthority)

    await fetch(`http://127.0.0.1:${port}/b`, { headers: { origin: 'http://evil.example' } })
    assert.equal(upstream.seen[1].headers.origin, 'http://evil.example', '跨源 Origin 原样转发')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('3xx 换成 200 中转页：目标改写、保留 set-cookie、不泄漏 Location', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  const publicAuthority = `127.0.0.1:${port}`
  try {
    const response = await fetch(`http://127.0.0.1:${port}/redirect`, { redirect: 'manual' })
    assert.equal(response.status, 200, '不透传 303')
    assert.equal(response.headers.get('location'), null, '不保留 Location')
    assert.match(response.headers.get('content-type') ?? '', /text\/html/)
    assert.ok((response.headers.getSetCookie?.() ?? []).some((c) => c.startsWith('dsh-auth-')), 'set-cookie 要保留')

    const body = await response.text()
    const target = body.match(/location\.replace\("([^"]+)"\)/)?.[1]
    assert.ok(target, '中转页要带跳转目标')
    assert.ok(target.startsWith(`http://${publicAuthority}/`), `目标要对应用对外地址，实际 ${target}`)
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('升级请求同时改写 Host 和 Origin', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  try {
    const status = await rawUpgrade(port, `Origin: http://127.0.0.1:${port}\r\n`)
    assert.match(status, /^HTTP\/1\.1 101/, `实际：${status}`)

    const upgraded = upstream.seen.find((entry) => entry.upgrade)
    assert.equal(upgraded.headers.host, `127.0.0.1:${upstream.port}`, 'Host 要改写')
    assert.equal(
      new URL(upgraded.headers.origin).host,
      `127.0.0.1:${upstream.port}`,
      'Origin 要改写（只改 Host 会被围栏拒成 403）',
    )
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})
