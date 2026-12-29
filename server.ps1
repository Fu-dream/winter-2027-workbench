param(
    [int]$Port = 18427,
    [switch]$NoBrowser,
    [switch]$AppWindow
)

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$DataDir = Join-Path $RootDir "data"
$UserPlansDir = Join-Path $DataDir "user-plans-v1"
$AccountPlansDir = Join-Path $DataDir "account-plans-v1"
$LibraryIdFile = Join-Path $AccountPlansDir "library-id.json"
$LegacyLinkFile = Join-Path $AccountPlansDir "legacy-link.json"
$TopicsDir = Join-Path $DataDir "eda-topics"
$StateFile = Join-Path $DataDir "state.json"
$BackupFile = Join-Path $DataDir "state.backup.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$MaxPostBytes = 2097152 # 2 MB
$PlanWriteMutex = New-Object System.Threading.Mutex($false)

# F08: Reject reparse points on root/data before creating files, loading bridges, or listening
function Test-StartupPathSafe([string]$PathToCheck) {
    try {
        $cur = [System.IO.Path]::GetFullPath($PathToCheck)
        $rootVol = [System.IO.Path]::GetPathRoot($cur)
        while ($cur -and ($cur -ne $rootVol)) {
            $item = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
            if ($item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                return $false
            }
            $parent = [System.IO.Path]::GetDirectoryName($cur)
            if ($parent -eq $cur) { break }
            $cur = $parent
        }
        return $true
    } catch {
        return $false
    }
}

if (-not (Test-StartupPathSafe $RootDir) -or ((Test-Path -LiteralPath $DataDir) -and -not (Test-StartupPathSafe $DataDir))) {
    Write-Error "工作台根目录或 data 目录包含不可判定真实路径的重解析点，已拒绝启动。"
    exit 1
}

function Get-Sha256Prefix32([string]$InputText) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($Utf8NoBom.GetBytes($InputText))
        return (([BitConverter]::ToString($hash)).Replace("-", "").ToLowerInvariant()).Substring(0, 32)
    } finally {
        $sha.Dispose()
    }
}

