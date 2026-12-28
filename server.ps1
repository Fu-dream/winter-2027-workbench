param(
    [int]$Port = 18427,
    [switch]$NoBrowser,
    [switch]$AppWindow
)

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$DataDir = Join-Path $RootDir "data"
$UserPlansDir = Join-Path $DataDir "user-plans-v1"
$TopicsDir = Join-Path $DataDir "eda-topics"
$StateFile = Join-Path $DataDir "state.json"
$BackupFile = Join-Path $DataDir "state.backup.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$MaxPostBytes = 2097152 # 2 MB
$PlanWriteMutex = New-Object System.Threading.Mutex($false)

if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir | Out-Null
}

# Compute backend build fingerprint so outdated running instances are never silently reused
function Get-BackendBuildId {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $chunks = @()
        foreach ($f in @("server.ps1", "feishu-bridge.ps1")) {
            $fp = Join-Path $RootDir $f
            if (Test-Path $fp) { $chunks += [System.IO.File]::ReadAllText($fp, [System.Text.Encoding]::UTF8) }
        }
        $hash = $sha.ComputeHash($Utf8NoBom.GetBytes(($chunks -join "`n")))
        return ([BitConverter]::ToString($hash) -replace "-", "").Substring(0, 12).ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}
$ServerBuildId = Get-BackendBuildId

# Load Feishu A+B bridge module
$FeishuBridgePath = Join-Path $RootDir "feishu-bridge.ps1"
if (Test-Path $FeishuBridgePath) {
    . $FeishuBridgePath
}

function Open-WorkbenchBrowser([string]$Url, [bool]$AsApp) {
    if ($AsApp) {
        $candidates = @(
            "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            "C:\Program Files\Google\Chrome\Application\chrome.exe",
            "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
        )
        foreach ($exe in $candidates) {
            if (Test-Path $exe) {
                Start-Process -FilePath $exe -ArgumentList "--app=$Url"
                return
            }
        }
    }
    Start-Process $Url
}

# Reuse existing instance ONLY if app AND backend buildId match
try {
    $existing = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/health" -f $Port) -TimeoutSec 1 -ErrorAction Stop
    if ($existing.app -eq "winter-2027-workbench" -and $existing.buildId -eq $ServerBuildId) {
        $url = "http://127.0.0.1:$Port/"
        Write-Host "[OK] 工作台已在运行（版本一致 $ServerBuildId）：$url" -ForegroundColor Green
        if (-not $NoBrowser) { Open-WorkbenchBrowser -Url $url -AsApp ([bool]$AppWindow) }
        exit 0
    }
} catch {}

# Pick an available localhost port in [Port..Port+10]
$listener = $null
$boundPort = $Port
for ($p = $Port; $p -le ($Port + 10); $p++) {
    $tryListener = New-Object System.Net.HttpListener
    $tryListener.Prefixes.Add("http://127.0.0.1:$p/")
    try {
        $tryListener.Start()
        $listener = $tryListener
        $boundPort = $p
        break
    } catch {
        try { $tryListener.Close() } catch {}
    }
}

if (-not $listener) {
    Write-Error "无法绑定 127.0.0.1:$Port..$($Port+10)，请关闭占用端口的进程或直接双击 index.html 离线打开。"
    exit 1
}

$BaseUrl = "http://127.0.0.1:$boundPort/"
Write-Host "==========================================================" -ForegroundColor DarkGray
Write-Host "  2027 寒假 50 天与年度竞赛执行工作台（路线 B 修订版 · 140h）" -ForegroundColor Cyan
Write-Host "  本地地址: $BaseUrl  (Build: $ServerBuildId)" -ForegroundColor Green
Write-Host "  磁盘存档: $StateFile" -ForegroundColor Gray
Write-Host "  关闭本窗口即停止本地同步服务（数据已自动落盘，重启不丢）" -ForegroundColor DarkGray
Write-Host "==========================================================" -ForegroundColor DarkGray

if (-not $NoBrowser) {
    Open-WorkbenchBrowser -Url $BaseUrl -AsApp ([bool]$AppWindow)
}

$MimeMap = @{
    ".html" = "text/html; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".json" = "application/manifest+json; charset=utf-8"
    ".svg"  = "image/svg+xml"
    ".png"  = "image/png"
    ".webp" = "image/webp"
    ".jpg"  = "image/jpeg"
    ".ico"  = "image/x-icon"
}

function Send-Bytes($Response, [int]$StatusCode, [string]$ContentType, [byte[]]$Bytes) {
    $Response.StatusCode = $StatusCode
    $Response.ContentType = $ContentType
    $Response.Headers.Add("Cache-Control", "no-store")
    $Response.Headers.Add("X-Content-Type-Options", "nosniff")
    $Response.ContentLength64 = $Bytes.Length
    $Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
    $Response.OutputStream.Close()
}

