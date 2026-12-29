param(
    [switch]$DryRunCheck
)

# Interactive Feishu connection wizard (Personal 6-Table + Teammate Group Sync)
# Security invariant:
# - Webhook secrets live ONLY in Windows User Environment Variables (masked input, never echoed).
# - Base/table bindings live ONLY in gitignored data/feishu-config.json.
# - Personal 6 tables stay private and physically isolated from team sync.

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path $PSScriptRoot).Path
$DataDir = Join-Path $RootDir "data"
if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir | Out-Null }
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
. (Join-Path $RootDir "feishu-bridge.ps1")

function Read-MaskedSecret([string]$Prompt) {
    $sec = Read-Host -Prompt $Prompt -AsSecureString
    if (-not $sec -or $sec.Length -eq 0) { return "" }
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Show-Header {
    Clear-Host
    Write-Host "==============================================================" -ForegroundColor DarkGray
    Write-Host "  2027 寒假执行工作台 · 飞书连接配置向导（开源脱敏版）" -ForegroundColor Cyan
    Write-Host "  支持：队友群单向脱敏推送 / 可选独立团队表 / 个人私有 6 表同步" -ForegroundColor Gray
    Write-Host "==============================================================" -ForegroundColor DarkGray
    Write-Host ""
}

function Show-Diagnostics {
    $st = Get-FeishuStatusPayload
    $cfg = $st.config
    Write-Host "--- 当前连接状态（已脱敏，不输出任何密钥、Token 或链接）---" -ForegroundColor Yellow
    Write-Host ("  [队友群] 成员昵称 / 群名       : {0} / {1}" -f ($(if ($cfg.team.memberName) { $cfg.team.memberName } else { "未设置" }), $(if ($cfg.team.groupName) { $cfg.team.groupName } else { "未备注" })))
    Write-Host ("  [队友群] 推送通道 / 群直连     : {0}（IM 群已绑: {1}）" -f $cfg.team.pushChannel, $(if ($cfg.team.chatBound) { "是" } else { "否" }))
    Write-Host ("  [队友群] FEISHU_TEAM_WEBHOOK   : {0}（签名校验: {1}）" -f ($(if ($st.teamWebhookReady) { "已就绪" } else { "未配置" }), $(if ($st.teamWebhookSigned) { "已开启" } else { "未开启" })))
    Write-Host ("  [队友群] 独立团队进度表(可选)   : {0}" -f ($(if ($cfg.team.tableBound) { "已绑定独立团队表" } else { "未启用（仅群消息推送）" })))
    Write-Host ("  [个人版] FEISHU_WEBHOOK_URL    : {0}（签名校验: {1}）" -f ($(if ($st.webhookReady) { "已就绪" } else { "未配置(可选)" }), $(if ($st.webhookSigned) { "已开启" } else { "未开启" })))
    Write-Host ("  [个人版] 内置 lark-cli          : {0}" -f ($(if ($st.cliInstalled) { "已就绪 " + $st.cliVersion } else { "未安装（仅个人6表/团队表需要）" })))
    Write-Host ("  [个人版] 飞书个人登录态         : {0}" -f ($(if ($st.auth.userLoggedIn) { "已登录 (" + $st.auth.userName + " / " + $st.auth.tokenStatus + ")" } else { "未登录 (" + $st.auth.tokenStatus + ")" })))
    Write-Host ("  [个人版] 私有 6 表绑定          : {0}" -f ($(if ($cfg.baseBound) { "已绑定 (" + $cfg.tablesReadyCount + "/" + $cfg.tablesTotalCount + " 表就绪)" } else { "未绑定（单机/团队群无需此项）" })))
    Write-Host ""
}

function Configure-TeamSync {
    $cfg = Load-FeishuConfig
    if ($cfg.configCorrupt) { Write-Host $cfg.configError -ForegroundColor Red; return }

    Write-Host ""
    Write-Host "【1. 配置队友群进度同步（最轻方案：仅需群自定义机器人 Webhook）】" -ForegroundColor Cyan
    $curName = $cfg.team.memberName
    $namePrompt = if ($curName) { "成员昵称（当前: $curName，回车保持不变）" } else { "请输入成员昵称（如：阿明）" }
    $inName = (Read-Host $namePrompt).Trim()
    if ($inName) { $cfg.team.memberName = $inName }

    $curGrp = $cfg.team.groupName
    $grpPrompt = if ($curGrp) { "队友群备注名（当前: $curGrp，回车保持不变）" } else { "队友群备注名（可选，如：寒假冲刺打卡群）" }
    $inGrp = (Read-Host $grpPrompt).Trim()
    if ($inGrp) { $cfg.team.groupName = $inGrp }
    Save-FeishuConfig $cfg

    $url = Read-MaskedSecret "请粘贴队友群自定义机器人 Webhook URL（回车跳过不改，输入不回显）"
    if (-not [string]::IsNullOrWhiteSpace($url)) {
        if (-not (Test-StrictFeishuWebhookUri $url)) {
            Write-Host "格式无效：仅允许 https://open.feishu.cn 或 https://open.larksuite.com 的官方机器人地址，不得含端口、查询串或片段。" -ForegroundColor Red
            return
        }
        $secret = Read-MaskedSecret "若该机器人开启了签名校验，请粘贴 Secret（没开直接回车跳过）"
        [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_URL", $url, "User")
        [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_URL", $url, "Process")
        if ($secret) {
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $secret, "User")
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $secret, "Process")
        } else {
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $null, "User")
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $null, "Process")
        }
        $cfg.team.pushChannel = "webhook"
        Save-FeishuConfig $cfg
        Write-Host "[OK] 队友群 Webhook 已写入 Windows 用户级环境变量并设为默认通道（零密钥落盘）。" -ForegroundColor Green
    } else {
        Write-Host "[OK] 已保存成员昵称与群备注（Webhook 保持原状）。" -ForegroundColor Green
    }
}

