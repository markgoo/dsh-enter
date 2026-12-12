# dsh-enter

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web UI 加三件事：

1. **一键登录入口** —— `/__enter`，一个书签点进去就登录，不用手抄 token。
2. **可选的内网反向代理** —— 当启动器挑不出可用局域网地址时，由插件在指定地址上转发。
3. **可选的身份标签** —— 浏览器标题前缀 + 左侧品牌文字，多台机器一眼分辨。

零第三方依赖，只用 `node:` 内置模块。

---

## 为什么需要插件

DSH 的浏览器认证不是账号密码，而是「进程级随机 token 换签名 cookie」（见 `dsh-client-connection/src/browser-auth.ts`）：

- token 每次 `dsh web` 启动重新生成，32 字节随机；
- token 只打印到 stdout，**不落盘**；
- DSH-X 写进 `%APPDATA%\DSH\manager.log` 时会把它打码成 `token=***`；
- `DSH_WEB_URL` 存的是**不带 token** 的干净地址。

所以在进程外部拿不到 token —— 只有跑在进程**内部**的插件，才能通过注入的 `connection` 服务要它。这就是本插件存在的唯一理由。

## 它做什么

**`/__enter?k=<secret>`** —— 用 `webServer.register` 注册一条裸路由（不经过 cookie 认证，
DSH 自己的 `/api` 和 `/connect` 也是这么注册的），校验密钥后调
`ctx.connection.authenticatedUrl()` 拿到带 token 的地址，再跳转过去。

没配 `secret` 时直接返回 503：这是**故意的失败关闭**，避免变成一个谁都能取钥匙的后门。

**`lanProxy`** —— 在指定地址上开一个 HTTP 反向代理，转发到 `127.0.0.1`。
入口把 `Host`（以及同源的 `Origin`/`Referer`）改写成回环，出口把 `Location` 改回对外地址，
认证（token + cookie）完全不碰。所以**不需要 `--trusted-host`**。

**`label`** —— 往每个页面 `<head>` 注入一小段脚本：覆写 `document.title` 的 setter
（客户端切换会话时前缀不会被冲掉），并观察品牌文字节点。

## 安装

```powershell
dsh plugin --profile web add file:<本仓库路径>
```

确认 `%USERPROFILE%\.dsh\profiles\web\package.json` 的 `dsh.profile.bundles` 里有 `dsh-enter`，
然后**重启实例**（不是关窗口）。

## 配置

配置放在**插件包外面**，默认 `%DSH_HOME%\dsh-enter.json`（或 `~/.dsh/dsh-enter.json`）：

```json
{
  "secret": "你的口令",
  "lanProxy": "",
  "label": "生产-A"
}
```

用脚本生成（会写好文件并打印书签地址）：

```powershell
.\scripts\setup.ps1
.\scripts\setup.ps1 -LanProxy 192.168.1.10:8099 -Label "生产-A"
```

| 字段 | 说明 |
|---|---|
| `secret` | `/__enter` 的口令，必填 |
| `lanProxy` | `""` 关闭（交给启动器自己的代理）；`"地址:端口"` 开启本插件的转发 |
| `label` | 标题前缀 + 左侧品牌文字；空则不注入 |

> **为什么不能写在包里的 `cordis.patch.yml`**：重装、更新、整目录复制都会把它冲回占位符。
> 包里的值只作为兜底，外部 JSON 优先。

## 验证

```powershell
.\scripts\verify.ps1 -BaseUrl http://192.168.1.10:8099 -Secret <口令> -Follow
```

期望状态码取决于走哪条路：

| 路径 | 期望 |
|---|---|
| 直连回环 / 启动器自带的局域网代理 | **303**（Location 是内网地址） |
| 走本插件的 `lanProxy` | **200**（HTML 中转页，登录在页面里完成） |

## 三条硬约束（改代码前必读）

1. **3xx 不能直接透传给浏览器。** 启动器的 `lan-proxy` 会把这一步换成 200 中转页；
   实测直接透传 303 时 iOS Safari 会把响应当文件下载。本插件走同样做法。
2. **升级（WebSocket）请求必须同时改写 `Host` 和 `Origin`。** 只改 `Host` 会被围栏拒成 403，
   表现是页面能开但一直「重新连接中」。
   而且改写的**基准必须是「本次请求自己的 Host」**，不能只比配置里的 `publicAuthority` ——
   客户端用主机名、不带端口、或反代后的别名访问时会漏改 Origin，
   结果是页面能开但所有 `POST /api/*` 与 WebSocket 一律 403。`publicAuthority` 只作兜底。
3. **`lanProxy` 不要和启动器的局域网代理同时开。** 两者会抢同一个端口。

## 已知限制

- 依赖两个内部 API：`webServer.register()` / `webServer.tapIndex()` / `connection.authenticatedUrl()`。
  DSH 升级若改动它们，插件会失效。
- `label` 的品牌部分靠 CSS module 类名（含 `brandName` 前缀）定位，属于尽力而为。
- 远程页面拿不到宿主特权面（模型设置页等）：`isLoopback` 由浏览器 hostname 决定。

## 文档

- [快速上手](docs/quickstart.md)
- [完整部署清单](docs/deploy.md)

## 测试

```powershell
npm test        # node --test test/
```

## 许可证

MIT
