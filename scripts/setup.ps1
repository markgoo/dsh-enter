#Requires -Version 5.1
<#
  在「装好 dsh-enter 的服务器」上跑一次，把口令写到插件包外面。

  为什么要放包外面：
    配置若放在包目录（cordis.patch.yml），重装 / 更新 / 整目录复制插件都会把它
    冲回占位符。本脚本写到 %DSH_HOME%\dsh-enter.json，插件优先读那个文件。

  用法：
    .\setup.ps1                                  生成口令，不启用 lanProxy
    .\setup.ps1 -LanProxy 192.168.1.10:8099   同时启用内网转发
    .\setup.ps1 -Rotate                          换一个新口令
    .\setup.ps1 -Secret 我自己的口令
    .\setup.ps1 -BindIp 192.168.1.10            指定访问地址（默认自动探测）
#>

[CmdletBinding()]
param(
    [string]$Secret = '',
    [string]$LanProxy = '',
    [string]$Label = '',
    [string]$BindIp = '',
    [string]$ConfigFile = '',
    [switch]$Rotate
)

$ErrorActionPreference = 'Stop'

function New-Secret {
    # 排除易混字符 0 / 1 / O / I / l
    -join ((50..57) + (65..72) + (74..78) + (80..90) + (97..107) + (109..122) |
        Get-Random -Count 32 | ForEach-Object { [char]$_ })
}

function Resolve-ConfigFile {
    if ($ConfigFile) { return $ConfigFile }
    $home = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
    return Join-Path $home 'dsh-enter.json'
}

$file = Resolve-ConfigFile
Write-Host "== 1/3 配置文件 ==" -ForegroundColor Cyan
Write-Host "   $file"

# 读已有配置，尽量保留
$existing = $null
if (Test-Path $file) {
    try { $existing = Get-Content $file -Raw | ConvertFrom-Json } catch { $existing = $null }
}
$oldSecret = if ($existing -and $existing.secret) { [string]$existing.secret } else { '' }
$oldLanProxy = if ($existing -and $existing.lanProxy) { [string]$existing.lanProxy } else { '' }
$oldLabel = if ($existing -and $existing.label) { [string]$existing.label } else { '' }

Write-Host '== 2/3 口令 ==' -ForegroundColor Cyan
$placeholder = ($oldSecret -eq '') -or ($oldSecret -match '改成|placeholder|CHANGE|xxx')
if ($Secret) {
    $final = $Secret
    Write-Host '   使用命令行传入的口令'
} elseif ($Rotate -or $placeholder) {
    $final = New-Secret
    if ($Rotate) { Write-Host '   -Rotate：生成新口令' } else { Write-Host '   没有可用口令，生成新的' }
} else {
    $final = $oldSecret
    Write-Host '   保留已有口令（要换加 -Rotate）'
}

$finalProxy = if ($LanProxy) { $LanProxy.Trim() } else { $oldLanProxy }
if ($LanProxy) { Write-Host "   lanProxy = $finalProxy" }
elseif ($finalProxy) { Write-Host "   lanProxy 保留已有值 = $finalProxy" }
else { Write-Host '   lanProxy = 未启用（交给 DSH-X 自己的局域网代理）' }

$finalLabel = if ($Label) { $Label.Trim() } else { $oldLabel }
if ($Label) { Write-Host "   label = $finalLabel（标题前缀 + 左上角品牌文字）" }
elseif ($finalLabel) { Write-Host "   label 保留已有值 = $finalLabel" }
else { Write-Host '   label = 未设置（不改标题和品牌）' }

# 写文件（只保留这两个键，UTF-8 无 BOM）
$dir = Split-Path $file -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$json = [ordered]@{ secret = $final; lanProxy = $finalProxy; label = $finalLabel } | ConvertTo-Json
# 明确写 UTF-8 无 BOM：5.1 的 -Encoding UTF8 会带 BOM，会让插件的 JSON.parse 失败
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($file, $json, $utf8NoBom)
Write-Host "   已写入 $file" -ForegroundColor Green

Write-Host '== 3/3 访问地址 ==' -ForegroundColor Cyan
$ip = $BindIp
if (-not $ip -and $finalProxy -match '^([^:]+):') { $ip = $Matches[1] }
if (-not $ip) {
    $candidates = @()
    try {
        $candidates = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object {
                $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and
                $_.InterfaceAlias -notmatch 'Loopback|vEthernet|WSL|VMware|VirtualBox|Hyper-V'
            } | Select-Object -ExpandProperty IPAddress
    } catch { }
    if (-not $candidates) {
        $candidates = (ipconfig | Select-String 'IPv4.*: ([\d\.]+)') | ForEach-Object { $_.Matches[0].Groups[1].Value }
    }
    $ip = ($candidates | Where-Object { $_ } | Select-Object -First 1)
}
if (-not $ip) {
    Write-Host '   探测不到地址，用 -BindIp 再跑一次。' -ForegroundColor Yellow
    exit 1
}
Write-Host "   $ip"

$url = "http://${ip}:8099/__enter?k=$final"

Write-Host ''
Write-Host '================ 接下来 ================' -ForegroundColor Green
Write-Host ''
Write-Host '1) 重启 DSH 实例（改了配置不会热生效）' -ForegroundColor Yellow
Write-Host ''
Write-Host '2) 服务器自己上验证，期望 303' -ForegroundColor Yellow
Write-Host "   curl.exe -sS -o NUL -w `"%{http_code} %{redirect_url}\n`" `"$url`"" -ForegroundColor White
Write-Host ''
Write-Host '3) 客户端书签' -ForegroundColor Yellow
Write-Host "   $url" -ForegroundColor White
Write-Host ''
Write-Host '========================================' -ForegroundColor Green
Write-Host ''
Write-Host "口令（怕丢可以记下来）：$final" -ForegroundColor DarkGray
if (-not $finalProxy) {
    Write-Host '提示：如果 DSH-X 报「没有找到可用的局域网地址」，加 -LanProxy <地址:端口> 再跑一次。' -ForegroundColor DarkGray
}