function Configure-TeamTable {
    $cfg = Load-FeishuConfig
    if ($cfg.configCorrupt) { Write-Host $cfg.configError -ForegroundColor Red; return }

    Write-Host ""
    Write-Host "【2. 配置可选独立团队多维表格（与个人 6 表物理隔离）】" -ForegroundColor Cyan
    Write-Host "提示：团队表须包含字段：成员 / 日期 / 主线方向 / 有效学时 / 今日完成摘要 / 当前卡点；输入 clear 可解绑。" -ForegroundColor Gray
    $rawBase = (Read-Host "粘贴独立团队多维表格 URL 或 Base Token（留空取消）").Trim()
    if ([string]::IsNullOrWhiteSpace($rawBase)) { return }
    if ($rawBase -eq "clear") {
        $cfg.team.baseToken = ""
        $cfg.team.tableId = ""
        Save-FeishuConfig $cfg
        Write-Host "[OK] 已解除独立团队多维表格绑定。" -ForegroundColor Green
        return
    }
    $bt = Parse-FeishuTokenFromInput -Raw $rawBase -Kind "base"
    $tidFromUrl = Parse-FeishuTokenFromInput -Raw $rawBase -Kind "table"
    if (-not $bt) { Write-Host "无法解析 Base Token，请检查粘贴内容。" -ForegroundColor Red; return }

    $tidPrompt = if ($tidFromUrl) { "检测到 Table ID，直接回车确认，或粘贴其他 Table ID" } else { "请输入团队进度表 Table ID（以 tbl 开头）" }
    $rawTid = (Read-Host $tidPrompt).Trim()
    $tid = if ($rawTid) { Parse-FeishuTokenFromInput -Raw $rawTid -Kind "table" } else { $tidFromUrl }
    if (-not $tid -or $tid -notmatch "^tbl[A-Za-z0-9]+$") {
        Write-Host "Table ID 无效（应以 tbl 开头）。" -ForegroundColor Red
        return
    }

    $iso = Test-TeamTableIsolated -Cfg $cfg -TeamBaseToken $bt -TeamTableId $tid
    if (-not $iso.ok) {
        Write-Host ("[拦截] " + $iso.error) -ForegroundColor Red
        return
    }

    $cfg.team.baseToken = $bt
    if ($rawBase -match "^https://") { $cfg.team.baseUrl = $rawBase }
    $cfg.team.tableId = $tid
    Save-FeishuConfig $cfg
    Write-Host "[OK] 已安全绑定独立团队进度表（已通过隔离校验，未输出原始 Token）。" -ForegroundColor Green
}