function Send-Json($Response, [int]$StatusCode, [string]$JsonText) {
    $bytes = $Utf8NoBom.GetBytes($JsonText)
    Send-Bytes -Response $Response -StatusCode $StatusCode -ContentType "application/json; charset=utf-8" -Bytes $bytes
}

function Test-LocalWriteRequest($Request) {
    # Enforce loopback origin when browser sends Origin header
    $origin = $Request.Headers["Origin"]
    if (-not [string]::IsNullOrWhiteSpace($origin)) {
        if ($origin -notmatch "^https?://(127\.0\.0\.1|localhost)(:\d+)?$") {
            return @{ ok = $false; status = 403; error = "仅允许本机来源访问写接口" }
        }
    }
    if ($Request.ContentLength64 -gt $MaxPostBytes) {
        return @{ ok = $false; status = 413; error = "请求体超出 2MB 上限" }
    }
    return @{ ok = $true }
}

function Read-RequestBodySafe($Request) {
    $ms = New-Object System.IO.MemoryStream
    $buf = New-Object byte[] 16384
    $total = 0
    while ($true) {
        $n = $Request.InputStream.Read($buf, 0, $buf.Length)
        if ($n -le 0) { break }
        $total += $n
        if ($total -gt $MaxPostBytes) {
            $ms.Dispose()
            throw "PAYLOAD_TOO_LARGE"
        }
        $ms.Write($buf, 0, $n)
    }
    $text = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
    $ms.Dispose()
    return $text
}

