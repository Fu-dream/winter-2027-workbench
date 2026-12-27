param(
    [int]$Port = 18427,
    [switch]$NoBrowser,
    [switch]$AppWindow
)

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$DataDir = Join-Path $RootDir "data"
$TopicsDir = Join-Path $DataDir "eda-topics"
$StateFile = Join-Path $DataDir "state.json"
$BackupFile = Join-Path $DataDir "state.backup.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$MaxPostBytes = 2097152 # 2 MB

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
            $path = [Uri]::UnescapeDataString($req.Url.AbsolutePath)

            if ($path -eq "/api/health" -and $req.HttpMethod -eq "GET") {
                $health = @{
                    ok      = $true
                    app     = "winter-2027-workbench"
                    buildId = $ServerBuildId
                    port    = $boundPort
                } | ConvertTo-Json -Compress
                Send-Json -Response $res -StatusCode 200 -JsonText $health
                continue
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
                    $envelope = '{"exists":true,"state":' + $raw + '}'
                    Send-Json -Response $res -StatusCode 200 -JsonText $envelope
                } else {
                    Send-Json -Response $res -StatusCode 200 -JsonText '{"exists":false}'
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
                if (-not $parsed -or $null -eq $parsed.PSObject.Properties["tasks"] -or $null -eq $parsed.PSObject.Properties["exams"]) {
                    Send-Json -Response $res -StatusCode 400 -JsonText '{"ok":false,"error":"存档结构无效（缺少 tasks / exams）"}'
                    continue
                }
                $tmpFile = "$StateFile.tmp"
                [System.IO.File]::WriteAllText($tmpFile, $body, $Utf8NoBom)
                if (Test-Path $StateFile) {
                    Copy-Item -Path $StateFile -Destination $BackupFile -Force
                }
                Move-Item -Path $tmpFile -Destination $StateFile -Force
                Send-Json -Response $res -StatusCode 200 -JsonText '{"ok":true}'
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