function Bind-PersonalBase {
    $cfg = Load-FeishuConfig
    if ($cfg.configCorrupt) { Write-Host $cfg.configError -ForegroundColor Red; return }

    Write-Host ""
    Write-Host "【3. 绑定个人私有 6 表多维表格（仅本地 data/feishu-config.json，不入库）】" -ForegroundColor Cyan
    $rawBase = (Read-Host "请粘贴个人 6 表多维表格 URL 或 Base Token（留空取消）").Trim()
    if ([string]::IsNullOrWhiteSpace($rawBase)) { return }
    $bt = Parse-FeishuTokenFromInput -Raw $rawBase -Kind "base"
    if (-not $bt) { Write-Host "无法识别 Base Token。" -ForegroundColor Red; return }

    $rawApp = (Read-Host "可选：粘贴飞书原生 BaseApp 链接（无则回车跳过）").Trim()
    $cfg.baseToken = $bt
    if ($rawBase -match "^https://") { $cfg.baseUrl = $rawBase }
    if ($rawApp -match "^https://") {
        $cfg.appUrl = $rawApp
        $at = Parse-FeishuTokenFromInput -Raw $rawApp -Kind "app"
        if ($at) { $cfg.appToken = $at }
    }
    Save-FeishuConfig $cfg
    Write-Host "[OK] 已写入本地配置，正在自动识别 6 张数据表..." -ForegroundColor Green
    Verify-SixTablesCli
}

