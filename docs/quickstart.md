# 快速上手

> 详细原理见 [../README.md](../README.md)，完整清单见 [deploy.md](deploy.md)。

## 0. 前置：启动器设置

如果你的启动器（如 DSH-X）有「Web 绑定」选项，选 **局域网**。

同时确认 `%APPDATA%\DSH\settings.json` 里：

```json
"args": ""
```

> 别往 `args` 塞 `--host <ip>`。局域网模式是「dsh 绑回环 + 启动器在内网 IP 上起代理」，
> 塞了 `--host` 会让 dsh 自己占住内网端口，代理起不来，`127.0.0.1:8099` 也会失效。

## 1. 装插件

```powershell
dsh plugin --profile web add file:<本仓库路径>
```

确认 `%USERPROFILE%\.dsh\profiles\web\package.json` 的 `dsh.profile.bundles` 里有 `"dsh-enter"`。

> `dsh plugin remove` 有时会把这个条目一起清掉，重新 `add` 后务必检查一遍。

## 2. 配置口令

```powershell
# 只开一键登录
.\scripts\setup.ps1

# 启动器挑不出局域网地址的机器：同时开内网转发
.\scripts\setup.ps1 -LanProxy 192.168.1.10:8099

# 顺带加个身份标签
.\scripts\setup.ps1 -Label "生产-A"
```

脚本写到 **`%USERPROFILE%\.dsh\dsh-enter.json`**，并打印书签地址。

## 3. 重启实例

**必须重启**。不是关窗口 —— 开启「关闭到托盘」时关窗口只是收进托盘，进程还活着。

## 4. 验证（服务器自己上）

```powershell
curl.exe -sS -o NUL -w "%{http_code}\n" "<setup.ps1 打印的地址>"
```

| 路径 | 期望 |
|---|---|
| 启动器自带的局域网代理 / 直连回环 | **303** |
| 本插件的 `lanProxy` | **200** |

## 5. 客户端

用 `setup.ps1` 打印的地址做书签。cookie 有效期 30 天且跨重启有效，
期间直接开 `http://<IP>:8099/` 也行。

---

## 出问题

| 状态码 / 现象 | 意思 | 改哪 |
|---|---|---|
| `303` / `200` | 成功 | — |
| `401` | 口令不一致 | 别手打，从 `dsh-enter.json` 复制 |
| `503 未配置 secret` | JSON 没写进去 / 没重启 | 重跑 `setup.ps1`，再重启 |
| `404` | 插件没加载 | bundles 里有没有 `dsh-enter` |
| `403` | 用了主机名访问 | 必须用 IP |
| 连接被拒 | 代理没起 | 启动日志里找 `lanProxy 监听` 或 `局域网访问 →` |
| 页面能开但一直「重新连接中」 | 升级请求的 `Origin` 没改写 | 用新版 `index.js` |
| 页面能开，但 `POST /api/*`、WebSocket 全 403 | 客户端用的 authority 与 `lanProxy` 配置值不一致，旧版只按配置值改写 Origin | 升级插件；并用强刷（Ctrl+Shift+R）排除缓存里的旧客户端 |
| iOS 上弹出下载 | 3xx 被直接透传了 | 用新版 `index.js`（要走 200 中转页） |
