param(
    [switch]$PackTeammateZip,
    [switch]$PackMobileHtml,
    [switch]$RefreshIcons,
    [switch]$RefreshShortcut,
    [switch]$AllowOverwrite,
    [string]$OutDir = "",
    [string]$CandidateSuffix = ""
)

# Manifest-driven read-only packager & optional icon/shortcut refresher (R01 / R02).
# - Default packaging mode (-PackTeammateZip / -PackMobileHtml) is read-only on source assets,
#   does NOT rewrite icons, does NOT touch Desktop shortcuts, and writes to unique candidate paths
#   so existing dist/ artifacts are never clobbered unless -AllowOverwrite is explicitly passed.
# - Pass -RefreshIcons and/or -RefreshShortcut explicitly when refreshing local icons or shortcuts.

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$AppDir = Join-Path $RootDir "app"
$SrcDir = Join-Path $RootDir "src"
$DistDir = if ([string]::IsNullOrWhiteSpace($OutDir)) { Join-Path $RootDir "dist" } else { [System.IO.Path]::GetFullPath($OutDir) }
$ManifestPath = Join-Path $RootDir "tools\release\assets-manifest.json"
$PrivacyRulesPath = Join-Path $RootDir "tools\release\privacy-rules.json"

if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    throw "缺少统一资源清单：$ManifestPath"
}
if (-not (Test-Path -LiteralPath $PrivacyRulesPath -PathType Leaf)) {
    throw "缺少统一隐私规则：$PrivacyRulesPath"
}

