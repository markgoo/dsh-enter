/**
 * lanProxy 的测试。用本地假上游代替真实 DSH，不依赖任何运行中的服务。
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

/** 假上游：记录收到的头，按路径给不同响应。 */
async function startUpstream() {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: { ...req.headers }, upgrade: false })
    if (req.url.startsWith('/redirect')) {
      res.writeHead(303, {
        location: './',
        'set-cookie': ['dsh-auth-test=v1.payload.sig; Path=/; HttpOnly'],
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    if (req.url.startsWith('/forbidden')) {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('forbidden')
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

async function startProxy(upstreamPort, extra = {}) {
  const port = extra.listenPort ?? await freePort()
  const proxy = createLanProxy({
    listenHost: '127.0.0.1',
    listenPort: port,
    targetPort: extra.targetPort ?? upstreamPort,
    publicAuthority: `127.0.0.1:${port}`,
    log: extra.log ?? (() => {}),
  })
  await new Promise((resolve) => proxy.server.once('listening', resolve))
  return { proxy, port, publicAuthority: `127.0.0.1:${port}` }
}

/** 用 http.request，便于伪造 Host（fetch 不允许改 Host）。 */
function request(port, pathname, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

function rawUpgrade(port, extraHeaders) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /ws HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' + extraHeaders + '\r\n')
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
    const response = await request(port, '/probe', { host: `127.0.0.1:${port}` })
    assert.equal(response.status, 200)
    assert.equal(response.body, 'upstream-ok')
    assert.equal(upstream.seen[0].headers.host, `127.0.0.1:${upstream.port}`)
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('Origin / Referer 按配置 authority 改写，跨源原样转发', async () => {
  const upstream = await startUpstream()
  const { proxy, port, publicAuthority } = await startProxy(upstream.port)
  const upstreamAuthority = `127.0.0.1:${upstream.port}`
  try {
    await request(port, '/a', {
      host: publicAuthority,
      origin: `http://${publicAuthority}`,
      referer: `http://${publicAuthority}/page`,
    })
    // 围栏比较 .host，规范化产生的尾斜杠不影响判定
    assert.equal(new URL(upstream.seen[0].headers.origin).host, upstreamAuthority)
    assert.equal(new URL(upstream.seen[0].headers.referer).host, upstreamAuthority)

    await request(port, '/b', { host: publicAuthority, origin: 'http://evil.example' })
    assert.equal(upstream.seen[1].headers.origin, 'http://evil.example', '跨源 Origin 原样转发')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('用别名 authority 访问时也改写 Origin（缺陷回归）', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  const upstreamAuthority = `127.0.0.1:${upstream.port}`
  const alias = 'aisrv:8099'
  try {
    await request(port, '/api/x', { host: alias, origin: `http://${alias}` })
    assert.equal(upstream.seen[0].headers.origin, `http://${upstreamAuthority}/`,
      '客户端用主机名访问时，Origin 必须跟着改，否则围栏判跨站 → 403')
    assert.equal(upstream.seen[0].headers.host, upstreamAuthority)
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('客户端不带端口访问时也改写 Origin', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  const upstreamAuthority = `127.0.0.1:${upstream.port}`
  const bare = '192.168.1.10'
  try {
    await request(port, '/api/x', { host: bare, origin: `http://${bare}` })
    assert.equal(new URL(upstream.seen[0].headers.origin).host, upstreamAuthority)
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('Origin 不带端口但请求带端口，仍识别为同源（非标准客户端回归）', async () => {
  // 实测场景：自绘 WebView / 端口映射的客户端发 Origin: http://192.168.1.10
  // 而实际访问的是 :<port>，按 host:port 全等比对会漏改 → 围栏判跨站 → 403。
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  const upstreamAuthority = `127.0.0.1:${upstream.port}`
  try {
    const response = await request(port, '/api/dsws', {
      host: `192.168.1.10:${port}`,
      origin: 'http://192.168.1.10',
    }, 'POST')
    assert.equal(response.status, 200)
    assert.equal(new URL(upstream.seen[0].headers.origin).host, upstreamAuthority,
      '不带端口的同源 Origin 必须被改写，否则所有 POST 都会 403')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('别的 hostname 的 Origin 不改写（安全性不放宽）', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  try {
    await request(port, '/api/x', { host: `192.168.1.10:${port}`, origin: 'http://rebind.evil.example' })
    assert.equal(upstream.seen[0].headers.origin, 'http://rebind.evil.example',
      '跨 hostname 必须原样透传，交给上游围栏拒绝')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('同 hostname 但陌生端口的 Origin 不改写', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  try {
    await request(port, '/api/x', { host: `192.168.1.10:${port}`, origin: 'http://192.168.1.10:8080' })
    assert.equal(upstream.seen[0].headers.origin, 'http://192.168.1.10:8080',
      '只接受「无端口 / 本代理端口 / 请求端口」，别的端口不认')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('3xx 换成 200 中转页：目标用客户端自己的 authority，保留 set-cookie', async () => {
  const upstream = await startUpstream()
  const { proxy, port, publicAuthority } = await startProxy(upstream.port)
  const alias = 'aisrv:8099'
  try {
    const response = await request(port, '/redirect', { host: alias })
    assert.equal(response.status, 200, '不透传 303')
    assert.equal(response.headers.location, undefined, '不保留 Location')
    assert.match(response.headers['content-type'] ?? '', /text\/html/)
    assert.ok((response.headers['set-cookie'] ?? []).some((c) => c.startsWith('dsh-auth-')), 'set-cookie 要保留')

    const target = response.body.match(/location\.replace\("([^"]+)"\)/)?.[1]
    assert.ok(target, '中转页要带跳转目标')
    assert.ok(target.startsWith(`http://${alias}/`), `目标要停在客户端用的名字上，实际 ${target}`)
    assert.ok(!target.includes(publicAuthority), '不应把客户端拽到配置里的另一个地址')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('targetPort 支持函数：按请求实时解析真实端口', async () => {
  const upstream = await startUpstream()
  let resolved = 0
  const { proxy, port } = await startProxy(upstream.port, {
    targetPort: () => { resolved += 1; return upstream.port },
  })
  try {
    const response = await request(port, '/probe', { host: `127.0.0.1:${port}` })
    assert.equal(response.status, 200)
    assert.ok(resolved >= 1, '应当调用端口解析函数')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('上游 403 时记录诊断日志', async () => {
  const upstream = await startUpstream()
  const lines = []
  const { proxy, port, publicAuthority } = await startProxy(upstream.port, { log: (line) => lines.push(line) })
  try {
    const response = await request(port, '/forbidden', {
      host: publicAuthority,
      origin: `http://${publicAuthority}`,
      'sec-fetch-site': 'same-origin',
    })
    assert.equal(response.status, 403)
    const diagnostic = lines.find((line) => line.includes('上游 403'))
    assert.ok(diagnostic, `应当记录一条 403 诊断，实际日志：${JSON.stringify(lines)}`)
    assert.match(diagnostic, /GET \/forbidden/, '诊断要带方法和路径')
    assert.match(diagnostic, /客户端 Host=/)
    assert.match(diagnostic, /→ 转发 Host=/)
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})

test('升级请求同时改写 Host 和 Origin（别名 authority）', async () => {
  const upstream = await startUpstream()
  const { proxy, port } = await startProxy(upstream.port)
  const upstreamAuthority = `127.0.0.1:${upstream.port}`
  const alias = 'aisrv:8099'
  try {
    const status = await rawUpgrade(port, `Host: ${alias}\r\nOrigin: http://${alias}\r\n`)
    assert.match(status, /^HTTP\/1\.1 101/, `实际：${status}`)

    const upgraded = upstream.seen.find((entry) => entry.upgrade)
    assert.equal(upgraded.headers.host, upstreamAuthority, 'Host 要改写')
    assert.equal(new URL(upgraded.headers.origin).host, upstreamAuthority,
      'Origin 要改写（只改 Host 会被围栏拒成 403）')
  } finally {
    await proxy.close()
    upstream.server.close()
  }
})