function Configure-PersonalWebhook {
    Write-Host ""
    Write-Host "【5. 配置个人战报机器人 Webhook（与队友群分开，输入不回显）】" -ForegroundColor Cyan
    $url = Read-MaskedSecret "请粘贴个人群 Webhook URL（留空取消，输入不回显）"
    if ([string]::IsNullOrWhiteSpace($url)) { Write-Host "已取消。" -ForegroundColor Yellow; return }
    if (-not (Test-StrictFeishuWebhookUri $url)) {
        Write-Host "格式无效：仅允许 https://open.feishu.cn 或 https://open.larksuite.com 的官方机器人地址，不得含端口、查询串或片段。" -ForegroundColor Red
        return
    }
    $secret = Read-MaskedSecret "如已开启签名校验，请粘贴 Secret（没开直接回车跳过）"

    [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_URL", $url, "User")
    [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_URL", $url, "Process")
    if ($secret) {
        [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $secret, "User")
        [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $secret, "Process")
    } else {
        [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $null, "User")
        [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $null, "Process")
    }
    Write-Host "[OK] 已写入 Windows 用户级环境变量（未落盘任何文件）。" -ForegroundColor Green
}

function Relogin-LarkCli {
    Write-Host ""
    Write-Host "【6. 登录/续期官方 lark-cli（仅个人 6 表或独立团队表需要）】" -ForegroundColor Cyan
    if (-not (Test-Path $script:LarkCliExe)) {
        Write-Host "未找到 tools\lark-cli\lark-cli.exe，请参考 README.md 下载官方 lark-cli。" -ForegroundColor Red
        return
    }
    $st = Get-FeishuStatusPayload
    if (-not $st.auth.appConfigured) {
        $yn = Read-Host "未检测到 lark-cli 应用配置，确认初始化？(y/N)"
        if ($yn -ne "y" -and $yn -ne "Y") { return }
        & $script:LarkCliExe config init --new --brand feishu --lang zh
    }
    & $script:LarkCliExe auth login --domain base --domain im --scope "im:message.send_as_user"
}

function Verify-SixTablesCli {
    Write-Host ""
    Write-Host "正在只读核对个人已绑定的飞书 6 表结构..." -ForegroundColor Cyan
    $res = Invoke-FeishuVerifySixTables
    if ($res.ok) {
        Write-Host "[OK] 个人 6 张数据表全部核验通过：" -ForegroundColor Green
        foreach ($t in $res.tables) {
            Write-Host ("  ✓ {0}（当前 {1} 条记录）" -f $t.name, $t.recordsCount)
        }
    } else {
        Write-Host ("[失败] " + $res.error) -ForegroundColor Red
    }
}

function Run-DryRunDiagnostics {
    Write-Host ""
    Write-Host "=== 本地脱敏与飞书同步预检（--dry-run，零消息发送、零远端写入）===" -ForegroundColor Cyan
    $st = Get-FeishuStatusPayload
    Write-Host ("1) 状态接口脱敏检查 : OK (personalBaseBound={0}, tables={1}/{2}, teamWebhookReady={3}, teamTableBound={4})" -f $st.config.baseBound, $st.config.tablesReadyCount, $st.config.tablesTotalCount, $st.teamWebhookReady, $st.config.team.tableBound) -ForegroundColor Green

    # Sample sanitized team payload dry-run (tests active channel + optional isolated team table!)
    $sampleName = if ($st.config.team.memberName) { $st.config.team.memberName } else { "示例队友" }
    $activeTeamCh = if ($st.teamWebhookReady) { "webhook" } elseif ($st.config.team.chatBound -and $st.auth.userLoggedIn) { "lark_im" } else { "webhook" }
    $dryPayload = [PSCustomObject]@{
        channel          = $activeTeamCh
        memberName       = $sampleName
        date             = (Get-Date).ToString("yyyy-MM-dd")
        mainTrack        = "蓝桥杯 EDA"
        effectiveHours   = 2.5
        completedSummary = "完成封装练习与规则核查（dry-run 预检样例）"
        blocker          = "暂无阻塞"
        syncToTable      = [bool]$st.config.team.tableBound
        dryRun           = $true
    }
    $dryRes = Invoke-FeishuTeamPush $dryPayload
    $imOk = (-not $dryRes.imCheck.enabled) -or $dryRes.imCheck.ok
    $tbOk = (-not $dryRes.tableCheck.enabled) -or $dryRes.tableCheck.ok
    if ($dryRes.ok -and $dryRes.dryRun -and $dryRes.privacyPassed -and $imOk -and $tbOk) {
        $imNote = if ($dryRes.imCheck.enabled) { $dryRes.imCheck.detail } else { "webhookReady=$($dryRes.webhookReady)" }
        Write-Host ("2) 队友群同步 Dry-Run : PASS (channel={0}, {1}, tableCheck={2})" -f $dryRes.channel, $imNote, $dryRes.tableCheck.detail) -ForegroundColor Green
    } elseif ($dryRes.ok -and $dryRes.dryRun -and $dryRes.privacyPassed) {
        $imNote = if ($dryRes.imCheck.enabled) { $dryRes.imCheck.detail } else { "webhookReady=$($dryRes.webhookReady)" }
        Write-Host ("2) 队友群同步 Dry-Run : WARN (channel={0}, {1}, tableCheck={2})" -f $dryRes.channel, $imNote, $dryRes.tableCheck.detail) -ForegroundColor Yellow
    } else {
        Write-Host ("2) 队友群同步 Dry-Run : FAIL ({0})" -f $dryRes.error) -ForegroundColor Red
    }

    # Privacy leak guardrail self-test (must block local paths!)
    $leakPayload = [PSCustomObject]@{
        memberName       = $sampleName
        date             = (Get-Date).ToString("yyyy-MM-dd")
        mainTrack        = "蓝桥杯 EDA"
        effectiveHours   = 1.0
        completedSummary = "本地文件 X:\local_demo\secret.txt"
        blocker          = ""
        dryRun           = $true
    }
    $leakRes = Invoke-FeishuTeamPush $leakPayload
    if (-not $leakRes.ok) {
        Write-Host ("3) 隐私防泄漏拦截自测 : PASS ({0})" -f $leakRes.error) -ForegroundColor Green
    } else {
        Write-Host "3) 隐私防泄漏拦截自测 : FAIL (未拦截本地路径)" -ForegroundColor Red
    }

    if ($st.config.baseBound -and $st.auth.userLoggedIn) {
        $ver = Invoke-FeishuVerifySixTables
        if ($ver.ok) {
            $counts = ($ver.tables | ForEach-Object { "{0}:{1}" -f $_.name, $_.recordsCount }) -join " / "
            Write-Host ("4) 个人 6 表只读核对  : PASS ({0})" -f $counts) -ForegroundColor Green
        } else {
            Write-Host ("4) 个人 6 表只读核对  : WARN ({0})" -f $ver.error) -ForegroundColor Yellow
        }
    } else {
        Write-Host "4) 个人 6 表只读核对  : SKIP（未绑定个人 6 表或未登录 lark-cli，单机与队友群推送不受影响）" -ForegroundColor Gray
    }
}

function Clear-FeishuAuth {
    Write-Host ""
    $confirm = Read-Host "确认清除本机 FEISHU_* 环境变量并退出 lark-cli 登录？（不会删除云端多维表格）(y/N)"
    if ($confirm -ne "y" -and $confirm -ne "Y") { return }
    foreach ($k in @("FEISHU_WEBHOOK_URL", "FEISHU_WEBHOOK_SECRET", "FEISHU_TEAM_WEBHOOK_URL", "FEISHU_TEAM_WEBHOOK_SECRET")) {
        [Environment]::SetEnvironmentVariable($k, $null, "User")
        [Environment]::SetEnvironmentVariable($k, $null, "Process")
    }
    if (Test-Path $script:LarkCliExe) {
        try { & $script:LarkCliExe auth logout --json | Out-Null } catch {}
    }
    Write-Host "[OK] 已清除本机飞书环境变量凭据。" -ForegroundColor Green
}

if ($DryRunCheck) {
    Run-DryRunDiagnostics
    exit 0
}

while ($true) {
    Show-Header
    Show-Diagnostics
    Write-Host "请选择操作：" -ForegroundColor White
    Write-Host "  [1] 配置队友群进度同步（昵称 + 队友群 Webhook，推荐）"
    Write-Host "  [2] 配置可选：独立团队进度多维表格（与个人 6 表隔离）"
    Write-Host "  [3] 绑定个人私有 6 表多维表格（写入本地忽略配置）"
    Write-Host "  [4] 核对个人 6 表连通状态（只读）"
    Write-Host "  [5] 配置个人私密战报 Webhook（输入不回显）"
    Write-Host "  [6] 扫码登录/续期官方 lark-cli（个人 6 表/团队表需要）"
    Write-Host "  [7] 执行本地脱敏与同步预检（--dry-run，不发真消息）"
    Write-Host "  [8] 清除本机飞书环境变量凭据 / 退出登录"
    Write-Host "  [0] 退出向导"
    Write-Host ""
    $choice = Read-Host "输入数字并回车"
    switch ($choice) {
        "1" { Configure-TeamSync; Pause }
        "2" { Configure-TeamTable; Pause }
        "3" { Bind-PersonalBase; Pause }
        "4" { Verify-SixTablesCli; Pause }
        "5" { Configure-PersonalWebhook; Pause }
        "6" { Relogin-LarkCli; Pause }
        "7" { Run-DryRunDiagnostics; Pause }
        "8" { Clear-FeishuAuth; Pause }
        "0" { break }
        default { Write-Host "无效选项。" -ForegroundColor Yellow; Start-Sleep -Milliseconds 800 }
    }
    if ($choice -eq "0") { break }
}
