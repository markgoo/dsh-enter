/**
 * dsh-enter —— 一键登录入口 + 可选的内网端口转发
 *
 * 配置放在包外面（默认 %DSH_HOME%\dsh-enter.json 或 ~/.dsh/dsh-enter.json），
 * 这样重装 / 更新 / 整目录复制插件都不会把口令冲回占位符。
 * cordis.patch.yml 里的 secret / lanProxy 只作为兜底。
 *
 * 背景：
 *   DSH 的浏览器认证是「启动 token 换签名 cookie」。token 每进程随机生成，
 *   而且 DSH-X 已经把日志里的 token 打码了（token=***），所以进程外部拿不到。
 *   插件跑在 DSH 进程内部，可以直接问 connection 服务要。
 *
 * 两个独立功能：
 *   1. /__enter?k=<secret>  ->  303 到带 token 的地址（一键登录）
 *   2. lanProxy（可选）      ->  在指定地址上开一个反向代理转发到回环
 *
 * 为什么 lanProxy 是「HTTP 代理 + 改写 Host」而不是裸 TCP 转发：
 *   DSH 的 /api 有防 DNS rebinding 围栏，局域网 Host 原样过去会被 403。
 *   入口把 Host（以及同源的 Origin/Referer）改写成回环，出口把 Location 改回来。
 *   认证本身（token + cookie）完全不碰，所以不需要 --trusted-host。
 */

import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-enter'
export const inject = ['webServer', 'connection']

const LOOPBACK = '127.0.0.1'
const LAN_PROXY_PATTERN = /^([^\s:]+):(\d{1,5})$/
const CONFIG_FILE_NAME = 'dsh-enter.json'

/** 外部配置文件路径：显式 config.configFile > $DSH_HOME > ~/.dsh */
export function configFilePath(config) {
  const explicit = typeof config?.configFile === 'string' ? config.configFile.trim() : ''
  if (explicit !== '') return explicit
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(home, CONFIG_FILE_NAME)
}

/** 空字符串视为「没设置」，好让外部文件缺失时能回落到 cordis.patch.yml。 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 读 JSON 配置文件，兼容 BOM。
 * Windows PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写 UTF-8 BOM，
 * `Out-File` 默认写 UTF-16LE —— 两者都会让 JSON.parse 直接失败，
 * 表现出来却是「配置没生效」的 503，极难排查。这里统一收拾掉。
 */
export function readJsonFile(file) {
  const buffer = fs.readFileSync(file)
  let text
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    text = buffer.toString('utf16le')
  } else {
    text = buffer.toString('utf8')
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return JSON.parse(text)
}

/**
 * 合并配置：外部 JSON 优先，cordis.patch.yml 兜底。
 * @returns {{ secret: string, lanProxy: string, file: string, source: 'file' | 'bundle' | 'none' }}
 */
export function resolveConfig(config, log = () => {}) {
  const file = configFilePath(config)
  let external
  try {
    external = readJsonFile(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`dsh-enter: ${file} 读取失败（${error.message}），忽略`)
    external = undefined
  }

  const fromBundle = {
    secret: nonEmptyString(config?.secret),
    lanProxy: nonEmptyString(config?.lanProxy),
    label: nonEmptyString(config?.label),
  }
  const fromFile = external !== null && typeof external === 'object'
    ? {
        secret: nonEmptyString(external.secret),
        lanProxy: nonEmptyString(external.lanProxy),
        label: nonEmptyString(external.label),
      }
    : {}

  const secret = fromFile.secret ?? fromBundle.secret ?? ''
  const lanProxy = fromFile.lanProxy ?? fromBundle.lanProxy ?? ''
  const label = fromFile.label ?? fromBundle.label ?? ''
  const source = fromFile.secret !== undefined || fromFile.lanProxy !== undefined || fromFile.label !== undefined
    ? 'file'
    : (fromBundle.secret !== undefined || fromBundle.lanProxy !== undefined || fromBundle.label !== undefined ? 'bundle' : 'none')
  return { secret, lanProxy, label, file, source }
}

