param(
    [switch]$AlsoDesktop,
    [switch]$LaunchNow
)

# Creates Defender-safe Microsoft-signed Windows app shortcuts (with custom W27 icon, minimized host)
$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$IcoPath = Join-Path $RootDir "app\app.ico"
$ServerPs1 = Join-Path $RootDir "server.ps1"
$PsExe = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"

function New-AppShortcut([string]$LnkPath) {
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($LnkPath)
    $sc.TargetPath = $PsExe
    $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$ServerPs1`" -AppWindow"
    $sc.WorkingDirectory = $RootDir
    if (Test-Path $IcoPath) { $sc.IconLocation = "$IcoPath,0" }
    $sc.WindowStyle = 7 # Minimized host; standalone frameless app window opens directly
    $sc.Description = "2027 寒假 50 天与年度竞赛执行工作台（可连飞书）"
    $sc.Save()
}

$localLnk = Join-Path $RootDir "2027寒假执行台.lnk"
New-AppShortcut -LnkPath $localLnk
Write-Host "[OK] 已在当前目录生成带 W27 图标的应用入口：2027寒假执行台.lnk" -ForegroundColor Green

if ($AlsoDesktop) {
    $desktopDir = [Environment]::GetFolderPath("Desktop")
    $deskLnk = Join-Path $desktopDir "2027寒假执行台.lnk"
    New-AppShortcut -LnkPath $deskLnk
    Write-Host "[OK] 已同步创建桌面快捷方式：桌面\2027寒假执行台" -ForegroundColor Green
}

if ($LaunchNow) {
    Start-Process -FilePath $localLnk
}