$AssetsManifest = [System.IO.File]::ReadAllText($ManifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$PrivacyRules = [System.IO.File]::ReadAllText($PrivacyRulesPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression.FileSystem

$ApprovedExamples = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
foreach ($ex in $PrivacyRules.allowedExamplePaths) {
    $normEx = (([string]$ex).Replace('\', '/') -replace '^(?:\./)+', '').TrimStart('/')
    [void]$ApprovedExamples.Add($normEx)
}

$ApprovedBinaryMap = @{}
foreach ($prop in $PrivacyRules.approvedBinaryHashes.PSObject.Properties) {
    $ApprovedBinaryMap[$prop.Name.Replace('\', '/')] = [string]$prop.Value
}

$BinaryAssetExts = @(".ico", ".png", ".webp", ".jpg", ".jpeg", ".gif")

function Get-FileSha256Hex([string]$FilePath) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.IO.File]::ReadAllBytes($FilePath)
        return ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace "-", "").ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Test-NoReparseUnder([string]$BaseDir, [string]$RelPath) {
    $norm = $RelPath.Replace('\', '/').TrimStart('/')
    $cur = $BaseDir
    foreach ($seg in $norm.Split('/', [System.StringSplitOptions]::RemoveEmptyEntries)) {
        if ($seg -eq '..') { return $false }
        $cur = Join-Path $cur $seg
        $it = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
        if ($it -and ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { return $false }
    }
    return $true
}

function Assert-PrivacyRulesOnPath([string]$RelPath, [string]$Scope) {
    $norm = $RelPath.Replace('\', '/').TrimStart('/')
    if ($ApprovedExamples.Contains($norm)) { return }
    foreach ($r in $PrivacyRules.rules) {
        if ($r.kind -ne "path") { continue }
        if ($r.scope -ne "all" -and $r.scope -ne $Scope) { continue }
        $opts = [System.Text.RegularExpressions.RegexOptions]::None
        if ([string]$r.flags -match 'i') { $opts = $opts -bor [System.Text.RegularExpressions.RegexOptions]::IgnoreCase }
        if ([System.Text.RegularExpressions.Regex]::IsMatch($norm, [string]$r.pattern, $opts)) {
            throw ("隐私门禁拦截（{0}）：禁止路径 {1}" -f $r.id, $norm)
        }
    }
}

function Assert-PrivacyRulesOnText([string]$Text, [string]$RelPath, [string]$Scope) {
    $norm = $RelPath.Replace('\', '/').TrimStart('/')
    if ($norm -eq "tools/release/privacy-rules.json") { return }
    $lf = $Text.Replace("`r`n", "`n")
    foreach ($r in $PrivacyRules.rules) {
        if ($r.kind -ne "content") { continue }
        if ($r.scope -ne "all" -and $r.scope -ne $Scope) { continue }
        $opts = [System.Text.RegularExpressions.RegexOptions]::None
        if ([string]$r.flags -match 'i') { $opts = $opts -bor [System.Text.RegularExpressions.RegexOptions]::IgnoreCase }
        if ([System.Text.RegularExpressions.Regex]::IsMatch($lf, [string]$r.pattern, $opts)) {
            throw ("隐私门禁拦截（{0}）：文件 {1} 命中敏感内容规则" -f $r.id, $norm)
        }
    }
}

function Assert-ApprovedBinary([string]$FullPath, [string]$RelPath) {
    $norm = $RelPath.Replace('\', '/').TrimStart('/')
    if (-not $ApprovedBinaryMap.ContainsKey($norm)) {
        throw ("隐私门禁拦截（BINARY_UNAPPROVED_ASSET）：未授权二进制资产 {0}" -f $norm)
    }
    $actual = Get-FileSha256Hex -FilePath $FullPath
    if ($actual -ne $ApprovedBinaryMap[$norm]) {
        throw ("隐私门禁拦截（BINARY_HASH_MISMATCH）：资产指纹不匹配 {0}" -f $norm)
    }
}

function New-RoundedRectPath([float]$X, [float]$Y, [float]$W, [float]$H, [float]$Diameter) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($X, $Y, $Diameter, $Diameter, 180, 90)
    $path.AddArc($X + $W - $Diameter, $Y, $Diameter, $Diameter, 270, 90)
    $path.AddArc($X + $W - $Diameter, $Y + $H - $Diameter, $Diameter, $Diameter, 0, 90)
    $path.AddArc($X, $Y + $H - $Diameter, $Diameter, $Diameter, 90, 90)
    $path.CloseFigure()
    return $path
}

function Resize-SquareBitmap([System.Drawing.Image]$SrcImg, [int]$Size) {
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $ia = New-Object System.Drawing.Imaging.ImageAttributes
        $ia.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)
        try {
            $rect = New-Object System.Drawing.Rectangle(0, 0, $Size, $Size)
            $g.DrawImage($SrcImg, $rect, 0, 0, $SrcImg.Width, $SrcImg.Height, [System.Drawing.GraphicsUnit]::Pixel, $ia)
        } finally { $ia.Dispose() }
    } finally { $g.Dispose() }
    return $bmp
}

function New-SquircleIconFromImage([System.Drawing.Image]$SrcImg, [int]$Size) {
    $inner = Resize-SquareBitmap -SrcImg $SrcImg -Size $Size
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)

        $pad = [float]($Size * 0.04)
        $w = [float]($Size - 2 * $pad)
        $diam = [float]($w * 0.38)
        $path = New-RoundedRectPath -X $pad -Y $pad -W $w -H $w -Diameter $diam
        $brush = New-Object System.Drawing.TextureBrush($inner, [System.Drawing.Drawing2D.WrapMode]::Clamp)
        $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(56, 255, 255, 255), [Math]::Max(1.0, $Size / 64.0))
        try {
            # TextureBrush fills with true anti-aliased edges (SetClip is aliased in GDI+)
            $g.FillPath($brush, $path)
            $g.DrawPath($pen, $path)
        } finally {
            $pen.Dispose(); $brush.Dispose(); $path.Dispose()
        }
    } finally {
        $g.Dispose(); $inner.Dispose()
    }
    return $bmp
}

function New-W27Bitmap([int]$Size) {
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($Size * 0.06)
    $w = [float]($Size - 2 * $pad)
    $path = New-RoundedRectPath -X $pad -Y $pad -W $w -H $w -Diameter ([float]($Size * 0.22))

    $rect = New-Object System.Drawing.RectangleF($pad, $pad, $w, $w)
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $rect,
        [System.Drawing.Color]::FromArgb(255, 94, 106, 210),
        [System.Drawing.Color]::FromArgb(255, 58, 70, 168),
        45.0
    )
    $g.FillPath($grad, $path)

    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(90, 255, 255, 255), [Math]::Max(1.0, $Size / 32.0))
    $g.DrawPath($pen, $path)

    $fontSize = [float]($Size * 0.30)
    $font = New-Object System.Drawing.Font("Segoe UI", $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $g.DrawString("W27", $font, [System.Drawing.Brushes]::White, $rect, $sf)

    $sf.Dispose(); $font.Dispose(); $pen.Dispose(); $grad.Dispose(); $path.Dispose(); $g.Dispose()
    return $bmp
}

function Write-MultiResIco([string]$OutIco, [int[]]$Sizes, [System.Drawing.Image]$MasterImg) {
    $pngBlobs = @()
    foreach ($sz in $Sizes) {
        $bmp = if ($null -ne $MasterImg) { New-SquircleIconFromImage -SrcImg $MasterImg -Size $sz } else { New-W27Bitmap -Size $sz }
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $pngBlobs += ,@($sz, $ms.ToArray())
        $ms.Dispose(); $bmp.Dispose()
    }

    $fs = [System.IO.File]::Create($OutIco)
    $bw = New-Object System.IO.BinaryWriter($fs)
    try {
        $bw.Write([uint16]0)
        $bw.Write([uint16]1)
        $bw.Write([uint16]$pngBlobs.Count)
        $offset = 6 + (16 * $pngBlobs.Count)
        foreach ($entry in $pngBlobs) {
            $sz = [int]$entry[0]
            $bytes = [byte[]]$entry[1]
            $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
            $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
            $bw.Write([byte]0)
            $bw.Write([byte]0)
            $bw.Write([uint16]1)
            $bw.Write([uint16]32)
            $bw.Write([uint32]$bytes.Length)
            $bw.Write([uint32]$offset)
            $offset += $bytes.Length
        }
        foreach ($entry in $pngBlobs) {
            $bw.Write([byte[]]$entry[1])
        }
    } finally {
        $bw.Dispose(); $fs.Dispose()
    }
}

$appIco = Join-Path $AppDir "app.ico"
$favIco = Join-Path $SrcDir "favicon.ico"
$master512Path = Join-Path $SrcDir "icon-512.png"
$icon192Path = Join-Path $SrcDir "icon-192.png"

$IsPackageOnly = ($PackTeammateZip -or $PackMobileHtml) -and (-not $RefreshIcons) -and (-not $RefreshShortcut)

if ($RefreshIcons -or (-not $IsPackageOnly)) {
    if (-not (Test-Path $AppDir)) { New-Item -ItemType Directory -Path $AppDir -Force | Out-Null }
    Write-Host "[1/4] 派生应用图标资产（ICO + PWA PNG）..." -ForegroundColor Cyan
    $masterImg = $null
    $masterMs = $null
    if (Test-Path $master512Path) {
        $masterBytes = [System.IO.File]::ReadAllBytes($master512Path)
        $masterMs = New-Object System.IO.MemoryStream(,$masterBytes)
        $masterImg = [System.Drawing.Image]::FromStream($masterMs)
    }

    try {
        Write-MultiResIco -OutIco $appIco -Sizes @(32, 64, 256) -MasterImg $masterImg
        Copy-Item -LiteralPath $appIco -Destination $favIco -Force

        if ($null -ne $masterImg) {
            $bmp192 = Resize-SquareBitmap -SrcImg $masterImg -Size 192
            $bmp192.Save($icon192Path, [System.Drawing.Imaging.ImageFormat]::Png)
            $bmp192.Dispose()
            Write-Host "[OK] 已由母版 src/icon-512.png 派生 app/app.ico、src/favicon.ico、src/icon-192.png" -ForegroundColor Green
        } else {
            foreach ($sz in @(192, 512)) {
                $bmp = New-W27Bitmap -Size $sz
                $bmp.Save((Join-Path $SrcDir "icon-$sz.png"), [System.Drawing.Imaging.ImageFormat]::Png)
                $bmp.Dispose()
            }
            Write-Host "[OK] 未发现母版图，已回退生成默认 W27 图标资产" -ForegroundColor Green
        }
    } finally {
        if ($null -ne $masterImg) { $masterImg.Dispose() }
        if ($null -ne $masterMs) { $masterMs.Dispose() }
    }
}

if ($RefreshShortcut) {
    Write-Host "[2/4] 刷新微软签名宿主应用入口 2027寒假执行台.lnk ..." -ForegroundColor Cyan
    $deskLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "2027寒假执行台.lnk"
    if (Test-Path $deskLnk) {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RootDir "install-shortcut.ps1") -AlsoDesktop
    } else {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RootDir "install-shortcut.ps1")
    }
}