/**
 * 注入到每个页面 <head> 的小脚本：给标题加前缀，并把左上角的品牌文字换成同一个标签。
 *
 * 为什么是注入而不是客户端插件：DSH 的品牌是客户端插槽（sidebar.brand.mark /
 * .brand.name），要正经替换得写客户端 bundle。注入脚本不需要构建流程，
 * 代价是 LOGO 那块靠 CSS module 类名（含 brandName 前缀）定位，属于尽力而为。
 *
 * 标题部分用覆写 document.title 的 setter 实现：客户端会不断改标题（切换会话等），
 * 只在初始化时改一次会被覆盖掉。
 */
function labelScript(label) {
  const json = JSON.stringify(label).replaceAll('<', '\\u003c')
  return '<script>(() => {'
    + `const LABEL = ${json};`
    + 'const SEP = " · ";'
    + 'const desc = Object.getOwnPropertyDescriptor(Document.prototype, "title");'
    + 'const paint = (value) => {'
    + '  if (desc && desc.set) desc.set.call(document, LABEL + SEP + String(value));'
    + '};'
    + 'const prefixTitle = () => {'
    + '  const current = desc ? desc.get.call(document) : document.title;'
    + '  if (typeof current === "string" && current !== "" && !current.startsWith(LABEL)) paint(current);'
    + '};'
    + 'if (desc && desc.set && desc.get) {'
    + '  Object.defineProperty(document, "title", {'
    + '    configurable: true,'
    + '    get() { return desc.get.call(document); },'
    + '    set(value) { paint(value); },'
    + '  });'
    + '}'
    + 'if (document.readyState === "loading") {'
    + '  document.addEventListener("DOMContentLoaded", prefixTitle, { once: true });'
    + '} else { prefixTitle(); }'
    + 'const paintBrand = () => {'
    + '  for (const node of document.querySelectorAll("[class*=brandName]")) {'
    + '    if (node.textContent !== LABEL) node.textContent = LABEL;'
    + '  }'
    + '};'
    + 'const start = () => {'
    + '  paintBrand();'
    + '  try {'
    + '    new MutationObserver(paintBrand).observe(document.body || document.documentElement, { childList: true, subtree: true });'
    + '  } catch (error) { /* 观察失败就算了，标题不受影响 */ }'
    + '};'
    + 'if (document.body) start();'
    + 'else document.addEventListener("DOMContentLoaded", start, { once: true });'
    + '})()</script>'
}

function injectLabel(html, label) {
  const marker = '</head>'
  const at = html.lastIndexOf(marker)
  if (at === -1) return html
  return html.slice(0, at) + labelScript(label) + html.slice(at)
}