function Get-FileContentRevision([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return "" }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.IO.File]::ReadAllBytes($FilePath)
        $hash = $sha.ComputeHash($bytes)
        return ([BitConverter]::ToString($hash) -replace "-", "").Substring(0, 16).ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Test-NoReparseAncestor([string]$TargetPath) {
    $full = [IO.Path]::GetFullPath($TargetPath)
    $rootPrefix = $RootDir.TrimEnd("\") + "\"
    if (-not $full.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    $rel = $full.Substring($rootPrefix.Length)
    $current = $RootDir
    foreach ($seg in $rel.Split([char[]]@('\', '/'), [StringSplitOptions]::RemoveEmptyEntries)) {
        $current = [IO.Path]::Combine($current, $seg)
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    }
    return $true
}

function Test-SafePlanId([string]$Id) {
    return ($Id -cmatch '^p_[0-9a-f]{32}$')
}

function Resolve-UserPlanFile([string]$Id, [string]$Suffix = ".json") {
    if (-not (Test-SafePlanId $Id)) { return $null }
    if ($Suffix -notin @(".json", ".bak", ".pre-reset.bak", ".tmp")) { return $null }
    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($UserPlansDir, $Id + $Suffix))
    $prefix = $UserPlansDir.TrimEnd("\") + "\"
    if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (-not (Test-NoReparseAncestor $target)) { return $null }
    return $target
}

# Extract exact raw JSON substring of a top-level object member so PS 5.1 ConvertTo-Json never truncates depth or mutates dates
function Extract-TopLevelJsonMemberRaw([string]$JsonText, [string]$TargetKey) {
    if ([string]::IsNullOrWhiteSpace($JsonText)) { return $null }
    $len = $JsonText.Length
    $i = 0
    while ($i -lt $len -and [char]::IsWhiteSpace($JsonText[$i])) { $i++ }
    if ($i -ge $len -or $JsonText[$i] -ne '{') { return $null }
    $i++

    while ($i -lt $len) {
        while ($i -lt $len -and ([char]::IsWhiteSpace($JsonText[$i]) -or $JsonText[$i] -eq ',')) { $i++ }
        if ($i -ge $len -or $JsonText[$i] -eq '}') { break }
        if ($JsonText[$i] -ne '"') { return $null }

        $keyStart = $i
        $i++
        $escFlag = $false
        while ($i -lt $len) {
            $ch = $JsonText[$i]
            if ($escFlag) { $escFlag = $false }
            elseif ($ch -eq '\') { $escFlag = $true }
            elseif ($ch -eq '"') { break }
            $i++
        }
        if ($i -ge $len) { return $null }
        $rawKeyToken = $JsonText.Substring($keyStart, $i - $keyStart + 1)
        $i++
        $keyName = ""
        try { $keyName = $rawKeyToken | ConvertFrom-Json } catch { return $null }

        while ($i -lt $len -and [char]::IsWhiteSpace($JsonText[$i])) { $i++ }
        if ($i -ge $len -or $JsonText[$i] -ne ':') { return $null }
        $i++
        while ($i -lt $len -and [char]::IsWhiteSpace($JsonText[$i])) { $i++ }
        if ($i -ge $len) { return $null }

        $valStart = $i
        $first = $JsonText[$i]
        if ($first -eq '{' -or $first -eq '[') {
            $depth = 0
            $inStr = $false
            $esc2 = $false
            while ($i -lt $len) {
                $c = $JsonText[$i]
                if ($inStr) {
                    if ($esc2) { $esc2 = $false }
                    elseif ($c -eq '\') { $esc2 = $true }
                    elseif ($c -eq '"') { $inStr = $false }
                } else {
                    if ($c -eq '"') { $inStr = $true }
                    elseif ($c -eq '{' -or $c -eq '[') { $depth++ }
                    elseif ($c -eq '}' -or $c -eq ']') {
                        $depth--
                        if ($depth -eq 0) { $i++; break }
                    }
                }
                $i++
            }
            if ($depth -ne 0) { return $null }
        } elseif ($first -eq '"') {
            $i++
            $esc3 = $false
            while ($i -lt $len) {
                $c = $JsonText[$i]
                if ($esc3) { $esc3 = $false }
                elseif ($c -eq '\') { $esc3 = $true }
                elseif ($c -eq '"') { $i++; break }
                $i++
            }
        } else {
            while ($i -lt $len -and $JsonText[$i] -ne ',' -and $JsonText[$i] -ne '}' -and -not [char]::IsWhiteSpace($JsonText[$i])) { $i++ }
        }
        $valEnd = $i
        if ($keyName -ceq $TargetKey) {
            return $JsonText.Substring($valStart, $valEnd - $valStart).Trim()
        }
    }
    return $null
}

function Write-FileAtomicFlush([string]$TmpPath, [string]$DestPath, [string]$BackupPath, [string]$Content, [bool]$MustNotExist) {
    $bytes = $Utf8NoBom.GetBytes($Content)
    $fs = New-Object System.IO.FileStream($TmpPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try {
        $fs.Write($bytes, 0, $bytes.Length)
        $fs.Flush($true)
    } finally {
        $fs.Dispose()
    }
    try {
        if ($MustNotExist) {
            if ([System.IO.File]::Exists($DestPath)) {
                throw "CONFLICT_EXISTS"
            }
            [System.IO.File]::Move($TmpPath, $DestPath)
        } else {
            if ([System.IO.File]::Exists($DestPath)) {
                [System.IO.File]::Replace($TmpPath, $DestPath, $BackupPath, $true)
            } else {
                [System.IO.File]::Move($TmpPath, $DestPath)
            }
        }
    } catch {
        Remove-Item -LiteralPath $TmpPath -Force -ErrorAction SilentlyContinue
        throw
    }
}

function Handle-UserPlansApi($Request, $Response, [string]$RawPath) {
    # Strict path check: reject encoded slashes, dots, backslashes, or extra path segments
    if ($RawPath.Contains("\") -or $RawPath.Contains("..")) {
        Send-Json $Response 400 '{"ok":false,"error":"计划路径格式无效"}'
        return $true
    }

    if ($RawPath -ceq "/api/plans" -and $Request.HttpMethod -eq "GET") {
        $items = @()
        if (Test-Path -LiteralPath $UserPlansDir -PathType Container) {
            if (-not (Test-NoReparseAncestor $UserPlansDir)) {
                Send-Json $Response 403 '{"ok":false,"error":"计划目录路径不安全"}'
                return $true
            }
            $files = Get-ChildItem -LiteralPath $UserPlansDir -File -ErrorAction SilentlyContinue
            foreach ($f in $files) {
                if ($f.Name -cnotmatch '^(p_[0-9a-f]{32})\.json$') { continue }
                $pid = $Matches[1]
                if ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                try {
                    $raw = [System.IO.File]::ReadAllText($f.FullName, [System.Text.Encoding]::UTF8)
                    $obj = $raw | ConvertFrom-Json
                    if (-not $obj -or $obj.instanceVersion -ne 1 -or ([string]$obj.id -cne $pid) -or -not $obj.plan) {
                        throw "invalid envelope"
                    }
                    $p = $obj.plan
                    $title = if ($p.mode -eq "builtin" -and $p.templateId -eq "route-b-140h") { "2027 寒假学习计划（示范副本）" } else { [string]$p.title }
                    $start = if ($p.mode -eq "builtin") { "2027-01-10" } else { [string]$p.start }
                    $end = if ($p.mode -eq "builtin") { "2027-02-28" } else { [string]$p.end }
                    $preResetFile = Resolve-UserPlanFile -Id $pid -Suffix ".pre-reset.bak"
                    $hasPreReset = ($null -ne $preResetFile -and [System.IO.File]::Exists($preResetFile))
                    $items += @{
                        id          = $pid
                        title       = $title
                        start       = $start
                        end         = $end
                        mode        = [string]$p.mode
                        revision    = [int]$obj.revision
                        createdAt   = [string]$obj.createdAt
                        updatedAt   = [string]$obj.updatedAt
                        hasPreReset = $hasPreReset
                        damaged     = $false
                    }
                } catch {
                    $items += @{
                        id        = $pid
                        title     = "损坏的计划文件"
                        start     = ""
                        end       = ""
                        mode      = "unknown"
                        revision  = 0
                        createdAt = ""
                        updatedAt = ""
                        damaged   = $true
                        error     = "文件损坏或格式不受支持"
                    }
                }
            }
        }
        $out = @{ ok = $true; items = @($items) } | ConvertTo-Json -Depth 6 -Compress
        Send-Json $Response 200 $out
        return $true
    }

    if ($RawPath -cmatch '^/api/plans/(p_[0-9a-f]{32})/pre-reset$' -and $Request.HttpMethod -eq "GET") {
        $preId = $Matches[1]
        $prePath = Resolve-UserPlanFile -Id $preId -Suffix ".pre-reset.bak"
        if (-not $prePath -or -not (Test-Path -LiteralPath $prePath -PathType Leaf)) {
            Send-Json $Response 404 '{"ok":false,"error":"未找到重置前副本"}'
            return $true
        }
        try {
            $preRaw = [System.IO.File]::ReadAllText($prePath, [System.Text.Encoding]::UTF8)
            $null = $preRaw | ConvertFrom-Json
            Send-Json $Response 200 ('{"ok":true,"instance":' + $preRaw + '}')
        } catch {
            Send-Json $Response 422 '{"ok":false,"error":"重置前副本无法解析"}'
        }
        return $true
    }

    if ($RawPath -cmatch '^/api/plans/(p_[0-9a-f]{32})$') {
        $planId = $Matches[1]
        $filePath = Resolve-UserPlanFile -Id $planId -Suffix ".json"
        if (-not $filePath) {
            Send-Json $Response 403 '{"ok":false,"error":"计划路径不安全"}'
            return $true
        }

        if ($Request.HttpMethod -eq "GET") {
            if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
                Send-Json $Response 404 '{"ok":false,"error":"未找到该计划"}'
                return $true
            }
            try {
                $raw = [System.IO.File]::ReadAllText($filePath, [System.Text.Encoding]::UTF8)
                $obj = $raw | ConvertFrom-Json
                if (-not $obj -or $obj.instanceVersion -ne 1 -or ([string]$obj.id -cne $planId) -or -not $obj.plan) {
                    Send-Json $Response 422 '{"ok":false,"error":"计划文件损坏或身份不匹配"}'
                    return $true
                }
                Send-Json $Response 200 ('{"ok":true,"instance":' + $raw + '}')
            } catch {
                Send-Json $Response 422 '{"ok":false,"error":"计划文件无法解析"}'
            }
            return $true
        }

        if ($Request.HttpMethod -eq "POST") {
            $guard = Test-LocalWriteRequest $Request
            if (-not $guard.ok) {
                Send-Json $Response $guard.status ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
                return $true
            }
            $origin = $Request.Headers["Origin"]
            if ($origin -and $origin -ne $Request.Url.GetLeftPart([UriPartial]::Authority)) {
                Send-Json $Response 403 '{"ok":false,"error":"仅允许同源工作台保存计划"}'
                return $true
            }
            $ct = [string]$Request.ContentType
            if ($ct -and $ct -notmatch 'application/json') {
                Send-Json $Response 400 '{"ok":false,"error":"请求类型须为 application/json"}'
                return $true
            }

            $body = Read-RequestBodySafe $Request
            $rawInstance = Extract-TopLevelJsonMemberRaw -JsonText $body -TargetKey "instance"
            if (-not $rawInstance -or -not $rawInstance.StartsWith("{")) {
                Send-Json $Response 400 '{"ok":false,"error":"请求体缺少合法 instance 对象"}'
                return $true
            }
            try {
                $parsed = $body | ConvertFrom-Json
            } catch {
                Send-Json $Response 400 '{"ok":false,"error":"请求体不是合法 JSON"}'
                return $true
            }
            if (-not $parsed -or $null -eq $parsed.PSObject.Properties["expectedRevision"] -or $null -eq $parsed.PSObject.Properties["instance"]) {
                Send-Json $Response 400 '{"ok":false,"error":"缺少 expectedRevision 或 instance"}'
                return $true
            }
            $expRevRaw = $parsed.expectedRevision
            if ($expRevRaw -is [bool] -or $expRevRaw -is [string] -or $null -eq $expRevRaw) {
                Send-Json $Response 400 '{"ok":false,"error":"expectedRevision 必须为非负整数"}'
                return $true
            }
            $expRev = [int64]$expRevRaw
            if ($expRev -lt 0 -or ([double]$expRevRaw -ne [double]$expRev)) {
                Send-Json $Response 400 '{"ok":false,"error":"expectedRevision 必须为非负整数"}'
                return $true
            }

            $inst = $parsed.instance
            if (-not $inst -or $inst.instanceVersion -ne 1 -or ([string]$inst.id -cne $planId)) {
                Send-Json $Response 400 '{"ok":false,"error":"计划版本或实例 ID 与路径不一致"}'
                return $true
            }
            $instRevRaw = $inst.revision
            if ($instRevRaw -is [bool] -or $instRevRaw -is [string] -or $null -eq $instRevRaw -or ([int64]$instRevRaw -ne ($expRev + 1))) {
                Send-Json $Response 400 '{"ok":false,"error":"instance.revision 必须等于 expectedRevision + 1"}'
                return $true
            }
            if (-not $inst.plan -or $inst.plan.kind -cne "study-plan" -or $inst.plan.schemaVersion -ne 1 -or ($inst.plan.mode -cnotin @("generic", "builtin"))) {
                Send-Json $Response 400 '{"ok":false,"error":"不支持的计划定义格式或版本"}'
                return $true
            }

            $savePreReset = ($null -ne $parsed.PSObject.Properties["savePreResetBackup"] -and $parsed.savePreResetBackup -eq $true)
            $locked = $false
            try {
                $locked = $PlanWriteMutex.WaitOne(10000)
                if (-not $locked) {
                    Send-Json $Response 500 '{"ok":false,"error":"保存队列繁忙，请稍后重试"}'
                    return $true
                }
                if (-not (Test-Path -LiteralPath $UserPlansDir -PathType Container)) {
                    New-Item -ItemType Directory -Path $UserPlansDir -Force | Out-Null
                }
                if (-not (Test-NoReparseAncestor $UserPlansDir)) {
                    Send-Json $Response 403 '{"ok":false,"error":"计划目录路径不安全"}'
                    return $true
                }

                $exists = [System.IO.File]::Exists($filePath)
                if ($expRev -eq 0) {
                    if ($exists) {
                        Send-Json $Response 409 '{"ok":false,"error":"计划实例已存在，请刷新或另存副本"}'
                        return $true
                    }
                } else {
                    if (-not $exists) {
                        Send-Json $Response 409 '{"ok":false,"error":"目标计划不存在，无法更新"}'
                        return $true
                    }
                    $curRaw = [System.IO.File]::ReadAllText($filePath, [System.Text.Encoding]::UTF8)
                    $curObj = $curRaw | ConvertFrom-Json
                    if (-not $curObj -or ([int64]$curObj.revision -ne $expRev)) {
                        $actualRev = if ($curObj -and $null -ne $curObj.revision) { [int64]$curObj.revision } else { -1 }
                        Send-Json $Response 409 ((@{ ok = $false; code = "CONFLICT"; error = "另一个窗口已保存更新"; currentRevision = $actualRev }) | ConvertTo-Json -Compress)
                        return $true
                    }
                    if ($savePreReset) {
                        $preResetPath = Resolve-UserPlanFile -Id $planId -Suffix ".pre-reset.bak"
                        if (-not $preResetPath) {
                            Send-Json $Response 500 '{"ok":false,"error":"无法写入重置前备份，已中止清空"}'
                            return $true
                        }
                        [System.IO.File]::WriteAllText($preResetPath, $curRaw, $Utf8NoBom)
                    }
                }

                $tmpPath = Resolve-UserPlanFile -Id $planId -Suffix ".tmp"
                $bakPath = Resolve-UserPlanFile -Id $planId -Suffix ".bak"
                Write-FileAtomicFlush -TmpPath $tmpPath -DestPath $filePath -BackupPath $bakPath -Content $rawInstance -MustNotExist ($expRev -eq 0)
                Send-Json $Response 200 ((@{ ok = $true; id = $planId; revision = ($expRev + 1) }) | ConvertTo-Json -Compress)
                return $true
            } catch {
                if ($_.Exception.Message -eq "CONFLICT_EXISTS") {
                    Send-Json $Response 409 '{"ok":false,"code":"CONFLICT","error":"计划实例已存在"}'
                } else {
                    Send-Json $Response 500 '{"ok":false,"error":"写入计划文件失败，原文件未受影响"}'
                }
                return $true
            } finally {
                if ($locked) { try { $PlanWriteMutex.ReleaseMutex() } catch {} }
            }
        }
    }

    if ($RawPath.StartsWith("/api/plans/")) {
        Send-Json $Response 400 '{"ok":false,"error":"计划编号格式无效"}'
        return $true
    }
    return $false
}

# The library stays outside the static allowlist. Only portable manifest fields leave the server.
function Test-TopicRelativePath($Value) {
    return ($Value -is [string] -and $Value.Length -gt 0 -and
        $Value -notmatch '[\x00-\x1f\\:*?"<>|]|^/|//|/$|[. ](/|$)')
}

function Resolve-TopicPath([string]$Relative) {
    if (-not (Test-TopicRelativePath $Relative)) { return $null }
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($TopicsDir, $Relative))
    if (-not $full.StartsWith($TopicsDir + "\", [StringComparison]::OrdinalIgnoreCase)) { return $null }

    # GetFullPath alone does not resolve junctions or file symlinks.
    $current = $RootDir
    foreach ($segment in ("data/eda-topics/" + $Relative).Split('/')) {
        $current = [IO.Path]::Combine($current, $segment)
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if (-not $item -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $null }
    }
    return $full
}

function Get-TopicPacks {
    $packs = [ordered]@{}
    $manifest = Resolve-TopicPath "manifest.local.json"
    if (-not $manifest) { return $packs }
    $library = [IO.File]::ReadAllText($manifest, [Text.Encoding]::UTF8) | ConvertFrom-Json
    foreach ($entry in $library.packs.PSObject.Properties) {
        $pack = $entry.Value
        $id = $entry.Name
        if ($id -cnotmatch '^(ex|extra)_[a-z0-9_]+$' -or $pack.examId -cne $id -or
            $pack.sealed -isnot [bool] -or $pack.title -isnot [string] -or
            $pack.title -match '[\x00-\x1f\\:]|(?<!\d)/|/(?!\d)' -or
            -not (Test-TopicRelativePath $pack.folder)) { continue }

        $files = foreach ($file in $pack.files) {
            $rel = $file.relPath
            if (-not (Test-TopicRelativePath $rel) -or
                -not $rel.StartsWith($pack.folder + "/", [StringComparison]::Ordinal)) { continue }
            $kind = if ($file.kind -in @("objective","design","project","datasheet","image","archive")) { $file.kind } else { "other" }
            @{ name = [IO.Path]::GetFileName($rel); relPath = $rel; kind = $kind; sizeKb = [double]$file.sizeKb }
        }
        $packs[$id] = @{ examId = $id; title = $pack.title; folder = $pack.folder; sealed = $pack.sealed; files = @($files) }
    }
    return $packs
}

function Open-Topic($Request, $Response) {
    $guard = Test-LocalWriteRequest $Request
    if (-not $guard.ok) {
        Send-Json $Response $guard.status (@{ ok = $false; error = $guard.error } | ConvertTo-Json -Compress)
        return
    }
    $origin = $Request.Headers["Origin"]
    if ($origin -and $origin -ne $Request.Url.GetLeftPart([UriPartial]::Authority)) {
        Send-Json $Response 403 '{"ok":false,"error":"请从当前工作台打开真题"}'
        return
    }

    $body = Read-RequestBodySafe $Request
    try {
        $inputData = $body | ConvertFrom-Json
        if ($body -notmatch '^\s*\{' -or $inputData.examId -isnot [string] -or
            ($inputData.PSObject.Properties.Name | Where-Object { $_ -notin @("examId","relPath") })) { throw "Invalid input" }
    } catch {
        Send-Json $Response 400 '{"ok":false,"error":"场次或文件参数无效"}'
        return
    }
    $packs = Get-TopicPacks
    $pack = $packs[$inputData.examId]
    if (-not $pack) {
        Send-Json $Response 404 '{"ok":false,"error":"未找到本地题包"}'
        return
    }

    $rel = $pack.folder
    if ($null -ne $inputData.PSObject.Properties["relPath"]) {
        if ($inputData.relPath -isnot [string]) {
            Send-Json $Response 400 '{"ok":false,"error":"文件路径无效"}'
            return
        }
        $rel = $inputData.relPath.Replace("\", "/")
    }
    if (-not (Test-TopicRelativePath $rel) -or
        ($rel -cne $pack.folder -and -not $rel.StartsWith($pack.folder + "/", [StringComparison]::Ordinal))) {
        Send-Json $Response 403 '{"ok":false,"error":"只允许打开本场次内的资料"}'
        return
    }
    $isFolder = $rel -ceq $pack.folder
    if (-not $isFolder) {
        $isFolder = [bool]($pack.files | Where-Object { $_.relPath.StartsWith($rel + "/", [StringComparison]::Ordinal) })
    }
    $allowed = @(".pdf",".png",".jpg",".jpeg",".epro",".eprj",".eprj2",".zip",".json",".txt")
    if (-not $isFolder -and ($rel -cnotin $pack.files.relPath -or [IO.Path]::GetExtension($rel) -notin $allowed)) {
        Send-Json $Response 403 '{"ok":false,"error":"文件未列入本场次清单或类型不支持"}'
        return
    }
    $target = Resolve-TopicPath $rel
    if (-not $target -or ($isFolder -ne [IO.Directory]::Exists($target)) -or
        (-not $isFolder -and -not [IO.File]::Exists($target))) {
        Send-Json $Response 404 '{"ok":false,"error":"资料不存在或已移动，请检查本地题库"}'
        return
    }
    try {
        if ($isFolder) {
            Start-Process -FilePath "$env:WINDIR\explorer.exe" -ArgumentList ('"' + $target + '"')
        } else {
            Start-Process -FilePath $target
        }
    } catch {
        Send-Json $Response 500 '{"ok":false,"error":"系统未能打开资料，请检查默认应用或从工程目录打开"}'
        return
    }
    Send-Json $Response 200 '{"ok":true}'
}

function Test-AllowedStaticPath([string]$UrlPath) {
    # Strict allowlist: ONLY index.html, /src/manifest.json, and /src/*.{css,js,svg,png,ico}.
    # Blocks data/, tools/, *.ps1, *.bat, *.md, *.ndjson, *.manifest.json, backups, etc.
    if ($UrlPath -eq "/" -or $UrlPath -eq "/index.html") {
        return "index.html"
    }
    if ($UrlPath -eq "/src/manifest.json") {
        return "src\manifest.json"
    }
    if ($UrlPath -eq "/sw.js") {
        return "sw.js"
    }
    if ($UrlPath -match "^/src/[A-Za-z0-9._/-]+$") {
        if ($UrlPath.Contains("..")) { return $null }
        $ext = [System.IO.Path]::GetExtension($UrlPath).ToLowerInvariant()
        if ($ext -in @(".css", ".js", ".svg", ".png", ".webp", ".jpg", ".ico")) {
            return ($UrlPath.TrimStart("/") -replace "/", "\")
        }
    }
    return $null
}

try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        $res = $ctx.Response

        try {
            $rawUrlPath = ($req.RawUrl -split '\?', 2)[0]
            if ($rawUrlPath -match '(?i)(\.\.|\\|%2e|%2f|%5c|//)') {
                Send-Json -Response $res -StatusCode 400 -JsonText '{"ok":false,"error":"请求路径包含非法字符"}'
                continue
            }
            $path = [Uri]::UnescapeDataString($req.Url.AbsolutePath)

            if ($path -eq "/api/health" -and $req.HttpMethod -eq "GET") {
                $health = @{
                    ok       = $true
                    app      = "winter-2027-workbench"
                    buildId  = $ServerBuildId
                    port     = $boundPort
                    plansApi = 1
                } | ConvertTo-Json -Compress
                Send-Json -Response $res -StatusCode 200 -JsonText $health
                continue
            }

            if ($path -eq "/api/plans" -or $path.StartsWith("/api/plans/")) {
                $handledPlan = Handle-UserPlansApi -Request $req -Response $res -RawPath $path
                if ($handledPlan) { continue }
            }

            if ($path -eq "/api/topics" -and $req.HttpMethod -eq "GET") {
                $packs = Get-TopicPacks
                $result = @{ ok = $true; available = ($packs.Count -gt 0); packs = $packs }
                Send-Json $res 200 ($result | ConvertTo-Json -Depth 7 -Compress)
                continue
            }

            if ($path -eq "/api/topics/open" -and $req.HttpMethod -eq "POST") {
                Open-Topic $req $res
                continue
            }

            if ($path -eq "/api/state" -and $req.HttpMethod -eq "GET") {
                if (Test-Path $StateFile) {
                    $raw = [System.IO.File]::ReadAllText($StateFile, [System.Text.Encoding]::UTF8)
                    $rev = Get-FileContentRevision $StateFile
                    $envelope = '{"exists":true,"diskRevision":"' + $rev + '","state":' + $raw + '}'
                    Send-Json -Response $res -StatusCode 200 -JsonText $envelope
                } else {
                    Send-Json -Response $res -StatusCode 200 -JsonText '{"exists":false,"diskRevision":""}'
                }
                continue
            }

            if ($path -eq "/api/state" -and $req.HttpMethod -eq "POST") {
                $guard = Test-LocalWriteRequest $req
                if (-not $guard.ok) {
                    Send-Json -Response $res -StatusCode $guard.status -JsonText ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
                    continue
                }
                $body = Read-RequestBodySafe $req
                $parsed = $body | ConvertFrom-Json
                if (-not $parsed) {
                    Send-Json -Response $res -StatusCode 400 -JsonText '{"ok":false,"error":"存档格式无效"}'
                    continue
                }
                $isForbiddenNewObj = $false
                foreach ($forbiddenKey in @("plan", "kind", "instanceVersion", "progressVersion")) {
                    if ($null -ne $parsed.PSObject.Properties[$forbiddenKey]) {
                        $isForbiddenNewObj = $true
                        break
                    }
                }
                if ($isForbiddenNewObj) {
                    Send-Json -Response $res -StatusCode 400 -JsonText '{"ok":false,"error":"新计划对象禁止写入旧版存档接口"}'
                    continue
                }
                if ($null -eq $parsed.PSObject.Properties["tasks"] -or $null -eq $parsed.PSObject.Properties["exams"]) {
                    Send-Json -Response $res -StatusCode 400 -JsonText '{"ok":false,"error":"存档结构无效（缺少 tasks / exams）"}'
                    continue
                }
                $expectedStateRev = $req.Headers["X-Expected-State-Rev"]
                if (-not [string]::IsNullOrWhiteSpace($expectedStateRev) -and (Test-Path $StateFile)) {
                    $curStateRev = Get-FileContentRevision $StateFile
                    if ($curStateRev -ne $expectedStateRev.Trim()) {
                        Send-Json -Response $res -StatusCode 409 -JsonText ((@{ ok = $false; code = "CONFLICT"; error = "另一个窗口已更新原版存档"; diskRevision = $curStateRev }) | ConvertTo-Json -Compress)
                        continue
                    }
                }
                $tmpFile = "$StateFile.tmp"
                [System.IO.File]::WriteAllText($tmpFile, $body, $Utf8NoBom)
                if (Test-Path $StateFile) {
                    Copy-Item -Path $StateFile -Destination $BackupFile -Force
                }
                Move-Item -Path $tmpFile -Destination $StateFile -Force
                $newRev = Get-FileContentRevision $StateFile
                Send-Json -Response $res -StatusCode 200 -JsonText ('{"ok":true,"diskRevision":"' + $newRev + '"}')
                continue
            }

            if ($path -eq "/api/shutdown" -and $req.HttpMethod -eq "POST") {
                $guard = Test-LocalWriteRequest $req
                if (-not $guard.ok) {
                    Send-Json -Response $res -StatusCode $guard.status -JsonText ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
                    continue
                }
                Send-Json -Response $res -StatusCode 200 -JsonText '{"ok":true,"stopping":true}'
                break
            }

            if ($path.StartsWith("/api/feishu/") -and (Get-Command Handle-FeishuApiRequest -ErrorAction SilentlyContinue)) {
                if ($req.HttpMethod -eq "POST") {
                    $guard = Test-LocalWriteRequest $req
                    if (-not $guard.ok) {
                        Send-Json -Response $res -StatusCode $guard.status -JsonText ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
                        continue
                    }
                }
                $handled = Handle-FeishuApiRequest -Request $req -Response $res -Path $path
                if ($handled) { continue }
            }

            # Strictly allowlisted static frontend assets ONLY
            $rel = Test-AllowedStaticPath $path
            if (-not $rel) {
                Send-Json -Response $res -StatusCode 404 -JsonText '{"error":"Not Found"}'
                continue
            }

            $fullPath = [System.IO.Path]::GetFullPath((Join-Path $RootDir $rel))
            $rootPrefix = $RootDir.TrimEnd("\") + "\"
            if (-not $fullPath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $fullPath -PathType Leaf)) {
                Send-Json -Response $res -StatusCode 404 -JsonText '{"error":"Not Found"}'
                continue
            }

            $ext = [System.IO.Path]::GetExtension($fullPath).ToLowerInvariant()
            $mime = if ($MimeMap.ContainsKey($ext)) { $MimeMap[$ext] } else { "application/octet-stream" }
            $fileBytes = [System.IO.File]::ReadAllBytes($fullPath)
            Send-Bytes -Response $res -StatusCode 200 -ContentType $mime -Bytes $fileBytes
        } catch {
            try {
                $msg = if ($_.Exception.Message -eq "PAYLOAD_TOO_LARGE") { "请求体超过大小限制" } else { "本地服务处理请求失败，请重试" }
                $code = if ($_.Exception.Message -eq "PAYLOAD_TOO_LARGE") { 413 } else { 500 }
                Send-Json -Response $res -StatusCode $code -JsonText ((@{ ok = $false; error = $msg }) | ConvertTo-Json -Compress)
            } catch {}
        }
    }
} finally {
    if ($listener) {
        try { $listener.Stop(); $listener.Close() } catch {}
    }
}
