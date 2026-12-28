param(
    [switch]$PackTeammateZip,
    [switch]$PackMobileHtml
)

# Derives multi-res ICO + PWA PNGs from src/icon-512.png (fallback: generated W27 badge),
# refreshes Defender-safe Microsoft-signed Windows shortcuts, and optionally builds:
#   - dist/2027寒假执行台-队友分发版.zip   (zero-false-positive Windows teammate package)
#   - dist/2027寒假执行台-手机离线版.html  (zero-dependency single-file offline mobile bundle)

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$AppDir = Join-Path $RootDir "app"
$SrcDir = Join-Path $RootDir "src"
$DistDir = Join-Path $RootDir "dist"
if (-not (Test-Path $AppDir)) { New-Item -ItemType Directory -Path $AppDir -Force | Out-Null }

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression.FileSystem

$LeakPattern = 'https://[a-z0-9-]+\.(feishu\.cn|larksuite\.com)/(base|app)/[A-Za-z0-9]+|https://open\.(feishu\.cn|larksuite\.com)/open-apis/bot/v2/hook/[A-Za-z0-9-]+|\b(tbl|bascn|reczz)[A-Za-z0-9]{8,}\b|\b(oc_|ou_|cli_)[A-Za-z0-9]{8,}\b|[A-Z]:\\Users\\'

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

Write-Host "[1/4] 派生应用图标资产（ICO + PWA PNG）..." -ForegroundColor Cyan
$appIco = Join-Path $AppDir "app.ico"
$favIco = Join-Path $SrcDir "favicon.ico"
$master512Path = Join-Path $SrcDir "icon-512.png"
$icon192Path = Join-Path $SrcDir "icon-192.png"

$masterImg = $null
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

Write-Host "[2/4] 刷新微软签名宿主应用入口 2027寒假执行台.lnk ..." -ForegroundColor Cyan
$deskLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "2027寒假执行台.lnk"
if (Test-Path $deskLnk) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RootDir "install-shortcut.ps1") -AlsoDesktop
} else {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RootDir "install-shortcut.ps1")
}

if ($PackTeammateZip) {
    Write-Host "[3/4] 打包零误报、零隐私队友分发版 ZIP ..." -ForegroundColor Cyan
    $StageRoot = Join-Path $DistDir "_stage_teammate"
    $PkgDir = Join-Path $StageRoot "2027寒假执行台"
    $ZipPath = Join-Path $DistDir "2027寒假执行台-队友分发版.zip"

    if (Test-Path $StageRoot) { Remove-Item $StageRoot -Recurse -Force }
    if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
    New-Item -ItemType Directory -Path $PkgDir -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $PkgDir "app") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $PkgDir "data") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $PkgDir "src\plans") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $PkgDir "src\assets\bg") -Force | Out-Null

    # Copy ONLY clean public files (ZERO unsigned .exe, ZERO personal configs/state/HANDOFF/lark-cli!)
    $topFiles = @("安装桌面应用.bat", "install-shortcut.ps1", "启动工作台.bat", "配置飞书连接.bat", "index.html", "sw.js", "README.md", ".env.example", "server.ps1", "feishu-bridge.ps1", "setup-feishu.ps1")
    foreach ($f in $topFiles) {
        Copy-Item -LiteralPath (Join-Path $RootDir $f) -Destination (Join-Path $PkgDir $f) -Force
    }
    Copy-Item -LiteralPath $appIco -Destination (Join-Path $PkgDir "app\app.ico") -Force
    Copy-Item -LiteralPath (Join-Path $RootDir "data\feishu-config.example.json") -Destination (Join-Path $PkgDir "data\feishu-config.example.json") -Force
    foreach ($sf in @("app.js", "data.js", "store.js", "styles.css", "manifest.json", "favicon.ico", "icon-192.png", "icon-512.png")) {
        Copy-Item -LiteralPath (Join-Path $RootDir "src\$sf") -Destination (Join-Path $PkgDir "src\$sf") -Force
    }
    foreach ($pf in @("route-b-140h.js", "custom.example.js")) {
        Copy-Item -LiteralPath (Join-Path $RootDir "src\plans\$pf") -Destination (Join-Path $PkgDir "src\plans\$pf") -Force
    }
    foreach ($bgf in @("qinglv.webp", "moye.webp", "xuanzhi.webp")) {
        $bgSrc = Join-Path $RootDir "src\assets\bg\$bgf"
        if (Test-Path $bgSrc) {
            Copy-Item -LiteralPath $bgSrc -Destination (Join-Path $PkgDir "src\assets\bg\$bgf") -Force
        }
    }

    $quickStart = @"
============================================================
  学习工作台 · 1 分钟上手指南（零依赖 · 零杀毒误报 · 完全离线）
============================================================