/** 解析 "地址:端口"；空值表示不启用。 */
export function parseLanProxy(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (text === '') return null
  const matched = LAN_PROXY_PATTERN.exec(text)
  if (matched === null) return { error: `lanProxy 格式应为 "地址:端口"，收到 ${JSON.stringify(text)}` }
  const port = Number(matched[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: `lanProxy 端口不合法：${matched[2]}` }
  return { host: matched[1], port }
}

/**
 * 中转页：把 303/302 换成 200 的 HTML，用 location.replace 跳转。
 *
 * 为什么不像普通代理那样直接透传 3xx：DSH-X 自带的 lan-proxy 就是这么做的
 * （见其 LOGIN_BOUNCE_HTML 与「中转页：location.replace 同时把带 token 的地址
 * 从历史记录里换掉」的注释），而那套在 iOS Safari 上是验证可用的。
 * 直接透传 303 时，iOS 面对带超长 ?token= 的跳转链会把它当文件下载。
 *
 * 顺带的好处：token 不会留在浏览器历史里。
 */
function bouncePage(target) {
  const href = target.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  const js = JSON.stringify(target).replaceAll('<', '\\u003c')
  return '<!doctype html><meta charset="utf-8"><title>DSH</title>'
    + `<script>location.replace(${js})</script>`
    + `<noscript><meta http-equiv="refresh" content="0;url=${href}"></noscript>`
    + `<a href="${href}">继续</a>`
}

/**
 * 在 listenHost:listenPort 上转发到 127.0.0.1:<targetPort>。
 *
 * 改写基准是「本次请求自己的 Host」，不是配置里的 publicAuthority：
 * 客户端可能用主机名、不带端口、或反代后的别名访问，只认配置值会漏改 Origin，
 * 被 DSH 的 Host/Origin 围栏判成跨站 —— 页面能开，但所有 POST /api/* 和
 * WebSocket 一律 403。publicAuthority 只作为「请求没有 Host 头」时的兜底。
 *
 * @param targetPort 端口，或返回端口的函数（DSH 的真实监听端口在插件启动时未必已确定）
 */
export function createLanProxy({ listenHost, listenPort, targetPort, publicAuthority, log = () => {} }) {
  const resolveTargetPort = typeof targetPort === 'function' ? targetPort : () => targetPort
  const fallbackAuthority = String(publicAuthority).toLowerCase()

  /** 客户端这次用的 authority：请求自己的 Host 优先。 */
  const requestAuthority = (req) => {
    const host = req.headers.host
    return typeof host === 'string' && host !== '' ? host.toLowerCase() : fallbackAuthority
  }

  /** 把 authority 拆成 hostname / port；解析不了就给空值。 */
  const splitAuthority = (authority) => {
    try {
      const url = new URL(`http://${authority}`)
      return { hostname: url.hostname.toLowerCase(), port: url.port }
    } catch {
      return { hostname: '', port: '' }
    }
  }

  /**
   * 判断一个 Origin/Referer 的 authority 是否属于「本机」。
   *
   * 不能按 host:port 全等比较：有些客户端（自绘 WebView、端口映射、反代）
   * 发来的 Origin 不带端口（`http://192.168.1.10`），而它实际访问的是 `:8099`。
   * 全等比对认不出来 → 不改写 → 围栏判跨站 → 所有 POST / WebSocket 403。
   *
   * 规则：hostname 必须匹配，且端口为空、等于本代理端口、或等于请求/配置里的端口。
   * 别的 hostname（含 DNS rebinding 域名）依然不匹配，原样透传后仍被围栏拒绝，
   * 安全性不放宽。
   */
  const isOwnAuthority = (candidate, authority, listenPort) => {
    const expected = [splitAuthority(authority), splitAuthority(fallbackAuthority)]
      .filter((entry) => entry.hostname !== '')
    if (expected.length === 0) return false
    if (!expected.some((entry) => entry.hostname === candidate.hostname)) return false
    const allowedPorts = new Set(['', String(listenPort)])
    for (const entry of expected) {
      if (entry.port !== '') allowedPorts.add(entry.port)
    }
    return allowedPorts.has(candidate.port)
  }

  /** 同源头（Origin / Referer）改写成回环；基准是本请求 authority，配置值兜底。 */
  const rewriteSameOriginHeader = (value, authority, upstreamAuthority) => {
    if (typeof value !== 'string' || value === '') return value
    try {
      const url = new URL(value)
      const candidate = { hostname: url.hostname.toLowerCase(), port: url.port }
      if (isOwnAuthority(candidate, authority, listenPort)) {
        url.host = upstreamAuthority
        return url.href
      }
    } catch {
      // 无法解析就原样转发
    }
    return value
  }

  /** 把上游的 Location 解析成客户端当前正在用的那个 authority。 */
  const publicLocation = (rawLocation, requestUrl, authority, upstreamAuthority) => {
    try {
      const absolute = new URL(rawLocation, `http://${upstreamAuthority}${requestUrl ?? '/'}`)
      absolute.host = authority
      return absolute.href
    } catch {
      return rawLocation
    }
  }

  const server = http.createServer((req, res) => {
    const targetPort = resolveTargetPort()
    const upstreamAuthority = `${LOOPBACK}:${targetPort}`
    const authority = requestAuthority(req)
    const headers = { ...req.headers }
    headers.host = upstreamAuthority
    for (const key of ['origin', 'referer']) {
      if (headers[key] !== undefined) headers[key] = rewriteSameOriginHeader(headers[key], authority, upstreamAuthority)
    }
    if (req.socket.remoteAddress !== undefined) headers['x-forwarded-for'] = req.socket.remoteAddress

    const upstream = http.request(
      { host: LOOPBACK, port: targetPort, method: req.method, path: req.url, headers },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502
        const rawLocation = upstreamRes.headers.location

        // 403 诊断：围栏拒绝时把「客户端发来的」和「我们转发出去的」两端都记下来，
        // 否则这类失败在日志里只表现为一个 403，无法定位是谁的 authority 不一致。
        if (status === 403) {
          log(`上游 403：${req.method} ${req.url} `
            + `客户端 Host=${req.headers.host ?? '(无)'} Origin=${req.headers.origin ?? '(无)'} `
            + `sec-fetch-site=${req.headers['sec-fetch-site'] ?? '(无)'}`
            + ` → 转发 Host=${upstreamAuthority} Origin=${headers.origin ?? '(无)'}`)
        }

        // 3xx 带 Location：不透传，改成 200 + 中转页（对齐 DSH-X lan-proxy 的行为，
        // 后者在 iOS 上验证可用；直接透传 303 时 iOS 会把响应当文件下载）。
        if (rawLocation !== undefined && status >= 300 && status < 400) {
          const target = publicLocation(rawLocation, req.url, authority, upstreamAuthority)
          const headers = { ...upstreamRes.headers }
          delete headers.location
          delete headers['content-length']
          delete headers['content-encoding']
          delete headers['transfer-encoding']
          headers['content-type'] = 'text/html; charset=utf-8'
          headers['cache-control'] = 'no-store'
          headers['referrer-policy'] = 'no-referrer'
          res.writeHead(200, headers)
          res.end(bouncePage(target))
          upstreamRes.resume()
          return
        }

        res.writeHead(status, { ...upstreamRes.headers })
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      log(`转发失败：${error.message}`)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('dsh-enter lanProxy: 上游不可达\n')
    })
    req.pipe(upstream)
  })

  // WebSocket 等升级请求：逐字节转发，Host 和同源 Origin/Referer 一起改写。
  // 只改 Host 会让 Origin 对不上而被围栏拒成 403，表现是页面能开但一直「重新连接中」。
  server.on('upgrade', (req, socket, head) => {
    const targetPort = resolveTargetPort()
    const upstreamAuthority = `${LOOPBACK}:${targetPort}`
    const authority = requestAuthority(req)
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const headerName = req.rawHeaders[index]
      const lowerName = headerName?.toLowerCase()
      let headerValue = req.rawHeaders[index + 1]
      if (lowerName === 'host') headerValue = upstreamAuthority
      else if (lowerName === 'origin' || lowerName === 'referer') headerValue = rewriteSameOriginHeader(headerValue, authority, upstreamAuthority)
      lines.push(`${headerName}: ${headerValue}`)
    }
    const payload = Buffer.concat([
      Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'),
      head ?? Buffer.alloc(0),
    ])
    const upstream = net.connect(targetPort, LOOPBACK, () => {
      upstream.write(payload)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })

  server.on('clientError', (_error, socket) => socket.destroy())

  server.listen(listenPort, listenHost, () => {
    log(`lanProxy 监听 http://${listenHost}:${listenPort}  ->  http://${LOOPBACK}:${resolveTargetPort()}`)
  })
  server.on('error', (error) => {
    if (error?.code === 'EADDRINUSE') {
      log(`lanProxy 启动失败（${listenHost}:${listenPort}）：端口已被占用。`
        + '启动器（如 DSH-X）自带的局域网代理会占同一个端口，两者只能留一个 —— 把 lanProxy 留空即可。')
      return
    }
    log(`lanProxy 启动失败（${listenHost}:${listenPort}）：${error?.code ?? error?.message ?? error}`)
  })

  return {
    server,
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}

export function apply(ctx, config) {
  // ctx.logger 在部分部署里不存在（例如 DSH-X 起的实例），只走它会让所有诊断静默丢失。
  // 所以同时写 stderr：启动器会把子进程输出收进 manager.log。
  const log = (message) => {
    const text = typeof message === 'string' ? message : String(message)
    const line = text.startsWith('dsh-enter') ? text : `dsh-enter: ${text}`
    try { ctx.logger?.info?.(line) } catch { /* 日志服务异常不能影响插件 */ }
    try { console.warn(line) } catch { /* 同上 */ }
  }
  const resolved = resolveConfig(config, log)
  const secret = resolved.secret
  const routePath = typeof config?.path === 'string' && config.path.startsWith('/') && !config.path.endsWith('/')
    ? config.path
    : '/__enter'

  const send = (res, status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: routePath,
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' })
        res.end()
        return
      }

      // 失败关闭：没配密钥就是一个人人可用的后门，宁可不服务
      if (secret === '') {
        send(res, 503, [
          'dsh-enter 未配置 secret，已拒绝服务。',
          '',
          `请把口令写进：${resolved.file}`,
          '   { "secret": "你的口令" }',
          '',
        ].join('\n'))
        return
      }

      const url = new URL(req.url ?? '/', 'http://placeholder.invalid')
      if (url.searchParams.get('k') !== secret) {
        send(res, 401, `需要密钥：${routePath}?k=<secret>\n`)
        return
      }

      const host = req.headers.host
      if (typeof host !== 'string' || host === '') {
        send(res, 400, '缺少 Host 头\n')
        return
      }

      let location
      try {
        // 用请求自己的 host 拼地址，保证 cookie 绑定的 authority 就是浏览器看到的那个
        location = ctx.connection.authenticatedUrl(`${ctx.webServer.protocol}//${host}/`)
      } catch (error) {
        send(res, 503, `无法生成登录地址：${error?.message ?? String(error)}\n`)
        return
      }

      // 必须是 303：DSH-X 的 lan-proxy 只改写 303 的 Location（见 lan-proxy.js），
      // 用 302 时局域网客户端会被跳回 127.0.0.1:8099 而连不上。
      res.writeHead(303, {
        location,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end()
    },
  }), 'dsh-enter: 一键登录路由')

  // 可选：内网地址转发（为空则交给 DSH-X 自己的局域网代理）
  const lanProxy = parseLanProxy(resolved.lanProxy)
  if (lanProxy?.error !== undefined) {
    log(`dsh-enter: ${lanProxy.error}（已跳过 lanProxy）`)
  } else if (lanProxy !== null) {
    ctx.effect(() => {
      const proxy = createLanProxy({
        listenHost: lanProxy.host,
        listenPort: lanProxy.port,
        // DSH 的真实监听端口可能与本插件的监听端口不同（例如启动器自动选端口），
        // 所以按请求实时取；取不到才回落到 lanProxy 的端口。
        targetPort: () => ctx.webServer.port ?? lanProxy.port,
        publicAuthority: `${lanProxy.host}:${lanProxy.port}`,
        log,
      })
      return () => { void proxy.close() }
    }, 'dsh-enter: lanProxy')
  }

  // 可选：给标题加前缀 + 替换左上角品牌文字（空则不注入）
  if (resolved.label !== '') {
    ctx.effect(() => ctx.webServer.tapIndex(html => injectLabel(html, resolved.label)), 'dsh-enter: label')
  }

  log(`dsh-enter: ${routePath} 就绪（secret ${secret === '' ? '未配置' : '已配置'}，label ${resolved.label === '' ? '未配置' : JSON.stringify(resolved.label)}，配置来源 ${resolved.source === 'file' ? resolved.file : resolved.source === 'bundle' ? 'cordis.patch.yml' : '无'}）`)
}