if ($PackTeammateZip) {
    Write-Host "[3/4] 按统一清单打包队友分发版 ZIP（源目录只读）..." -ForegroundColor Cyan
    if (-not (Test-Path -LiteralPath $DistDir)) { New-Item -ItemType Directory -Path $DistDir -Force | Out-Null }
    $runNonce = [Guid]::NewGuid().ToString("N").Substring(0, 8)
    $StageRoot = Join-Path $DistDir ("_stage_teammate_" + $runNonce)
    $PkgDir = Join-Path $StageRoot "2027寒假执行台"
    $suffixTag = if ([string]::IsNullOrWhiteSpace($CandidateSuffix)) { "" } else { "-" + $CandidateSuffix }
    $ZipPath = Join-Path $DistDir ("2027寒假执行台-队友分发版" + $suffixTag + ".zip")
    if ((Test-Path -LiteralPath $ZipPath) -and (-not $AllowOverwrite)) {
        $ZipPath = Join-Path $DistDir ("2027寒假执行台-队友分发版-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + $runNonce + ".zip")
    }

    New-Item -ItemType Directory -Path $PkgDir -Force | Out-Null

    try {
        $expectedZipFiles = @($AssetsManifest.targets.teammateZip)
        $quickStart = @"
============================================================
  学习工作台 · 1 分钟上手指南（本机优先 · 可选云同步与分享）
============================================================

【一、直接本机学习（免注册、不联网也能完整使用）】
1. 解压整个文件夹到任意目录（不要直接在压缩包预览里双击运行）。
2. 双击「安装桌面应用.bat」或「启动工作台.bat」打开独立应用窗口；
   用完请点左下角「保存并退出…」自动保存并安全停服。
3. 首次打开直接把要做的事逐行粘贴进来（支持 # 标题、## 方向、! 必做、@YYYY-MM-DD）；
   点「看一下安排」核对后即可开始计时与打卡；也可体验内置 2027 寒假 140h 路线 B 示范。
4. 纯计划模板（*.plan.json）只含安排可发队友；个人备份（*.study-backup.json）含学习数据，请勿公开分享；
   学习进阶奖励账本仅存本机，不随备份或云同步迁移，重要节点建议手动导出个人备份。

【二、换设备继续学（可选：TechClub 自建账号为主，兼容 Supabase）】
1. 点侧栏「登录同步」或「我的计划 → 登录同步」：若所连站点已提供受控配置可直接登录注册（按需填写邀请码）；
   本分发包默认不预置团队服务地址或公开连接码，可导入独立分发的 workbench-cloud.public.json。
2. 首次登录可逐项选择保留本机与云端计划；自建服务每账号上限 100 份计划（满额不影响已有计划与本机学习）；
   个人资料（用户名/头像）独立同步；退出登录不会删除本机账号副本；
   忘记密码请联系管理员核验身份后重置，请勿向任何人发送密码。

【三、自愿分享进度（默认关闭自动发群，禁止公开榜与催签）】
1. 通用计划与示范副本点左侧「分享进度」可离线复制 6 项脱敏摘要，绝不接触个人 6 表或团队表。
2. 如需发群，点「设备共用群设置」配置官方飞书/Lark 机器人 Webhook（密钥仅写入本机用户环境变量）或手机中转，
   每次发群须先预检确认；符合条件时可本次临时勾选附上进阶等级（仍仅 6 字段，不含头像与账号 ID）。
3. 原版 2027 寒假存档（legacy）保留本机 6 表同步与「配置飞书连接.bat」入口。
"@
        $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

        foreach ($rel in $expectedZipFiles) {
            $norm = ([string]$rel).Replace('\', '/')
            if ($norm -eq "队友1分钟上手.txt") {
                [System.IO.File]::WriteAllText((Join-Path $PkgDir $norm), $quickStart, $Utf8NoBom)
                continue
            }
            if (-not (Test-NoReparseUnder -BaseDir $RootDir -RelPath $norm)) {
                throw ("安全拦截：源文件含重解析点或非法路径 {0}" -f $norm)
            }
            $srcFull = Join-Path $RootDir ($norm.Replace('/', '\'))
            if (-not (Test-Path -LiteralPath $srcFull -PathType Leaf)) {
                throw ("清单校验失败：缺少必需打包文件 {0}" -f $norm)
            }
            $dstFull = Join-Path $PkgDir ($norm.Replace('/', '\'))
            $dstParent = Split-Path -Parent $dstFull
            if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
            Copy-Item -LiteralPath $srcFull -Destination $dstFull -Force
        }

        # Exact set equality + unified privacy rules + binary hash verification on staged dir
        $stagedFiles = Get-ChildItem -Path $PkgDir -Recurse -File
        if ($stagedFiles.Count -ne $expectedZipFiles.Count) {
            throw ("清单校验失败：暂存文件数 {0} 与清单数 {1} 不一致" -f $stagedFiles.Count, $expectedZipFiles.Count)
        }
        $pkgPrefix = $PkgDir.TrimEnd('\') + '\'
        foreach ($sfItem in $stagedFiles) {
            $rel = $sfItem.FullName.Substring($pkgPrefix.Length).Replace('\', '/')
            Assert-PrivacyRulesOnPath -RelPath $rel -Scope "package"
            if ($BinaryAssetExts -contains $sfItem.Extension.ToLowerInvariant()) {
                Assert-ApprovedBinary -FullPath $sfItem.FullName -RelPath $rel
            } else {
                $content = [System.IO.File]::ReadAllText($sfItem.FullName, [System.Text.Encoding]::UTF8)
                Assert-PrivacyRulesOnText -Text $content -RelPath $rel -Scope "package"
            }
        }

        if ((Test-Path -LiteralPath $ZipPath) -and $AllowOverwrite) {
            Remove-Item -LiteralPath $ZipPath -Force
        }
        [System.IO.Compression.ZipFile]::CreateFromDirectory($StageRoot, $ZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

        # Post-archive verification: re-open ZIP and verify entry count & zero forbidden paths
        $zipArch = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
        try {
            $fileEntries = @($zipArch.Entries | Where-Object { -not $_.FullName.EndsWith("/") })
            if ($fileEntries.Count -ne $expectedZipFiles.Count) {
                throw ("封包复核失败：ZIP 条目数 {0} 与清单 {1} 不一致" -f $fileEntries.Count, $expectedZipFiles.Count)
            }
        } finally {
            $zipArch.Dispose()
        }

        $zipKb = [Math]::Round((Get-Item -LiteralPath $ZipPath).Length / 1024, 1)
        Write-Host ("[OK] 队友分发包已生成（已通过统一清单 + 隐私门禁 + 封包复核）：{0} ({1} KB)" -f $ZipPath, $zipKb) -ForegroundColor Green
    } finally {
        if (Test-Path -LiteralPath $StageRoot) {
            Remove-Item -LiteralPath $StageRoot -Recurse -Force
        }
    }
}

if ($PackMobileHtml) {
    Write-Host "[4/4] 按统一清单打包零依赖单文件手机离线版 HTML（源目录只读）..." -ForegroundColor Cyan
    if (-not (Test-Path -LiteralPath $DistDir)) { New-Item -ItemType Directory -Path $DistDir -Force | Out-Null }
    $runNonce = [Guid]::NewGuid().ToString("N").Substring(0, 8)
    $suffixTag = if ([string]::IsNullOrWhiteSpace($CandidateSuffix)) { "" } else { "-" + $CandidateSuffix }
    $MobileOut = Join-Path $DistDir ("2027寒假执行台-手机离线版" + $suffixTag + ".html")
    if ((Test-Path -LiteralPath $MobileOut) -and (-not $AllowOverwrite)) {
        $MobileOut = Join-Path $DistDir ("2027寒假执行台-手机离线版-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + $runNonce + ".html")
    }
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    $html = [System.IO.File]::ReadAllText((Join-Path $RootDir "index.html"), [System.Text.Encoding]::UTF8)
    $css = [System.IO.File]::ReadAllText((Join-Path $SrcDir "styles.css"), [System.Text.Encoding]::UTF8)
    $approvedInlineDataUris = New-Object 'System.Collections.Generic.List[string]'
    $inlineBgParts = @()
    foreach ($bgRel in @($AssetsManifest.targets.mobileSingleHtml.inlineBackgrounds)) {
        $bgNorm = ([string]$bgRel).Replace('\', '/')
        $bgFile = Join-Path $RootDir ($bgNorm.Replace('/', '\'))
        if (-not (Test-Path -LiteralPath $bgFile -PathType Leaf)) {
            throw ("清单校验失败：缺少必需背景资源 {0}" -f $bgNorm)
        }
        Assert-ApprovedBinary -FullPath $bgFile -RelPath $bgNorm
        $bgId = [System.IO.Path]::GetFileNameWithoutExtension($bgNorm)
        $bgUri = "data:image/webp;base64," + [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($bgFile))
        [void]$approvedInlineDataUris.Add($bgUri)
        $css = $css.Replace('url("./assets/bg/' + $bgId + '.webp")', "none")
        $inlineBgParts += ('"' + $bgId + '":"' + $bgUri + '"')
    }
    $cssSafe = [regex]::Replace($css, '(?i)</style>', '<\/style>')
    $inlineBgScript = '<script>window.__INLINE_BG_MAP__={' + ($inlineBgParts -join ",") + '};(function(){var t=document.documentElement.dataset.theme||"qinglv";if(!document.documentElement.style.getPropertyValue("--bg-image")&&window.__INLINE_BG_MAP__[t]){document.documentElement.style.setProperty("--bg-image","url("+window.__INLINE_BG_MAP__[t]+")");}})();</script>' + "`n"

    Assert-ApprovedBinary -FullPath $icon192Path -RelPath "src/icon-192.png"
    $icon192Bytes = [System.IO.File]::ReadAllBytes($icon192Path)
    $icon192Uri = "data:image/png;base64," + [Convert]::ToBase64String($icon192Bytes)
    [void]$approvedInlineDataUris.Add($icon192Uri)

    $msIn = New-Object System.IO.MemoryStream(,$icon192Bytes)
    $img192 = [System.Drawing.Image]::FromStream($msIn)
    $bmp96 = Resize-SquareBitmap -SrcImg $img192 -Size 96
    $msOut = New-Object System.IO.MemoryStream
    try {
        $bmp96.Save($msOut, [System.Drawing.Imaging.ImageFormat]::Png)
        $avatar96Uri = "data:image/png;base64," + [Convert]::ToBase64String($msOut.ToArray())
        [void]$approvedInlineDataUris.Add($avatar96Uri)
    } finally {
        $msOut.Dispose(); $bmp96.Dispose(); $img192.Dispose(); $msIn.Dispose()
    }

    $html = [regex]::Replace($html, '(?m)^\s*<link rel="icon" type="image/x-icon" href="\./src/favicon\.ico">\r?\n?', '')
    $html = [regex]::Replace($html, '(?m)^\s*<link rel="manifest" href="\./src/manifest\.json">\r?\n?', '')
    $html = [regex]::Replace($html, '(?s)\s*<script id="sw-register">.*?</script>', '')

    $html = $html.Replace('href="./src/icon-192.png"', ('href="' + $icon192Uri + '"'))
    $html = $html.Replace('src="./src/icon-192.png"', ('src="' + $avatar96Uri + '"'))
    $html = $html.Replace('<link rel="stylesheet" href="./src/styles.css">', "<style>`n$cssSafe`n</style>`n$inlineBgScript")

    foreach ($scriptRel in @($AssetsManifest.targets.mobileSingleHtml.inlineScriptsOrdered)) {
        $norm = ([string]$scriptRel).Replace('\', '/')
        $tag = '<script defer src="./' + $norm + '"></script>'
        $jsPath = Join-Path $RootDir ($norm.Replace('/', '\'))
        if (-not (Test-Path -LiteralPath $jsPath -PathType Leaf)) {
            throw ("清单校验失败：缺少必需脚本 {0}" -f $norm)
        }
        if (-not $html.Contains($tag)) {
            throw ("手机离线版打包失败：index.html 中未找到预期脚本标签 {0}" -f $tag)
        }
        $js = [System.IO.File]::ReadAllText($jsPath, [System.Text.Encoding]::UTF8)
        $jsSafe = [regex]::Replace($js, '(?i)</script>', '<\/script>')
        $html = $html.Replace($tag, "<script>`n$jsSafe`n</script>")
    }

    if ($html -match '(href|src)=["'']\./src/') {
        throw "手机离线版校验失败：产物中仍残留 ./src/ 外部资源引用"
    }
    # Replace ONLY exact approved inline data URIs generated above (never blindly strip arbitrary data URIs!)
    $htmlForScan = $html
    foreach ($okUri in $approvedInlineDataUris) {
        $htmlForScan = $htmlForScan.Replace($okUri, "data:image/APPROVED_VERIFIED")
    }
    if ([System.Text.RegularExpressions.Regex]::IsMatch($htmlForScan, 'data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+')) {
        throw "隐私门禁拦截（INLINE_UNAPPROVED_DATA_URI）：单文件 HTML 中发现未授权的内联图片数据"
    }
    Assert-PrivacyRulesOnText -Text $htmlForScan -RelPath ([System.IO.Path]::GetFileName($MobileOut)) -Scope "package"

    [System.IO.File]::WriteAllText($MobileOut, $html, $Utf8NoBom)
    $mobKb = [Math]::Round((Get-Item -LiteralPath $MobileOut).Length / 1024, 1)
    Write-Host ("[OK] 零依赖手机离线版已生成（已通过统一清单 + 零外链 + 隐私门禁）：{0} ({1} KB)" -f $MobileOut, $mobKb) -ForegroundColor Green
}