1. 解压整个文件夹到任意位置（不要直接在压缩包预览里双击运行）。
2. 首次启动：双击「安装桌面应用.bat」
   - 自动在桌面和当前目录生成带专属应用图标的入口并直接弹出无边框独立应用窗口；
   - 以后直接双击桌面图标即可启动，用完点软件左下角「保存并退出…」自动保存并停服。
   - 本包不含任何无签名 .exe，全部走系统自带微软签名宿主，不会触发 Windows Defender 误报删除。
3. 零门槛开始你的学习计划（三步就开跑）：
   - 首次打开直接把要做的事逐行粘贴进来（支持 # 标题、## 方向、! 必做、@YYYY-MM-DD 截止日，不写标记也能直接用）；
   - 点「看一下安排」核对日期和任务 → 点「创建并开始」立刻进入今日学习计时或打卡；
   - 也可导入队友发来的 .plan.json 纯模板，或点「体验寒假示范」查看内置 2027 寒假 140h 路线 B 示范。
4. 接入飞书队友群进度同步（可选，默认关闭发群）：
   - 点左侧「分享进度 / 飞书同步」可离线复制 6 项脱敏摘要；
   - 如需发群，点「设备共用群设置」填入群机器人 Webhook，先点「预检（不发送）」，确认无误后再发送。
5. 安全与隐私约定：
   - 本分发包不含任何他人数据或密钥；你的通用计划保存在本机 data/user-plans-v1/（原版示范保存在 data/state.json）；
   - 纯模板（*.plan.json）仅含任务与日期安排，个人备份（*.study-backup.json）含学习记录，请勿误发给队友；
   - Webhook 密钥只写入本机 Windows 用户级环境变量，绝不写进任何代码、模板或备份文件。
"@
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $PkgDir "队友1分钟上手.txt"), $quickStart, $Utf8NoBom)

    # Mandatory pre-zip privacy gate: verify zero personal files & zero leaked tokens/paths!
    foreach ($forbidden in @("data\eda-topics", "data\feishu-config.json", "data\state.json", "data\state.backup.json", "data\user-plans-v1", "data\legacy-conflict-snapshots", "HANDOFF.md", "src\plans\custom.js")) {
        if (Test-Path (Join-Path $PkgDir $forbidden)) {
            Remove-Item $StageRoot -Recurse -Force
            throw "隐私门禁拦截：分发包中发现禁止包含的个人文件 $forbidden"
        }
    }
    $forbiddenGlobs = Get-ChildItem -Path $PkgDir -Recurse -File | Where-Object { $_.Name -match '\.(plan|study-backup)\.json$|\.pre-reset\.bak$' }
    if ($forbiddenGlobs) {
        Remove-Item $StageRoot -Recurse -Force
        throw ("隐私门禁拦截：分发包中发现禁止包含的个人计划/备份文件 {0}" -f $forbiddenGlobs[0].Name)
    }
    $textFiles = Get-ChildItem -Path $PkgDir -Recurse -File | Where-Object { $_.Extension -notin @(".ico", ".png", ".webp", ".jpg") }
    foreach ($tf in $textFiles) {
        $content = [System.IO.File]::ReadAllText($tf.FullName, [System.Text.Encoding]::UTF8)
        if ($content -match $LeakPattern) {
            Remove-Item $StageRoot -Recurse -Force
            throw ("隐私门禁拦截：文件 {0} 命中敏感模式" -f $tf.Name)
        }
    }

    [System.IO.Compression.ZipFile]::CreateFromDirectory($StageRoot, $ZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
    Remove-Item $StageRoot -Recurse -Force
    $zipKb = [Math]::Round((Get-Item $ZipPath).Length / 1024, 1)
    Write-Host ("[OK] 零误报队友分发包已生成（已通过零隐私泄漏门禁）：{0} ({1} KB)" -f $ZipPath, $zipKb) -ForegroundColor Green
}

