#Requires -Version 5.1
<#
  验证 dsh-enter 的 /__enter 入口是否正常。

  在任意一台客户端机器上跑（只要能访问到服务器的 DSH 端口）：

    .\verify.ps1 -BaseUrl http://10.10.0.1:8099 -Secret 你的密钥
    .\verify.ps1 -BaseUrl http://10.10.0.1:8099 -Secret 你的密钥 -Follow

  -Follow 会用拿到的 token 再请求一次，确认能换到 cookie（检查 302 + Set-Cookie）。

  token 在输出里一律打码，不会打印完整值。
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$BaseUrl,
    [string]$Secret = '',
    [switch]$Follow,
    [int]$TimeoutSec = 10
)

$ErrorActionPreference = 'Stop'
$BaseUrl = $BaseUrl.TrimEnd('/')

function Mask([string]$s) {
    if (-not $s) { return '' }
    $s -replace '(token=)([A-Za-z0-9_\-]{4})[A-Za-z0-9_\-]*', '$1$2…（已打码）'
}

$results = New-Object System.Collections.ArrayList
function Add-Result([string]$name, [bool]$ok, [string]$detail) {
    [void]$results.Add([pscustomobject]@{ 检查 = $name; 结果 = $(if ($ok) { 'PASS' } else { 'FAIL' }); 说明 = $detail })
}

$url = "$BaseUrl/__enter"
if ($Secret) { $url += "?k=$([uri]::EscapeDataString($Secret))" }

Write-Host "请求 $($url -replace 'k=[^&]+', 'k=***')" -ForegroundColor Cyan

$status = 0
$location = $null
try {
    $r = Invoke-WebRequest -Uri $url -MaximumRedirection 0 -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
    $status = [int]$r.StatusCode
    $location = ($r.Headers.Location | Select-Object -First 1)
} catch {
    $resp = $_.Exception.Response
    if ($resp) {
        $status = [int]$resp.StatusCode
        $location = $resp.Headers.Location
        if ($location -is [array]) { $location = $location[0] }
    } else {
        Add-Result '连接可达' $false "$($_.Exception.Message)"
        $results | Format-Table -AutoSize | Out-String | Write-Host
        Write-Host ''
        Write-Host '连不上。先确认：DSH 是否绑了 --host 你的WG地址、防火墙是否放行、WireGuard 是否连上。' -ForegroundColor Yellow
        exit 1
    }
}

Add-Result '连接可达' $true $BaseUrl
Add-Result '返回 303' ($status -eq 303 -or $status -eq 302) "状态码 = $status"
Add-Result '跳转目标带 token' ([bool]($location -match '\?token=[A-Za-z0-9_\-]{20,}')) (Mask "$location")
Add-Result '跳转目标同源' ([bool]($location -and $location.StartsWith($BaseUrl))) (Mask "$location")

if ($Follow -and $location) {
    $cookie = $null
    try {
        $r2 = Invoke-WebRequest -Uri $location -MaximumRedirection 0 -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        $cookie = $r2.Headers['Set-Cookie']
    } catch {
        $resp = $_.Exception.Response
        if ($resp) { $cookie = $resp.Headers['Set-Cookie'] }
    }
    $hasCookie = [bool]($cookie -and ($cookie -join ';') -match 'dsh-auth-')
    Add-Result 'token 能换到 cookie' $hasCookie $(if ($hasCookie) { '收到 dsh-auth-* cookie' } else { '没收到 Set-Cookie' })
}

Write-Host ''
$results | Format-Table -AutoSize | Out-String | Write-Host

$failed = @($results | Where-Object { $_.结果 -eq 'FAIL' }).Count
Write-Host ''
if ($failed -eq 0) {
    Write-Host '全部通过。用浏览器打开同一个 URL 即可登录。' -ForegroundColor Green
    exit 0
}

Write-Host "$failed 项失败。对照 README 的「故障排查」表：" -ForegroundColor Yellow
Write-Host '  401 -> 密钥不对（secret 不匹配）'
Write-Host '  503 -> 插件没配 secret，或 connection 服务不可用'
Write-Host '  403 -> Host 不在围栏（--host 的地址和访问地址不一致）'
Write-Host '  302 但跳转目标不对 -> 检查是否经过反向代理，Host 头被改写'
exit 1
