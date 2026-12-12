/**
 * 配置解析 / 一键登录路由 / 标签注入的测试。
 * 不依赖运行中的 DSH：ctx 用桩，配置写在临时目录里。
 *
 * 临时目录留给系统清理，测试不做删除操作。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, readJsonFile, resolveConfig } from '../index.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-enter-'))
}

function withHome(dir, fn) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

/** 桩 ctx：记录注册的路由和 index 变换器。 */
function stubContext() {
  const routes = []
  const taps = []
  return {
    routes,
    taps,
    ctx: {
      effect: (register) => register(),
      logger: { info() {} },
      webServer: {
        protocol: 'http:',
        register: (route) => { routes.push(route); return () => {} },
        tapIndex: (transform) => { taps.push(transform); return () => {} },
      },
      connection: { authenticatedUrl: (base) => `${base}?token=TEST_TOKEN` },
    },
  }
}

function call(handler, { method = 'GET', url = '/__enter?k=abc', host = '192.168.1.10:8099' } = {}) {
  return new Promise((resolve) => {
    const out = { status: 0, headers: {}, body: '' }
    handler({ method, url, headers: host === null ? {} : { host } }, {
      writeHead(status, headers) { out.status = status; out.headers = headers ?? {} },
      end(chunk) { out.body = chunk === undefined ? '' : String(chunk); resolve(out) },
    })
  })
}

test('readJsonFile 兼容 BOM', () => {
  const dir = tempHome()
  const file = path.join(dir, 'c.json')

  fs.writeFileSync(file, '{"secret":"PLAIN"}')
  assert.equal(readJsonFile(file).secret, 'PLAIN')

  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"secret":"BOM8"}')]))
  assert.equal(readJsonFile(file).secret, 'BOM8', 'UTF-8 BOM（PowerShell 5.1 的 Set-Content -Encoding UTF8）')

  fs.writeFileSync(file, Buffer.from('\uFEFF{"secret":"U16"}', 'utf16le'))
  assert.equal(readJsonFile(file).secret, 'U16', 'UTF-16LE BOM（Out-File 默认）')
})

test('resolveConfig 外部文件优先于 bundle', () => {
  const dir = tempHome()
  fs.writeFileSync(path.join(dir, 'dsh-enter.json'), JSON.stringify({ secret: 'FILE', lanProxy: '1.2.3.4:8099', label: 'A' }))

  withHome(dir, () => {
    const resolved = resolveConfig({ secret: 'BUNDLE', lanProxy: '', label: '' })
    assert.equal(resolved.secret, 'FILE')
    assert.equal(resolved.lanProxy, '1.2.3.4:8099')
    assert.equal(resolved.label, 'A')
    assert.equal(resolved.source, 'file')
  })
})

test('resolveConfig 无外部文件时回落到 bundle，空字符串视为未设置', () => {
  const dir = tempHome()
  withHome(dir, () => {
    assert.equal(resolveConfig({ secret: 'BUNDLE' }).secret, 'BUNDLE')
    assert.equal(resolveConfig({ secret: 'BUNDLE' }).source, 'bundle')
    assert.equal(resolveConfig({ secret: '   ' }).secret, '')
    assert.equal(resolveConfig({}).secret, '')
    assert.equal(resolveConfig({}).source, 'none')
  })
})

test('/__enter 用配置里的口令返回 303', async () => {
  const dir = tempHome()
  fs.writeFileSync(path.join(dir, 'dsh-enter.json'), JSON.stringify({ secret: 'abc' }))

  await withHome(dir, async () => {
    const { ctx, routes } = stubContext()
    apply(ctx, {})
    assert.equal(routes.length, 1)
    assert.equal(routes[0].kind, 'exact')
    assert.equal(routes[0].path, '/__enter')

    const ok = await call(routes[0].handler)
    assert.equal(ok.status, 303)
    assert.equal(ok.headers.location, 'http://192.168.1.10:8099/?token=TEST_TOKEN')

    const bad = await call(routes[0].handler, { url: '/__enter?k=wrong' })
    assert.equal(bad.status, 401)

    const post = await call(routes[0].handler, { method: 'POST' })
    assert.equal(post.status, 405)

    const noHost = await call(routes[0].handler, { host: null })
    assert.equal(noHost.status, 400)
  })
})

test('/__enter 未配置口令时失败关闭（503）', async () => {
  const dir = tempHome()
  await withHome(dir, async () => {
    const { ctx, routes } = stubContext()
    apply(ctx, {})
    const response = await call(routes[0].handler, { url: '/__enter' })
    assert.equal(response.status, 503)
  })
})

test('https 监听时跳转地址也用 https', async () => {
  const dir = tempHome()
  fs.writeFileSync(path.join(dir, 'dsh-enter.json'), JSON.stringify({ secret: 'abc' }))
  await withHome(dir, async () => {
    const { ctx, routes } = stubContext()
    ctx.webServer.protocol = 'https:'
    apply(ctx, {})
    const response = await call(routes[0].handler)
    assert.equal(response.headers.location, 'https://192.168.1.10:8099/?token=TEST_TOKEN')
  })
})

test('label 注入到 </head> 之前，且脚本语法正确', async () => {
  const dir = tempHome()
  fs.writeFileSync(path.join(dir, 'dsh-enter.json'), JSON.stringify({ secret: 'abc', label: '生产-A' }))
  await withHome(dir, async () => {
    const { ctx, taps } = stubContext()
    apply(ctx, {})
    assert.equal(taps.length, 1)

    const html = '<!doctype html><html><head><title>DeepSeek Harness</title></head><body><div id="root"></div></body></html>'
    const out = taps[0](html)
    assert.ok(out.includes('生产-A'))
    assert.ok(out.indexOf('</script>') < out.indexOf('</head>'), '注入在 </head> 之前')
    assert.ok(out.includes('<title>DeepSeek Harness</title>'), '原始 title 不被破坏')

    const script = out.match(/<script>([\s\S]*?)<\/script>/)[1]
    // new Function 只编译不执行，用于在无浏览器环境下验证语法
    assert.doesNotThrow(() => new Function(script))
  })
})

test('label 为空时不注册 index 变换器', async () => {
  const dir = tempHome()
  await withHome(dir, async () => {
    const { ctx, taps } = stubContext()
    apply(ctx, { label: '' })
    assert.equal(taps.length, 0)
  })
})

test('ctx.logger 缺失时日志仍写到 console（否则诊断永远看不见）', () => {
  const dir = tempHome()
  fs.writeFileSync(path.join(dir, 'dsh-enter.json'), JSON.stringify({ secret: 'abc' }))

  const captured = []
  const original = console.warn
  console.warn = (message) => { captured.push(String(message)) }
  try {
    withHome(dir, () => {
      const { ctx } = stubContext()
      delete ctx.logger
      apply(ctx, {})
    })
  } finally {
    console.warn = original
  }

  assert.ok(captured.length > 0, '应当回落到 console.warn')
  assert.ok(captured.every((line) => line.startsWith('dsh-enter')), `统一前缀，实际：${JSON.stringify(captured)}`)
})