if ($PackMobileHtml) {
    Write-Host "[4/4] 打包零依赖单文件手机离线版 HTML ..." -ForegroundColor Cyan
    if (-not (Test-Path $DistDir)) { New-Item -ItemType Directory -Path $DistDir -Force | Out-Null }
    $MobileOut = Join-Path $DistDir "2027寒假执行台-手机离线版.html"
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    $html = [System.IO.File]::ReadAllText((Join-Path $RootDir "index.html"), [System.Text.Encoding]::UTF8)
    $css = [System.IO.File]::ReadAllText((Join-Path $SrcDir "styles.css"), [System.Text.Encoding]::UTF8)
    $inlineBgParts = @()
    foreach ($bgId in @("qinglv", "moye", "xuanzhi")) {
        $bgFile = Join-Path $SrcDir "assets\bg\$bgId.webp"
        if (Test-Path $bgFile) {
            $bgUri = "data:image/webp;base64," + [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($bgFile))
            # Replace CSS url("./assets/bg/<id>.webp") with none so base64 isn't duplicated; boot script + app.js read __INLINE_BG_MAP__
            $css = $css.Replace('url("./assets/bg/' + $bgId + '.webp")', "none")
            $inlineBgParts += ('"' + $bgId + '":"' + $bgUri + '"')
        }
    }
    $cssSafe = [regex]::Replace($css, '(?i)</style>', '<\/style>')
    $inlineBgScript = if ($inlineBgParts.Count -gt 0) { '<script>window.__INLINE_BG_MAP__={' + ($inlineBgParts -join ",") + '};(function(){var t=document.documentElement.dataset.theme||"qinglv";if(!document.documentElement.style.getPropertyValue("--bg-image")&&window.__INLINE_BG_MAP__[t]){document.documentElement.style.setProperty("--bg-image","url("+window.__INLINE_BG_MAP__[t]+")");}})();</script>' + "`n" } else { "" }

    $icon192B64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($icon192Path))
    $icon192Uri = "data:image/png;base64,$icon192B64"

    # Compact 96px PNG for inline 24px/34px brand avatars (crisp on 3x retina, ~4x smaller than 192px)
    $srcBytes = [System.IO.File]::ReadAllBytes($icon192Path)
    $msIn = New-Object System.IO.MemoryStream(,$srcBytes)
    $img192 = [System.Drawing.Image]::FromStream($msIn)
    $bmp96 = Resize-SquareBitmap -SrcImg $img192 -Size 96
    $msOut = New-Object System.IO.MemoryStream
    try {
        $bmp96.Save($msOut, [System.Drawing.Imaging.ImageFormat]::Png)
        $avatar96Uri = "data:image/png;base64," + [Convert]::ToBase64String($msOut.ToArray())
    } finally {
        $msOut.Dispose(); $bmp96.Dispose(); $img192.Dispose(); $msIn.Dispose()
    }

    # Remove relative links & SW registration not valid under file:// on mobile
    $html = [regex]::Replace($html, '(?m)^\s*<link rel="icon" type="image/x-icon" href="\./src/favicon\.ico">\r?\n?', '')
    $html = [regex]::Replace($html, '(?m)^\s*<link rel="manifest" href="\./src/manifest\.json">\r?\n?', '')
    $html = [regex]::Replace($html, '(?s)\s*<script id="sw-register">.*?</script>', '')

    # Use literal System.String.Replace so '$' in CSS/JS is never interpreted as regex groups
    $html = $html.Replace('href="./src/icon-192.png"', ('href="' + $icon192Uri + '"'))
    $html = $html.Replace('src="./src/icon-192.png"', ('src="' + $avatar96Uri + '"'))
    $html = $html.Replace('<link rel="stylesheet" href="./src/styles.css">', "<style>`n$cssSafe`n</style>`n$inlineBgScript")

    $jsMap = @(
        @('<script defer src="./src/plans/route-b-140h.js"></script>', (Join-Path $SrcDir "plans\route-b-140h.js")),
        @('<script defer src="./src/data.js"></script>', (Join-Path $SrcDir "data.js")),
        @('<script defer src="./src/store.js"></script>', (Join-Path $SrcDir "store.js")),
        @('<script defer src="./src/app.js"></script>', (Join-Path $SrcDir "app.js"))
    )
    foreach ($pair in $jsMap) {
        $tag = $pair[0]
        $jsPath = $pair[1]
        if (-not $html.Contains($tag)) {
            throw "手机离线版打包失败：index.html 中未找到预期脚本标签 $tag"
        }
        $js = [System.IO.File]::ReadAllText($jsPath, [System.Text.Encoding]::UTF8)
        $jsSafe = [regex]::Replace($js, '(?i)</script>', '<\/script>')
        $html = $html.Replace($tag, "<script>`n$jsSafe`n</script>")
    }

    if ($html -match '(href|src)=["'']\./src/') {
        throw "手机离线版校验失败：产物中仍残留 ./src/ 外部资源引用"
    }
    $htmlWithoutBase64 = [regex]::Replace($html, 'data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+', 'data:image/REDACTED')
    if ($htmlWithoutBase64 -match $LeakPattern) {
        throw "隐私门禁拦截：手机离线版 HTML 命中敏感模式"
    }

    [System.IO.File]::WriteAllText($MobileOut, $html, $Utf8NoBom)
    $mobKb = [Math]::Round((Get-Item $MobileOut).Length / 1024, 1)
    Write-Host ("[OK] 零依赖手机离线版已生成（已通过零外链 + 零隐私门禁）：{0} ({1} KB)" -f $MobileOut, $mobKb) -ForegroundColor Green
}
