# DSH 内网访问部署清单

> 已验证环境：DSH-X 0.1.26 + DSH 0.2.2-rc.2，服务器 `192.168.1.10`。
> 其他机器部署时把地址替换成各自的固定 IP。

---

## 0. 前置检查（每台服务器，缺一不可）

**Web 绑定必须是「局域网」**

DSH-X → 设置 → Web 绑定 → 选 **局域网（本机局域网 IP）**

**`args` 必须为空**

`%APPDATA%\DSH\settings.json`：

```json
"args": ""
```

> ⚠️ 不要往 `args` 里写 `--host <ip>`。DSH-X 的局域网模式是
> 「dsh 绑 127.0.0.1 + 启动器在内网 IP 上起反向代理」。
> 塞了 `--host` 会让 dsh 自己占住内网端口，代理起不来，且 `127.0.0.1:8099` 会失效。

---

## 1. 安装 DSH 插件

```powershell
dsh plugin --profile web add file:C:\path\to\dsh-enter
```

确认 `%USERPROFILE%\.dsh\profiles\web\package.json` 的 `dsh.profile.bundles` 里有 `"dsh-enter"`。

包所在目录：

```
C:\Users\<你>\.dsh\profiles\web\node_modules\dsh-enter
```

---

## 2. 配置口令（写外部文件，不碰插件包）

```powershell
# 只开一键登录（正常机器）
.\setup.ps1

# 同时开内网转发（DSH-X 挑不出地址的那台）
.\setup.ps1 -LanProxy 192.168.1.10:8099
```

脚本把配置写到 **`%USERPROFILE%\.dsh\dsh-enter.json`**（或 `%DSH_HOME%\dsh-enter.json`）：

```json
{
  "secret": "自动生成的口令",
  "lanProxy": ""
}
```

⚠️ **口令不要写进插件包里的 `cordis.patch.yml`。**
插件优先读上面那个 JSON，包里的值只是兜底。放在包目录里的配置，会在重装、更新、
或整目录复制插件时被冲回占位符 —— 这是实际踩过的坑。

⚠️ 别用字母 `O` 和数字 `0`、字母 `l` 和数字 `1`，肉眼分不清，打错就是 401。
`setup.ps1` 生成的口令已经排除了这几个字符。

---

## 3. 重启实例

**必须重启**，改配置不会热生效。

DSH-X 里重启该实例即可。注意 `closeToTray: true` 时**关窗口只是收进托盘**，进程还活着，参数和插件都不会重读。

---

## 4. 测一下

在**服务器自己**上（PowerShell）：

```powershell
curl.exe -sS -o NUL -w "%{http_code} %{redirect_url}\n" "http://192.168.1.10:8099/__enter?k=<你的口令>"
```

**期望：** 直连 / 启动器代理 → `303` + `Location: http://192.168.1.10:8099/?token=...`；
走插件 lanProxy → `200`（HTML 中转页，登录在页面里完成）。

三个要点：

- 状态码是 **303**，不是 302（302 会被 DSH-X 代理当普通响应放过，客户端被跳回 `127.0.0.1`）
- 跳转地址是**内网 IP**，不是 `127.0.0.1` —— 这证明代理正确改写了 Location
- 在 cmd 里换行用 `\n`，PowerShell 里用反引号 `` `n ``

这一步同时验证了两件事：插件能被 cordis 加载、`ctx.connection.authenticatedUrl()` 能调通。

---

## 特殊情形：DSH-X 报「没有找到可用的局域网地址」

DSH-X 挑地址时会排除这几类（`lan-proxy.js` 里的硬编码清单）：

- 网卡名以 `wg` / `wireguard` / `tun` / `tap` / `tailscale` / `vEthernet` / `vmnet` / `vboxnet` / `docker` / `veth` / `br-` 开头
- 地址落在 `0/8`、`127/8`、`100.64/10`（CGNAT）、`169.254/16`、`198.18/15`

机器唯一的可用地址正好撞上时，DSH-X 就不会起代理（访问链接里显示「这次只能本机访问」）。
这时让插件的 `lanProxy` 代劳：

```powershell
.\setup.ps1 -LanProxy 192.168.1.10:8099
```

（等价于在 `%USERPROFILE%\.dsh\dsh-enter.json` 里写 `"lanProxy": "192.168.1.10:8099"`）

它做的是和 DSH-X 代理同样的三件事：**入口把 Host 改写成回环、出口把 Location 改回来、认证完全不碰**。
所以不需要 `--trusted-host`，`args` 保持为空，`127.0.0.1:8099` 也照常可用。

验证（服务器自己上）：

```powershell
curl.exe -sS -o NUL -w "%{http_code} %{redirect_url}\n" "http://192.168.1.10:8099/__enter?k=<口令>"
```

期望：直连 / 启动器代理 → `303`；走插件 lanProxy → `200`。

> ⚠️ 如果哪天 DSH-X 又能挑到地址（换了网卡、连了新网络），它会和插件的 `lanProxy` 抢同一个端口。
> 那时把 `lanProxy` 清空即可。

---

## 5. 客户端

浏览器书签：

```
http://192.168.1.10:8099/__enter?k=<你的口令>
```

点一下即登录。cookie 有效期 30 天且跨重启有效，期间直接开 `http://192.168.1.10:8099/` 也行。

---

## 排错对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| 连接被拒 | DSH-X 代理没起 | `manager.log` 里应有 `局域网访问 http://... → 127.0.0.1:8099` |
| `404` | 插件没加载 | bundles 里有没有 `dsh-enter` |
| `503 dsh-enter 未配置 secret` | 密钥没写进去 | 检查 `cordis.patch.yml`，确认重启过 |
| `401` | 口令打错（O/0 混淆） | 直接从文件复制，别手打 |
| `401 dsh web authentication required` | 访问的是 `/` 不是 `/__enter` | 用 `/__enter?k=` 进门 |
| `403` | 用了主机名访问 | 代理只认自己的 IP 授权，必须用 IP |
| 302 且跳到 `127.0.0.1` | 插件还是旧版本 | 换成返回 303 的版本 |
| 超时 | 网络层 | 客户端 WG 的 AllowedIPs 要覆盖服务器网段 |

---

## 一次性验证脚本

服务器上跑：

```powershell
.\setup.ps1          # 写好密钥、探测 IP、打印三条命令
```

客户端上跑：

```powershell
.\verify.ps1 -BaseUrl http://192.168.1.10:8099 -Secret <你的口令> -Follow
```