$NormRootUpper = $RootDir.TrimEnd('\', '/').ToUpperInvariant()
$GrowthRootTag = Get-Sha256Prefix32 ("wb-growth-guest-v1|" + $NormRootUpper)
$NormDataUpper = ([System.IO.Path]::GetFullPath($DataDir)).TrimEnd('\', '/').ToUpperInvariant()
$DirMutexTag = Get-Sha256Prefix32 ("wb-dir-mutex-v1|" + $NormDataUpper)

# Compute backend build fingerprint before acquiring lock so reuse check can compare exact build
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

function Read-ExistingLibraryIdEarly {
    if (-not (Test-Path -LiteralPath $LibraryIdFile -PathType Leaf)) { return "" }
    try {
        $obj = [System.IO.File]::ReadAllText($LibraryIdFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($obj -and $obj.version -eq 1 -and ([string]$obj.libraryId -cmatch '^[0-9a-f]{32}$')) {
            return [string]$obj.libraryId
        }
    } catch {}
    return ""
}

function Probe-ExistingSameDirInstance([int]$StartPort, [string]$ExpectedRootTag, [string]$ExpectedBuildId, [string]$ExpectedLibId) {
    $found = $null
    $mismatch = $null
    $activePorts = $null
    try {
        $activePorts = New-Object 'System.Collections.Generic.HashSet[int]'
        foreach ($ep in [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()) {
            $addrStr = $ep.Address.ToString()
            if ($addrStr -eq "127.0.0.1" -or $addrStr -eq "0.0.0.0" -or $addrStr -eq "::1" -or $addrStr -eq "::") {
                [void]$activePorts.Add($ep.Port)
            }
        }
    } catch {
        $activePorts = $null
    }
    for ($p = $StartPort; $p -le ($StartPort + 10); $p++) {
        if ($null -ne $activePorts -and -not $activePorts.Contains($p)) { continue }
        try {
            $uri = "http://127.0.0.1:{0}/api/health" -f $p
            $wr = [System.Net.HttpWebRequest]::Create($uri)
            $wr.Method = "GET"
            $wr.Proxy = $null
            $wr.AllowAutoRedirect = $false
            $wr.Timeout = 450
            $wr.ReadWriteTimeout = 450
            $resp = $wr.GetResponse()
            try {
                if ([int]$resp.StatusCode -eq 200) {
                    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
                    $txt = $sr.ReadToEnd()
                    $sr.Dispose()
                    $h = $txt | ConvertFrom-Json
                    if ($h -and $h.app -eq "winter-2027-workbench" -and [int]$h.port -eq $p) {
                        $sameDir = ([string]$h.growthRootTag -ceq $ExpectedRootTag)
                        if ($sameDir) {
                            $libOk = ([string]::IsNullOrEmpty($ExpectedLibId) -or ([string]$h.libraryId -ceq $ExpectedLibId))
                            if (([string]$h.buildId -ceq $ExpectedBuildId) -and $libOk) {
                                $found = @{ port = $p; health = $h }
                                break
                            } else {
                                $mismatch = @{ port = $p; buildId = [string]$h.buildId; libOk = $libOk }
                            }
                        }
                    }
                }
            } finally {
                $resp.Close()
            }
        } catch {}
    }
    return @{ found = $found; mismatch = $mismatch }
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

# F08: Acquire OS-level named Mutex scoped to canonical physical data directory (no port/buildId/username)
$DirMutex = $null
$DirMutexHeld = $false
$MutexSec = $null
try {
    $curUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $MutexSec = New-Object System.Security.AccessControl.MutexSecurity
    $rule = New-Object System.Security.AccessControl.MutexAccessRule($curUser, [System.Security.AccessControl.MutexRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)
    $MutexSec.AddAccessRule($rule)
} catch {
    $MutexSec = $null
}

$createdNew = $false
foreach ($prefix in @("Global\", "Local\")) {
    $mName = $prefix + "Winter2027WorkbenchDir_" + $DirMutexTag
    try {
        if ($null -ne $MutexSec) {
            $DirMutex = New-Object System.Threading.Mutex($false, $mName, [ref]$createdNew, $MutexSec)
        } else {
            $DirMutex = New-Object System.Threading.Mutex($false, $mName, [ref]$createdNew)
        }
        break
    } catch [System.UnauthorizedAccessException] {
        continue
    }
}

if ($null -eq $DirMutex) {
    Write-Error "无法创建同目录单实例锁，已中止启动以保护本地数据。"
    exit 1
}

try {
    $DirMutexHeld = $DirMutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
    # Previous process exited abnormally; we now own the mutex and re-verify cleanly
    $DirMutexHeld = $true
}

if (-not $DirMutexHeld) {
    # Another process holds the writer lock for this exact physical directory -> probe loopback with bounded retries
    $expLib = Read-ExistingLibraryIdEarly
    $probeRes = $null
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        $probeRes = Probe-ExistingSameDirInstance -StartPort $Port -ExpectedRootTag $GrowthRootTag -ExpectedBuildId $ServerBuildId -ExpectedLibId $expLib
        if ($probeRes.found -or $probeRes.mismatch) { break }
        Start-Sleep -Milliseconds 600
    }
    try { $DirMutex.Dispose() } catch {}
    if ($probeRes -and $probeRes.found) {
        $reusePort = $probeRes.found.port
        $url = "http://127.0.0.1:$reusePort/"
        Write-Host "[OK] 同目录工作台已在运行（端口 $reusePort，版本一致 $ServerBuildId）：$url" -ForegroundColor Green
        if (-not $NoBrowser) { Open-WorkbenchBrowser -Url $url -AsApp ([bool]$AppWindow) }
        exit 0
    }
    if ($probeRes -and $probeRes.mismatch) {
        Write-Error ("同目录已有另一版本或配置不同的工作台实例运行在端口 {0}，请先从原窗口左下角「保存并退出…」关闭旧版后再启动。" -f $probeRes.mismatch.port)
        exit 1
    }
    Write-Error "同目录已有工作台进程持锁或正在启动，为防双写冲突已中止本次启动，请稍后重试或关闭旧实例。"
    exit 1
}

# We hold the OS directory Mutex; still check legacy unlocked instance on same directory before binding
$expLibCheck = Read-ExistingLibraryIdEarly
$legacyProbe = Probe-ExistingSameDirInstance -StartPort $Port -ExpectedRootTag $GrowthRootTag -ExpectedBuildId $ServerBuildId -ExpectedLibId $expLibCheck
if ($legacyProbe.found) {
    try { $DirMutex.ReleaseMutex(); $DirMutex.Dispose() } catch {}
    $reusePort = $legacyProbe.found.port
    $url = "http://127.0.0.1:$reusePort/"
    Write-Host "[OK] 检测到同目录既有实例运行中（端口 $reusePort）：$url" -ForegroundColor Green
    if (-not $NoBrowser) { Open-WorkbenchBrowser -Url $url -AsApp ([bool]$AppWindow) }
    exit 0
}
if ($legacyProbe.mismatch) {
    try { $DirMutex.ReleaseMutex(); $DirMutex.Dispose() } catch {}
    Write-Error ("检测到同目录旧版无锁实例运行在端口 {0}，请先关闭旧版后再启动新版。" -f $legacyProbe.mismatch.port)
    exit 1
}

if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir | Out-Null
}

# Load Feishu A+B bridge module
$FeishuBridgePath = Join-Path $RootDir "feishu-bridge.ps1"
if (Test-Path $FeishuBridgePath) {
    . $FeishuBridgePath
}

# Pick an available localhost port in [Port..Port+10] (unrelated process occupying Port triggers safe fallback)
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
    try { $DirMutex.ReleaseMutex(); $DirMutex.Dispose() } catch {}
    Write-Error "无法绑定 127.0.0.1:$Port..$($Port+10)，请关闭占用端口的进程或直接双击 index.html 离线打开。"
    exit 1
}

$BaseUrl = "http://127.0.0.1:$boundPort/"
Write-Host "==========================================================" -ForegroundColor DarkGray
Write-Host "  学习工作台本地服务 (Build: $ServerBuildId)" -ForegroundColor Cyan
Write-Host "  本地地址: $BaseUrl" -ForegroundColor Green
if ($boundPort -ne $Port) {
    Write-Host "  [提示] 默认端口 $Port 已被占用，本次回退到 $boundPort（浏览器本地状态按端口隔离）" -ForegroundColor Yellow
}
Write-Host "  关闭本窗口或点软件左下角「保存并退出…」即安全停服" -ForegroundColor DarkGray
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

function Send-Bytes($Response, [int]$StatusCode, [string]$ContentType, [byte[]]$Bytes, [switch]$HeadOnly) {
    $Response.StatusCode = $StatusCode
    $Response.ContentType = $ContentType
    $Response.Headers.Add("Cache-Control", "no-store")
    $Response.Headers.Add("X-Content-Type-Options", "nosniff")
    $Response.Headers.Add("X-Frame-Options", "DENY")
    $Response.Headers.Add("Referrer-Policy", "no-referrer")
    $Response.ContentLength64 = $Bytes.Length
    if (-not $HeadOnly -and $Bytes.Length -gt 0) {
        $Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
    }
    $Response.OutputStream.Close()
}

function Send-Json($Response, [int]$StatusCode, [string]$JsonText) {
    $bytes = $Utf8NoBom.GetBytes($JsonText)
    Send-Bytes -Response $Response -StatusCode $StatusCode -ContentType "application/json; charset=utf-8" -Bytes $bytes
}

function Test-LocalWriteRequest($Request, [bool]$AllowEmptyBody = $false) {
    # S04: Strict exact-origin, exact-Host loopback, size & JSON Content-Type guard for ALL state-changing routes
    if (-not (Test-ExactLoopbackHost $Request)) {
        return @{ ok = $false; status = 403; error = "仅允许本机精确端口访问写接口" }
    }
    $origin = $Request.Headers["Origin"]
    if ([string]::IsNullOrWhiteSpace($origin) -or ($origin -ceq "null") -or ($origin -cne $Request.Url.GetLeftPart([UriPartial]::Authority))) {
        return @{ ok = $false; status = 403; error = "仅允许精确同源工作台访问写接口" }
    }
    if ($Request.ContentLength64 -gt $MaxPostBytes) {
        return @{ ok = $false; status = 413; error = "请求体超出 2MB 上限" }
    }
    $ct = if ($null -ne $Request.ContentType) { ([string]$Request.ContentType).Trim() } else { "" }
    $isEmptyBody = ($Request.ContentLength64 -eq 0) -or ($Request.ContentLength64 -lt 0 -and [string]::IsNullOrWhiteSpace($ct))
    if ($AllowEmptyBody -and $isEmptyBody) {
        if (-not [string]::IsNullOrWhiteSpace($ct) -and $ct -notmatch '(?i)^application/json(?:\s*;\s*charset=utf-?8)?$') {
            return @{ ok = $false; status = 415; error = "请求类型须为 application/json" }
        }
        return @{ ok = $true }
    }
    if ([string]::IsNullOrWhiteSpace($ct) -or $ct -notmatch '(?i)^application/json(?:\s*;\s*charset=utf-?8)?$') {
        return @{ ok = $false; status = 415; error = "请求类型须为 application/json" }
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

function Test-SafeOwnerId([string]$Owner) {
    return ($Owner -cmatch '^[0-9a-f]{64}$')
}

function Test-ExactLoopbackHost($Request) {
    $hostHdr = [string]$Request.Headers["Host"]
    if ([string]::IsNullOrWhiteSpace($hostHdr)) { return $false }
    $allowed = @(
        ("127.0.0.1:" + $boundPort),
        ("localhost:" + $boundPort),
        ("[::1]:" + $boundPort)
    )
    foreach ($a in $allowed) {
        if ($hostHdr.Equals($a, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Test-AccountWriteGuard($Request, [bool]$AllowEmptyBody = $false) {
    return (Test-LocalWriteRequest -Request $Request -AllowEmptyBody $AllowEmptyBody)
}

function New-RandomHexBytes([int]$ByteCount) {
    $bytes = New-Object byte[] $ByteCount
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return ([BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}

function Get-ExistingLibraryInfo {
    $res = @{
        libraryId = ""
        corrupt = $false
        missingWithFiles = $false
    }
    if (Test-Path -LiteralPath $LibraryIdFile -PathType Leaf) {
        if (-not (Test-NoReparseAncestor $LibraryIdFile)) {
            $res.corrupt = $true
            return $res
        }
        try {
            $raw = [System.IO.File]::ReadAllText($LibraryIdFile, [System.Text.Encoding]::UTF8)
            $obj = $raw | ConvertFrom-Json
            if ($obj -and $obj.version -eq 1 -and ([string]$obj.libraryId -cmatch '^[0-9a-f]{32}$')) {
                $res.libraryId = [string]$obj.libraryId
            } else {
                $res.corrupt = $true
            }
        } catch {
            $res.corrupt = $true
        }
        return $res
    }
    if (Test-Path -LiteralPath $AccountPlansDir -PathType Container) {
        if (Test-NoReparseAncestor $AccountPlansDir) {
            try {
                $dirs = Get-ChildItem -LiteralPath $AccountPlansDir -Directory -ErrorAction Stop
                foreach ($d in $dirs) {
                    if ($d.Name -cmatch '^[0-9a-f]{64}$') {
                        $hasFiles = Get-ChildItem -LiteralPath $d.FullName -File -Filter "*.json" -ErrorAction SilentlyContinue | Select-Object -First 1
                        if ($hasFiles) {
                            $res.missingWithFiles = $true
                            break
                        }
                    }
                }
            } catch {}
        }
    }
    return $res
}

function Resolve-ScopedPlanFile([string]$BaseDir, [string]$Id, [string]$Suffix = ".json") {
    if (-not (Test-SafePlanId $Id)) { return $null }
    if ($Suffix -notin @(".json", ".bak", ".pre-reset.bak", ".tmp")) { return $null }
    $baseFull = [IO.Path]::GetFullPath($BaseDir)
    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($baseFull, $Id + $Suffix))
    $prefix = $baseFull.TrimEnd("\") + "\"
    if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (-not (Test-NoReparseAncestor $target)) { return $null }
    return $target
}

function Resolve-UserPlanFile([string]$Id, [string]$Suffix = ".json") {
    return Resolve-ScopedPlanFile -BaseDir $UserPlansDir -Id $Id -Suffix $Suffix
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

function Handle-ScopedPlansApi($Request, $Response, [string]$BaseDir, [string]$SubPath, [bool]$IsAccount) {
    # Strict path check: reject encoded slashes, dots, backslashes, or extra path segments
    if ($SubPath.Contains("\") -or $SubPath.Contains("..")) {
        Send-Json $Response 400 '{"ok":false,"error":"计划路径格式无效"}'
        return $true
    }
    if ($IsAccount -and -not (Test-ExactLoopbackHost $Request)) {
        Send-Json $Response 403 '{"ok":false,"error":"仅允许本机精确端口访问账号接口"}'
        return $true
    }

    if ($SubPath -ceq "" -and $Request.HttpMethod -eq "GET") {
        $items = @()
        if (Test-Path -LiteralPath $BaseDir -PathType Container) {
            if (-not (Test-NoReparseAncestor $BaseDir)) {
                Send-Json $Response 403 '{"ok":false,"error":"计划目录路径不安全"}'
                return $true
            }
            try {
                $files = Get-ChildItem -LiteralPath $BaseDir -File -ErrorAction Stop
            } catch {
                Send-Json $Response 500 '{"ok":false,"error":"无法枚举计划目录，未视为空库"}'
                return $true
            }
            foreach ($f in $files) {
                if ($f.Name -cnotmatch '^(p_[0-9a-f]{32})\.json$') { continue }
                $listedPlanId = $Matches[1]
                if ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                try {
                    $raw = [System.IO.File]::ReadAllText($f.FullName, [System.Text.Encoding]::UTF8)
                    $obj = $raw | ConvertFrom-Json
                    if (-not $obj -or $obj.instanceVersion -ne 1 -or ([string]$obj.id -cne $listedPlanId) -or -not $obj.plan) {
                        throw "invalid envelope"
                    }
                    $p = $obj.plan
                    $title = if ($p.mode -eq "builtin" -and $p.templateId -eq "route-b-140h") { "2027 寒假学习计划（示范副本）" } else { [string]$p.title }
                    $start = if ($p.mode -eq "builtin") { "2027-01-10" } else { [string]$p.start }
                    $end = if ($p.mode -eq "builtin") { "2027-02-28" } else { [string]$p.end }
                    $preResetFile = Resolve-ScopedPlanFile -BaseDir $BaseDir -Id $listedPlanId -Suffix ".pre-reset.bak"
                    $hasPreReset = ($null -ne $preResetFile -and [System.IO.File]::Exists($preResetFile))
                    $items += @{
                        id          = $listedPlanId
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
                        id        = $listedPlanId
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

    if ($SubPath -cmatch '^/(p_[0-9a-f]{32})/pre-reset$' -and $Request.HttpMethod -eq "GET") {
        $preId = $Matches[1]
        $prePath = Resolve-ScopedPlanFile -BaseDir $BaseDir -Id $preId -Suffix ".pre-reset.bak"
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

    if ($SubPath -cmatch '^/(p_[0-9a-f]{32})$') {
        $planId = $Matches[1]
        $filePath = Resolve-ScopedPlanFile -BaseDir $BaseDir -Id $planId -Suffix ".json"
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
            if ($IsAccount) {
                $accGuard = Test-AccountWriteGuard $Request
                if (-not $accGuard.ok) {
                    Send-Json $Response $accGuard.status ((@{ ok = $false; error = $accGuard.error }) | ConvertTo-Json -Compress)
                    return $true
                }
            } else {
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
                if (-not (Test-Path -LiteralPath $BaseDir -PathType Container)) {
                    New-Item -ItemType Directory -Path $BaseDir -Force | Out-Null
                }
                if (-not (Test-NoReparseAncestor $BaseDir)) {
                    Send-Json $Response 403 '{"ok":false,"error":"计划目录路径不安全"}'
                    return $true
                }

                $exists = [System.IO.File]::Exists($filePath)
                if ($expRev -eq 0) {
                    if ($exists) {
                        Send-Json $Response 409 '{"ok":false,"code":"CONFLICT","error":"计划实例已存在，请刷新或另存副本"}'
                        return $true
                    }
                } else {
                    if (-not $exists) {
                        Send-Json $Response 409 '{"ok":false,"code":"CONFLICT","error":"目标计划不存在，无法更新"}'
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
                        $preResetPath = Resolve-ScopedPlanFile -BaseDir $BaseDir -Id $planId -Suffix ".pre-reset.bak"
                        if (-not $preResetPath) {
                            Send-Json $Response 500 '{"ok":false,"error":"无法写入重置前备份，已中止清空"}'
                            return $true
                        }
                        [System.IO.File]::WriteAllText($preResetPath, $curRaw, $Utf8NoBom)
                    }
                }

                $tmpPath = Resolve-ScopedPlanFile -BaseDir $BaseDir -Id $planId -Suffix ".tmp"
                $bakPath = Resolve-ScopedPlanFile -BaseDir $BaseDir -Id $planId -Suffix ".bak"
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

    Send-Json $Response 400 '{"ok":false,"error":"计划编号格式无效"}'
    return $true
}

function Handle-UserPlansApi($Request, $Response, [string]$RawPath) {
    if ($RawPath -ceq "/api/plans") {
        return Handle-ScopedPlansApi -Request $Request -Response $Response -BaseDir $UserPlansDir -SubPath "" -IsAccount $false
    }
    if ($RawPath.StartsWith("/api/plans/")) {
        $sub = $RawPath.Substring("/api/plans".Length)
        return Handle-ScopedPlansApi -Request $Request -Response $Response -BaseDir $UserPlansDir -SubPath $sub -IsAccount $false
    }
    return $false
}

function Handle-AccountPlansApi($Request, $Response, [string]$RawPath) {
    if ($RawPath -cmatch '^/api/account-plans/([0-9a-f]{64})(/.*)?$') {
        $owner = $Matches[1]
        $sub = if ($null -ne $Matches[2]) { $Matches[2] } else { "" }
        if (-not (Test-SafeOwnerId $owner)) {
            Send-Json $Response 400 '{"ok":false,"error":"账号分区标识格式无效"}'
            return $true
        }
        $ownerDir = [IO.Path]::GetFullPath([IO.Path]::Combine($AccountPlansDir, $owner))
        $accPrefix = $AccountPlansDir.TrimEnd("\") + "\"
        if (-not $ownerDir.StartsWith($accPrefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-NoReparseAncestor $ownerDir)) {
            Send-Json $Response 403 '{"ok":false,"error":"账号计划目录路径不安全"}'
            return $true
        }
        return Handle-ScopedPlansApi -Request $Request -Response $Response -BaseDir $ownerDir -SubPath $sub -IsAccount $true
    }
    Send-Json $Response 400 '{"ok":false,"error":"账号计划路径或分区标识无效"}'
    return $true
}

function Handle-AccountLibraryInit($Request, $Response) {
    $guard = Test-AccountWriteGuard -Request $Request -AllowEmptyBody $true
    if (-not $guard.ok) {
        Send-Json $Response $guard.status ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
        return
    }
    $body = Read-RequestBodySafe $Request
    $ackRebuild = $false
    if (-not [string]::IsNullOrWhiteSpace($body)) {
        try {
            $parsed = $body | ConvertFrom-Json
            if ($parsed -and $null -ne $parsed.PSObject.Properties["acknowledgeRebuild"] -and $parsed.acknowledgeRebuild -eq $true) {
                $ackRebuild = $true
            }
        } catch {
            Send-Json $Response 400 '{"ok":false,"error":"请求体不是合法 JSON"}'
            return
        }
    }
    $locked = $false
    try {
        $locked = $PlanWriteMutex.WaitOne(10000)
        if (-not $locked) {
            Send-Json $Response 500 '{"ok":false,"error":"初始化队列繁忙，请稍后重试"}'
            return
        }
        $info = Get-ExistingLibraryInfo
        if ($info.corrupt) {
            Send-Json $Response 422 '{"ok":false,"code":"CORRUPT_LIBRARY_ID","error":"本机账号库标识损坏，请人工核对后再同步"}'
            return
        }
        if ($info.libraryId) {
            Send-Json $Response 200 ((@{ ok = $true; libraryId = $info.libraryId; created = $false }) | ConvertTo-Json -Compress)
            return
        }
        if ($info.missingWithFiles -and -not $ackRebuild) {
            Send-Json $Response 409 '{"ok":false,"code":"MISSING_LIBRARY_ID","error":"检测到已有电脑账号计划但缺少库标识，请重新核对后再绑定"}'
            return
        }
        if (-not (Test-Path -LiteralPath $AccountPlansDir -PathType Container)) {
            New-Item -ItemType Directory -Path $AccountPlansDir -Force | Out-Null
        }
        if (-not (Test-NoReparseAncestor $LibraryIdFile)) {
            Send-Json $Response 403 '{"ok":false,"error":"账号库目录路径不安全"}'
            return
        }
        $newId = New-RandomHexBytes 16
        $content = (@{ version = 1; libraryId = $newId } | ConvertTo-Json -Compress)
        $tmp = $LibraryIdFile + ".tmp"
        Write-FileAtomicFlush -TmpPath $tmp -DestPath $LibraryIdFile -BackupPath ($LibraryIdFile + ".bak") -Content $content -MustNotExist $true
        Send-Json $Response 200 ((@{ ok = $true; libraryId = $newId; created = $true }) | ConvertTo-Json -Compress)
    } catch {
        if ($_.Exception.Message -eq "CONFLICT_EXISTS") {
            $info2 = Get-ExistingLibraryInfo
            if ($info2.libraryId) {
                Send-Json $Response 200 ((@{ ok = $true; libraryId = $info2.libraryId; created = $false }) | ConvertTo-Json -Compress)
            } else {
                Send-Json $Response 409 '{"ok":false,"code":"CONFLICT","error":"本机账号库标识初始化冲突，请重试"}'
            }
        } else {
            Send-Json $Response 500 '{"ok":false,"error":"创建本机账号库标识失败"}'
        }
    } finally {
        if ($locked) { try { $PlanWriteMutex.ReleaseMutex() } catch {} }
    }
}

function Handle-AccountLegacyLink($Request, $Response) {
    if (-not (Test-ExactLoopbackHost $Request)) {
        Send-Json $Response 403 '{"ok":false,"error":"仅允许本机精确端口访问原版关联接口"}'
        return
    }
    if ($Request.HttpMethod -eq "GET") {
        if (-not (Test-Path -LiteralPath $LegacyLinkFile -PathType Leaf)) {
            Send-Json $Response 200 '{"ok":true,"exists":false,"link":{"version":1,"owner":null,"planId":null,"linkGeneration":0}}'
            return
        }
        if (-not (Test-NoReparseAncestor $LegacyLinkFile)) {
            Send-Json $Response 403 '{"ok":false,"error":"关联文件路径不安全"}'
            return
        }
        try {
            $raw = [System.IO.File]::ReadAllText($LegacyLinkFile, [System.Text.Encoding]::UTF8)
            $obj = $raw | ConvertFrom-Json
            if (-not $obj -or $obj.version -ne 1 -or $null -eq $obj.PSObject.Properties["linkGeneration"]) {
                throw "corrupt"
            }
            $gen = [int64]$obj.linkGeneration
            $own = if ($null -ne $obj.owner -and -not [string]::IsNullOrEmpty([string]$obj.owner)) { [string]$obj.owner } else { $null }
            $pidVal = if ($null -ne $obj.planId -and -not [string]::IsNullOrEmpty([string]$obj.planId)) { [string]$obj.planId } else { $null }
            if (($null -ne $own -and -not (Test-SafeOwnerId $own)) -or ($null -ne $pidVal -and -not (Test-SafePlanId $pidVal)) -or (($null -eq $own) -ne ($null -eq $pidVal))) {
                throw "corrupt"
            }
            $out = @{
                ok = $true
                exists = $true
                link = @{ version = 1; owner = $own; planId = $pidVal; linkGeneration = $gen }
            } | ConvertTo-Json -Depth 4 -Compress
            Send-Json $Response 200 $out
        } catch {
            Send-Json $Response 422 '{"ok":false,"code":"CORRUPT_LEGACY_LINK","error":"原版关联状态文件损坏，请先人工核对"}'
        }
        return
    }
    if ($Request.HttpMethod -eq "POST") {
        $guard = Test-AccountWriteGuard $Request
        if (-not $guard.ok) {
            Send-Json $Response $guard.status ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
            return
        }
        $body = Read-RequestBodySafe $Request
        try {
            $parsed = $body | ConvertFrom-Json
        } catch {
            Send-Json $Response 400 '{"ok":false,"error":"请求体不是合法 JSON"}'
            return
        }
        if (-not $parsed -or $null -eq $parsed.PSObject.Properties["expectedGeneration"]) {
            Send-Json $Response 400 '{"ok":false,"error":"缺少 expectedGeneration"}'
            return
        }
        $expGenRaw = $parsed.expectedGeneration
        if ($expGenRaw -is [bool] -or $expGenRaw -is [string] -or $null -eq $expGenRaw) {
            Send-Json $Response 400 '{"ok":false,"error":"expectedGeneration 必须为非负整数"}'
            return
        }
        $expGen = [int64]$expGenRaw
        if ($expGen -lt 0 -or ([double]$expGenRaw -ne [double]$expGen)) {
            Send-Json $Response 400 '{"ok":false,"error":"expectedGeneration 必须为非负整数"}'
            return
        }
        $newOwner = if ($null -ne $parsed.PSObject.Properties["owner"] -and $null -ne $parsed.owner -and -not [string]::IsNullOrEmpty([string]$parsed.owner)) { [string]$parsed.owner } else { $null }
        $newPlanId = if ($null -ne $parsed.PSObject.Properties["planId"] -and $null -ne $parsed.planId -and -not [string]::IsNullOrEmpty([string]$parsed.planId)) { [string]$parsed.planId } else { $null }
        if (($null -eq $newOwner) -ne ($null -eq $newPlanId)) {
            Send-Json $Response 400 '{"ok":false,"error":"owner 与 planId 必须同时提供或同时为空"}'
            return
        }
        if ($null -ne $newOwner -and (-not (Test-SafeOwnerId $newOwner) -or -not (Test-SafePlanId $newPlanId))) {
            Send-Json $Response 400 '{"ok":false,"error":"owner 或 planId 格式无效"}'
            return
        }

        $locked = $false
        try {
            $locked = $PlanWriteMutex.WaitOne(10000)
            if (-not $locked) {
                Send-Json $Response 500 '{"ok":false,"error":"保存队列繁忙，请稍后重试"}'
                return
            }
            $curGen = 0
            $curOwner = $null
            if (Test-Path -LiteralPath $LegacyLinkFile -PathType Leaf) {
                if (-not (Test-NoReparseAncestor $LegacyLinkFile)) {
                    Send-Json $Response 403 '{"ok":false,"error":"关联文件路径不安全"}'
                    return
                }
                $curRaw = [System.IO.File]::ReadAllText($LegacyLinkFile, [System.Text.Encoding]::UTF8)
                $curObj = $curRaw | ConvertFrom-Json
                if (-not $curObj -or $curObj.version -ne 1 -or $null -eq $curObj.PSObject.Properties["linkGeneration"]) {
                    Send-Json $Response 422 '{"ok":false,"code":"CORRUPT_LEGACY_LINK","error":"原版关联状态文件损坏"}'
                    return
                }
                $curGen = [int64]$curObj.linkGeneration
                $curOwner = if ($null -ne $curObj.owner -and -not [string]::IsNullOrEmpty([string]$curObj.owner)) { [string]$curObj.owner } else { $null }
                $curPlanId = if ($null -ne $curObj.planId -and -not [string]::IsNullOrEmpty([string]$curObj.planId)) { [string]$curObj.planId } else { $null }
            }
            if ($null -ne $curOwner -and $null -ne $newOwner -and ($curOwner -ceq $newOwner) -and ($curPlanId -ceq $newPlanId)) {
                Send-Json $Response 200 ((@{ ok = $true; idempotent = $true; link = [ordered]@{ version = 1; owner = $curOwner; planId = $curPlanId; linkGeneration = $curGen } }) | ConvertTo-Json -Depth 4 -Compress)
                return
            }
            if ($curGen -ne $expGen) {
                Send-Json $Response 409 ((@{ ok = $false; code = "CONFLICT"; error = "原版关联状态已被其他窗口更新"; currentGeneration = $curGen }) | ConvertTo-Json -Compress)
                return
            }
            if ($null -ne $curOwner -and $null -ne $newOwner -and ($curOwner -cne $newOwner)) {
                Send-Json $Response 409 '{"ok":false,"code":"OWNER_CONFLICT","error":"本机原版已关联其他账号，不能直接覆盖"}'
                return
            }
            if ($null -ne $curOwner -and $null -ne $newOwner -and ($curOwner -ceq $newOwner) -and ($curPlanId -cne $newPlanId)) {
                Send-Json $Response 409 '{"ok":false,"code":"ALREADY_LINKED_DIFFERENT_PLAN","error":"本机原版已关联另一计划编号，请先完成解除关联"}'
                return
            }
            if ($null -ne $curOwner -and $null -eq $newOwner) {
                $reqActor = if ($null -ne $parsed.PSObject.Properties["actorOwner"]) { [string]$parsed.actorOwner } else { "" }
                if ($reqActor -cne $curOwner) {
                    Send-Json $Response 403 '{"ok":false,"code":"OWNER_MISMATCH","error":"只能由原关联账号解除本机原版关联"}'
                    return
                }
            }
            if (-not (Test-Path -LiteralPath $AccountPlansDir -PathType Container)) {
                New-Item -ItemType Directory -Path $AccountPlansDir -Force | Out-Null
            }
            if (-not (Test-NoReparseAncestor $LegacyLinkFile)) {
                Send-Json $Response 403 '{"ok":false,"error":"关联文件路径不安全"}'
                return
            }
            $nextGen = $curGen + 1
            $nextLink = [ordered]@{
                version = 1
                owner = $newOwner
                planId = $newPlanId
                linkGeneration = $nextGen
            }
            $nextJson = $nextLink | ConvertTo-Json -Depth 4 -Compress
            Write-FileAtomicFlush -TmpPath ($LegacyLinkFile + ".tmp") -DestPath $LegacyLinkFile -BackupPath ($LegacyLinkFile + ".bak") -Content $nextJson -MustNotExist $false
            Send-Json $Response 200 ((@{ ok = $true; link = $nextLink }) | ConvertTo-Json -Depth 4 -Compress)
        } catch {
            Send-Json $Response 500 '{"ok":false,"error":"更新原版关联状态失败"}'
        } finally {
            if ($locked) { try { $PlanWriteMutex.ReleaseMutex() } catch {} }
        }
        return
    }
    Send-Json $Response 405 '{"ok":false,"error":"不支持的请求方法"}'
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

$StaticAllowlist = @{
    "/"                          = "index.html"
    "/index.html"                = "index.html"
    "/sw.js"                     = "sw.js"
    "/src/manifest.json"         = "src\manifest.json"
    "/src/styles.css"            = "src\styles.css"
    "/src/favicon.ico"           = "src\favicon.ico"
    "/src/icon-192.png"          = "src\icon-192.png"
    "/src/icon-512.png"          = "src\icon-512.png"
    "/src/plans/route-b-140h.js" = "src\plans\route-b-140h.js"
    "/src/data.js"               = "src\data.js"
    "/src/store.js"              = "src\store.js"
    "/src/account.js"            = "src\account.js"
    "/src/cloud-sync.js"         = "src\cloud-sync.js"
    "/src/gamification.js"       = "src\gamification.js"
    "/src/app.js"                = "src\app.js"
    "/src/assets/bg/qinglv.webp" = "src\assets\bg\qinglv.webp"
    "/src/assets/bg/moye.webp"   = "src\assets\bg\moye.webp"
    "/src/assets/bg/xuanzhi.webp"= "src\assets\bg\xuanzhi.webp"
    # R01 controlled local opt-in compatibility entry (never in release zips/web/APK)
    "/src/plans/custom.js"       = "src\plans\custom.js"
}

function Test-AllowedStaticPath([string]$UrlPath) {
    # S06(P0): Exact manifest-aligned static allowlist (case-sensitive path match, zero wildcards)
    if ($StaticAllowlist.ContainsKey($UrlPath)) {
        return $StaticAllowlist[$UrlPath]
    }
    return $null
}

try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        $res = $ctx.Response

        try {
            # S04: Validate loopback peer + exact bound Host BEFORE any route dispatch
            $remoteIp = if ($req.RemoteEndPoint) { $req.RemoteEndPoint.Address } else { $null }
            if ($null -eq $remoteIp -or -not [System.Net.IPAddress]::IsLoopback($remoteIp)) {
                Send-Json -Response $res -StatusCode 403 -JsonText '{"ok":false,"error":"仅允许本机回环连接"}'
                continue
            }
            if (-not (Test-ExactLoopbackHost $req)) {
                Send-Json -Response $res -StatusCode 403 -JsonText '{"ok":false,"error":"请求 Host 与当前监听地址不匹配"}'
                continue
            }
            if ($req.HttpMethod -eq "GET" -or $req.HttpMethod -eq "HEAD") {
                $getOrigin = $req.Headers["Origin"]
                if (-not [string]::IsNullOrWhiteSpace($getOrigin) -and ($getOrigin -cne $req.Url.GetLeftPart([UriPartial]::Authority))) {
                    Send-Json -Response $res -StatusCode 403 -JsonText '{"ok":false,"error":"不允许跨源读取本机接口"}'
                    continue
                }
            }

            $rawUrlPath = ($req.RawUrl -split '\?', 2)[0]
            if ($rawUrlPath -match '(?i)(\.\.|\\|%2e|%2f|%5c|//)') {
                Send-Json -Response $res -StatusCode 400 -JsonText '{"ok":false,"error":"请求路径包含非法字符"}'
                continue
            }
            $path = [Uri]::UnescapeDataString($req.Url.AbsolutePath)

            if ($path -eq "/api/health" -and $req.HttpMethod -eq "GET") {
                $libInfo = Get-ExistingLibraryInfo
                $normRoot = $RootDir.TrimEnd('\', '/').ToUpperInvariant()
                $tagBytes = [System.Text.Encoding]::UTF8.GetBytes("wb-growth-guest-v1|" + $normRoot)
                $shaTag = [System.Security.Cryptography.SHA256]::Create()
                try {
                    $growthRootTag = (([BitConverter]::ToString($shaTag.ComputeHash($tagBytes))).Replace("-", "").ToLowerInvariant()).Substring(0, 32)
                } finally {
                    $shaTag.Dispose()
                }
                $health = @{
                    ok                        = $true
                    app                       = "winter-2027-workbench"
                    buildId                   = $ServerBuildId
                    port                      = $boundPort
                    preferredPort             = $Port
                    plansApi                  = 1
                    accountPlansApi           = 1
                    libraryId                 = $libInfo.libraryId
                    libraryIdCorrupt          = $libInfo.corrupt
                    libraryIdMissingWithFiles = $libInfo.missingWithFiles
                    growthRootTag             = $growthRootTag
                } | ConvertTo-Json -Compress
                Send-Json -Response $res -StatusCode 200 -JsonText $health
                continue
            }

            if ($path -eq "/api/public-config" -and $req.HttpMethod -eq "GET") {
                $pubCfgFile = Join-Path $RootDir "workbench-cloud.public.json"
                if ((Test-Path -LiteralPath $pubCfgFile -PathType Leaf) -and (Test-NoReparseAncestor $pubCfgFile)) {
                    try {
                        $fi = Get-Item -LiteralPath $pubCfgFile
                        if ($fi.Length -gt 0 -and $fi.Length -le 4096) {
                            $rawPub = [System.IO.File]::ReadAllText($pubCfgFile, [System.Text.Encoding]::UTF8)
                            $objPub = $rawPub | ConvertFrom-Json
                            $pUrl = [string]$objPub.projectUrl
                            $pKey = [string]$objPub.publishableKey
                            if ($objPub.configVersion -eq 1 -and $pUrl -match '^https://' -and $pKey -match '^sb_publishable_[A-Za-z0-9_-]{16,}$') {
                                $outPub = [ordered]@{
                                    ok             = $true
                                    configVersion  = 1
                                    projectUrl     = $pUrl
                                    publishableKey = $pKey
                                }
                                if ($objPub.PSObject.Properties['provider'] -and ($objPub.provider -eq 'selfhosted' -or $objPub.provider -eq 'supabase')) {
                                    $outPub['provider'] = [string]$objPub.provider
                                }
                                if ($objPub.PSObject.Properties['inviteRequired'] -and ($objPub.inviteRequired -is [bool])) {
                                    $outPub['inviteRequired'] = [bool]$objPub.inviteRequired
                                }
                                Send-Json -Response $res -StatusCode 200 -JsonText ($outPub | ConvertTo-Json -Compress)
                                continue
                            }
                        }
                    } catch {}
                }
                Send-Json -Response $res -StatusCode 200 -JsonText '{"ok":false,"configured":false}'
                continue
            }

            if ($path -ceq "/api/account-library/init" -and $req.HttpMethod -eq "POST") {
                Handle-AccountLibraryInit -Request $req -Response $res
                continue
            }

            if ($path -ceq "/api/account-legacy-link") {
                Handle-AccountLegacyLink -Request $req -Response $res
                continue
            }

            if ($path.StartsWith("/api/account-plans/")) {
                $handledAcc = Handle-AccountPlansApi -Request $req -Response $res -RawPath $path
                if ($handledAcc) { continue }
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
                $expectedStateRev = if ($null -ne $req.Headers["X-Expected-State-Rev"]) { ([string]$req.Headers["X-Expected-State-Rev"]).Trim() } else { "" }
                $stateLocked = $false
                try {
                    $stateLocked = $PlanWriteMutex.WaitOne(10000)
                    if (-not $stateLocked) {
                        Send-Json -Response $res -StatusCode 500 -JsonText '{"ok":false,"error":"保存队列繁忙，请稍后重试"}'
                        continue
                    }
                    if (-not (Test-NoReparseAncestor $StateFile)) {
                        Send-Json -Response $res -StatusCode 403 -JsonText '{"ok":false,"error":"存档文件路径不安全"}'
                        continue
                    }
                    $fileExists = Test-Path -LiteralPath $StateFile -PathType Leaf
                    if ($fileExists) {
                        $curStateRev = Get-FileContentRevision $StateFile
                        if ([string]::IsNullOrWhiteSpace($expectedStateRev) -or ($expectedStateRev -ceq "__absent__")) {
                            Send-Json -Response $res -StatusCode 409 -JsonText ((@{ ok = $false; code = "CONFLICT"; error = "原版存档已存在且缺少有效预期版本，已拒绝覆盖"; diskRevision = $curStateRev }) | ConvertTo-Json -Compress)
                            continue
                        }
                        if ($curStateRev -cne $expectedStateRev) {
                            Send-Json -Response $res -StatusCode 409 -JsonText ((@{ ok = $false; code = "CONFLICT"; error = "另一个窗口已更新原版存档"; diskRevision = $curStateRev }) | ConvertTo-Json -Compress)
                            continue
                        }
                    } else {
                        # File absent: ONLY explicit __absent__ creation is permitted (reject unknown or stale hash after external move!)
                        if ($expectedStateRev -cne "__absent__") {
                            $errCode = if ([string]::IsNullOrWhiteSpace($expectedStateRev)) { "MISSING_EXPECTED_REV" } else { "FILE_MISSING" }
                            $errMsg = if ($errCode -eq "FILE_MISSING") { "原版存档文件已不在磁盘原位，已阻止按新档重建，请先核查文件位置" } else { "首次创建原版存档必须携带明确的预期状态" }
                            Send-Json -Response $res -StatusCode 409 -JsonText ((@{ ok = $false; code = $errCode; error = $errMsg; diskRevision = "" }) | ConvertTo-Json -Compress)
                            continue
                        }
                    }
                    $tmpFile = "$StateFile." + [Guid]::NewGuid().ToString("N").Substring(0, 8) + ".tmp"
                    Write-FileAtomicFlush -TmpPath $tmpFile -DestPath $StateFile -BackupPath $BackupFile -Content $body -MustNotExist (-not $fileExists)
                    $newRev = Get-FileContentRevision $StateFile
                    Send-Json -Response $res -StatusCode 200 -JsonText ('{"ok":true,"diskRevision":"' + $newRev + '"}')
                } catch {
                    if ($_.Exception.Message -eq "CONFLICT_EXISTS") {
                        $curRevRace = Get-FileContentRevision $StateFile
                        Send-Json -Response $res -StatusCode 409 -JsonText ((@{ ok = $false; code = "CONFLICT"; error = "并发创建原版存档冲突"; diskRevision = $curRevRace }) | ConvertTo-Json -Compress)
                    } else {
                        throw
                    }
                } finally {
                    if ($stateLocked) { try { $PlanWriteMutex.ReleaseMutex() } catch {} }
                }
                continue
            }

            if ($path -eq "/api/shutdown" -and $req.HttpMethod -eq "POST") {
                $guard = Test-LocalWriteRequest -Request $req -AllowEmptyBody $true
                if (-not $guard.ok) {
                    Send-Json -Response $res -StatusCode $guard.status -JsonText ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
                    continue
                }
                Send-Json -Response $res -StatusCode 200 -JsonText '{"ok":true,"stopping":true}'
                break
            }

            if ($path.StartsWith("/api/feishu/") -and (Get-Command Handle-FeishuApiRequest -ErrorAction SilentlyContinue)) {
                if ($req.HttpMethod -eq "POST") {
                    $allowEmptyFeishu = ($path -ceq "/api/feishu/verify" -or $path -ceq "/api/feishu/base/pull")
                    $guard = Test-LocalWriteRequest -Request $req -AllowEmptyBody $allowEmptyFeishu
                    if (-not $guard.ok) {
                        Send-Json -Response $res -StatusCode $guard.status -JsonText ((@{ ok = $false; error = $guard.error }) | ConvertTo-Json -Compress)
                        continue
                    }
                }
                $handled = Handle-FeishuApiRequest -Request $req -Response $res -Path $path
                if ($handled) { continue }
            }

            # S06(P0): Strictly allowlisted static frontend assets ONLY (GET/HEAD + no reparse points)
            if ($req.HttpMethod -ne "GET" -and $req.HttpMethod -ne "HEAD") {
                Send-Json -Response $res -StatusCode 405 -JsonText '{"ok":false,"error":"静态资源仅支持 GET/HEAD"}'
                continue
            }
            $rel = Test-AllowedStaticPath $path
            if (-not $rel) {
                Send-Json -Response $res -StatusCode 404 -JsonText '{"error":"Not Found"}'
                continue
            }

            $fullPath = [System.IO.Path]::GetFullPath((Join-Path $RootDir $rel))
            $rootPrefix = $RootDir.TrimEnd("\") + "\"
            if (-not $fullPath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $fullPath -PathType Leaf) -or -not (Test-NoReparseAncestor $fullPath)) {
                Send-Json -Response $res -StatusCode 404 -JsonText '{"error":"Not Found"}'
                continue
            }

            $ext = [System.IO.Path]::GetExtension($fullPath).ToLowerInvariant()
            $mime = if ($MimeMap.ContainsKey($ext)) { $MimeMap[$ext] } else { "application/octet-stream" }
            $fileBytes = [System.IO.File]::ReadAllBytes($fullPath)
            Send-Bytes -Response $res -StatusCode 200 -ContentType $mime -Bytes $fileBytes -HeadOnly:($req.HttpMethod -eq "HEAD")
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
    if ($DirMutexHeld -and $null -ne $DirMutex) {
        try { $DirMutex.ReleaseMutex() } catch {}
    }
    if ($null -ne $DirMutex) {
        try { $DirMutex.Dispose() } catch {}
    }
}
