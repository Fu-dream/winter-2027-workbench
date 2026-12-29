# Feishu (Lark) Personal 6-Table + Team Group Sync Bridge (v3 open-source hardened)
# Security invariants:
# - Secrets (FEISHU_WEBHOOK_*, FEISHU_TEAM_WEBHOOK_*) ONLY from process/user env vars.
# - Raw Feishu tokens/table IDs/URLs are NEVER exposed in /api/feishu/status JSON.
# - Personal 6 tables remain strictly private; team sync only sends allowlisted, sanitized summary fields.
# - All cloud writes run --dry-run first; reads use in-memory --format json pagination.

$script:LarkCliExe = Join-Path $RootDir "tools\lark-cli\lark-cli.exe"
$script:FeishuConfigFile = Join-Path $DataDir "feishu-config.json"

$script:ExpectedTables = [ordered]@{
    logs     = "学时流水"
    mistakes = "蓝桥错题本"
    weeks    = "50天周进度"
    tasks    = "核心任务与能力台账"
    exams    = "真题模考与熔断判定"
    annual   = "2027全年节奏与红线"
}

function Get-EnvSecret([string]$Name) {
    $v = [Environment]::GetEnvironmentVariable($Name, "Process")
    if ([string]::IsNullOrWhiteSpace($v)) {
        $v = [Environment]::GetEnvironmentVariable($Name, "User")
    }
    if ([string]::IsNullOrWhiteSpace($v)) { return "" }
    return $v.Trim()
}

function Load-FeishuConfig {
    $def = [ordered]@{
        baseToken          = ""
        baseUrl            = ""
        appToken           = ""
        appUrl             = ""
        tables             = [ordered]@{
            logs     = ""
            mistakes = ""
            weeks    = ""
            tasks    = ""
            exams    = ""
            annual   = ""
        }
        recordIds          = [ordered]@{
            tasks = [ordered]@{}
            exams = [ordered]@{}
        }
        team               = [ordered]@{
            memberName      = ""
            groupName       = ""
            chatId          = ""
            pushChannel     = "webhook"
            baseToken       = ""
            baseUrl         = ""
            tableId         = ""
            lastPushAt      = ""
            lastTablePushAt = ""
        }
        chatId             = ""
        chatName           = ""
        defaultPushChannel = "webhook"
        lastPushAt         = ""
        lastPullAt         = ""
        lastSyncAt         = ""
        lastReconcileAt    = ""
        configCorrupt      = $false
        configError        = ""
    }
    if (Test-Path $script:FeishuConfigFile) {
        try {
            $raw = [System.IO.File]::ReadAllText($script:FeishuConfigFile, [System.Text.Encoding]::UTF8)
            $obj = $raw | ConvertFrom-Json
            if ($obj.baseToken) { $def.baseToken = [string]$obj.baseToken }
            if ($obj.baseUrl) { $def.baseUrl = [string]$obj.baseUrl }
            if ($obj.appToken) { $def.appToken = [string]$obj.appToken }
            if ($obj.appUrl) { $def.appUrl = [string]$obj.appUrl }
            if ($obj.chatId) { $def.chatId = [string]$obj.chatId }
            if ($obj.chatName) { $def.chatName = [string]$obj.chatName }
            if ($obj.defaultPushChannel) { $def.defaultPushChannel = [string]$obj.defaultPushChannel }
            if ($obj.lastPushAt) { $def.lastPushAt = [string]$obj.lastPushAt }
            if ($obj.lastPullAt) { $def.lastPullAt = [string]$obj.lastPullAt }
            if ($obj.lastSyncAt) { $def.lastSyncAt = [string]$obj.lastSyncAt }
            if ($obj.lastReconcileAt) { $def.lastReconcileAt = [string]$obj.lastReconcileAt }
            if ($obj.tables) {
                foreach ($k in @("logs", "mistakes", "weeks", "tasks", "exams", "annual")) {
                    if ($null -ne $obj.tables.PSObject.Properties[$k] -and $obj.tables.$k) {
                        $def.tables[$k] = [string]$obj.tables.$k
                    }
                }
            }
            if ($obj.recordIds) {
                if ($obj.recordIds.tasks) {
                    foreach ($p in $obj.recordIds.tasks.PSObject.Properties) {
                        if ($p.Value) { $def.recordIds.tasks[[string]$p.Name] = [string]$p.Value }
                    }
                }
                if ($obj.recordIds.exams) {
                    foreach ($p in $obj.recordIds.exams.PSObject.Properties) {
                        if ($p.Value) { $def.recordIds.exams[[string]$p.Name] = [string]$p.Value }
                    }
                }
            }
            if ($obj.team) {
                foreach ($tk in @("memberName", "groupName", "chatId", "pushChannel", "baseToken", "baseUrl", "tableId", "lastPushAt", "lastTablePushAt")) {
                    if ($null -ne $obj.team.PSObject.Properties[$tk] -and $null -ne $obj.team.$tk) {
                        $def.team[$tk] = [string]$obj.team.$tk
                    }
                }
                if ($def.team.pushChannel -notin @("webhook", "lark_im")) { $def.team.pushChannel = "webhook" }
            }
        } catch {
            # Do NOT silently overwrite a corrupt config file!
            $def.configCorrupt = $true
            $def.configError = "feishu-config.json 解析失败，已进入只读保护，请检查文件语法"
        }
    }
    return $def
}

$script:FeishuConfigGeneration = 0
$script:FeishuStatusCache = $null

function Invalidate-FeishuStatusCache {
    $script:FeishuConfigGeneration++
    $script:FeishuStatusCache = $null
}

function Get-RemainingBudgetMs([int64]$DeadlineMs, [int]$StepCapMs) {
    if ($DeadlineMs -le 0) { return $StepCapMs }
    $rem = [int]($DeadlineMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    if ($rem -le 0) { return 0 }
    if ($rem -lt $StepCapMs) { return $rem }
    return $StepCapMs
}

function Save-FeishuConfig($Cfg) {
    if ($Cfg.configCorrupt) {
        throw "feishu-config.json 处于损坏保护状态，拒绝覆写"
    }
    Invalidate-FeishuStatusCache
    $taskIds = [ordered]@{}
    if ($Cfg.recordIds -and $Cfg.recordIds.tasks) {
        foreach ($k in $Cfg.recordIds.tasks.Keys) {
            if ($Cfg.recordIds.tasks[$k]) { $taskIds[[string]$k] = [string]$Cfg.recordIds.tasks[$k] }
        }
    }
    $examIds = [ordered]@{}
    if ($Cfg.recordIds -and $Cfg.recordIds.exams) {
        foreach ($k in $Cfg.recordIds.exams.Keys) {
            if ($Cfg.recordIds.exams[$k]) { $examIds[[string]$k] = [string]$Cfg.recordIds.exams[$k] }
        }
    }
    $clean = [ordered]@{
        baseToken          = [string]$Cfg.baseToken
        baseUrl            = [string]$Cfg.baseUrl
        appToken           = [string]$Cfg.appToken
        appUrl             = [string]$Cfg.appUrl
        tables             = [ordered]@{
            logs     = [string]$Cfg.tables.logs
            mistakes = [string]$Cfg.tables.mistakes
            weeks    = [string]$Cfg.tables.weeks
            tasks    = [string]$Cfg.tables.tasks
            exams    = [string]$Cfg.tables.exams
            annual   = [string]$Cfg.tables.annual
        }
        recordIds          = [ordered]@{
            tasks = $taskIds
            exams = $examIds
        }
        team               = [ordered]@{
            memberName      = if ($Cfg.team) { [string]$Cfg.team.memberName } else { "" }
            groupName       = if ($Cfg.team) { [string]$Cfg.team.groupName } else { "" }
            chatId          = if ($Cfg.team) { [string]$Cfg.team.chatId } else { "" }
            pushChannel     = if ($Cfg.team -and $Cfg.team.pushChannel -in @("webhook", "lark_im")) { [string]$Cfg.team.pushChannel } else { "webhook" }
            baseToken       = if ($Cfg.team) { [string]$Cfg.team.baseToken } else { "" }
            baseUrl         = if ($Cfg.team) { [string]$Cfg.team.baseUrl } else { "" }
            tableId         = if ($Cfg.team) { [string]$Cfg.team.tableId } else { "" }
            lastPushAt      = if ($Cfg.team) { [string]$Cfg.team.lastPushAt } else { "" }
            lastTablePushAt = if ($Cfg.team) { [string]$Cfg.team.lastTablePushAt } else { "" }
        }
        chatId             = [string]$Cfg.chatId
        chatName           = [string]$Cfg.chatName
        defaultPushChannel = [string]$Cfg.defaultPushChannel
        lastPushAt         = [string]$Cfg.lastPushAt
        lastPullAt         = [string]$Cfg.lastPullAt
        lastSyncAt         = [string]$Cfg.lastSyncAt
        lastReconcileAt    = [string]$Cfg.lastReconcileAt
    }
    $json = $clean | ConvertTo-Json -Depth 6
    $tmp = "$script:FeishuConfigFile.tmp"
    [System.IO.File]::WriteAllText($tmp, $json, $Utf8NoBom)
    Move-Item -Path $tmp -Destination $script:FeishuConfigFile -Force
}

function Parse-FeishuTokenFromInput([string]$Raw, [string]$Kind = "base") {
    $s = if ($Raw) { $Raw.Trim() } else { "" }
    if ([string]::IsNullOrWhiteSpace($s)) { return "" }
    if ($Kind -eq "app" -and $s -match "/app/([A-Za-z0-9]+)") { return $Matches[1] }
    if ($Kind -eq "base" -and $s -match "/base/([A-Za-z0-9]+)") { return $Matches[1] }
    if ($Kind -eq "table" -and $s -match "[?&]table=(tbl[A-Za-z0-9]+)") { return $Matches[1] }
    if ($s -match "^[A-Za-z0-9_-]{8,64}$") { return $s }
    return ""
}

function Test-TeamTableIsolated($Cfg, [string]$TeamBaseToken, [string]$TeamTableId) {
    if ([string]::IsNullOrWhiteSpace($TeamBaseToken) -or [string]::IsNullOrWhiteSpace($TeamTableId)) {
        return @{ ok = $false; error = "团队多维表格 Base Token 或 Table ID 为空" }
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$Cfg.baseToken) -and $TeamBaseToken -eq [string]$Cfg.baseToken) {
        return @{ ok = $false; error = "安全隔离拦截：禁止将团队进度表指向个人 6 表所在的多维表格，请使用独立的团队共享多维表格！" }
    }
    foreach ($k in $script:ExpectedTables.Keys) {
        $pt = [string]$Cfg.tables[$k]
        if ($pt -and $TeamTableId -eq $pt) {
            return @{ ok = $false; error = "安全隔离拦截：团队表 ID 与个人私有表冲突，已拒绝访问！" }
        }
    }
    return @{ ok = $true }
}

function Invoke-LarkCli {
    param(
        [string[]]$ArgList,
        [string]$StdinText = $null,
        [int]$TimeoutMs = 30000
    )
    if (-not (Test-Path $script:LarkCliExe)) {
        return @{ ok = $false; exitCode = -1; error = "未找到内置 lark-cli.exe"; stdout = ""; stderr = ""; json = $null }
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $script:LarkCliExe
    $psi.WorkingDirectory = $RootDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $psi.EnvironmentVariables["LARKSUITE_CLI_NO_UPDATE_NOTIFIER"] = "1"
    $psi.EnvironmentVariables["LARKSUITE_CLI_NO_SKILLS_NOTIFIER"] = "1"
    if ($null -ne $StdinText) { $psi.RedirectStandardInput = $true }

    $quoted = foreach ($a in $ArgList) {
        if ($a -match '[\s"]') {
            '"' + ($a -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
        } elseif ($a.Length -eq 0) {
            '""'
        } else {
            $a
        }
    }
    $psi.Arguments = ($quoted -join " ")

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $null = $proc.Start()

    if ($null -ne $StdinText) {
        $sw = New-Object System.IO.StreamWriter($proc.StandardInput.BaseStream, $Utf8NoBom)
        $sw.Write($StdinText)
        $sw.Flush()
        $sw.Close()
    }

    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()

    if (-not $proc.WaitForExit($TimeoutMs)) {
        try { $proc.Kill() } catch {}
        return @{ ok = $false; exitCode = -2; error = "飞书 CLI 调用超时，请稍后先拉取核对再重试"; stdout = ""; stderr = ""; json = $null }
    }

    $stdout = $stdoutTask.Result
    $stderr = $stderrTask.Result
    $code = $proc.ExitCode
    $parsed = $null
    $errMsg = ""

    if (-not [string]::IsNullOrWhiteSpace($stdout)) {
        try { $parsed = $stdout | ConvertFrom-Json } catch {}
    }
    if (-not $parsed -and -not [string]::IsNullOrWhiteSpace($stderr)) {
        try { $parsed = $stderr | ConvertFrom-Json } catch {}
    }

    # Per official lark-shared output contract: check ok == true or exitCode == 0 (NEVER code == 0)
    $isOk = ($code -eq 0)
    if ($parsed -and ($null -ne $parsed.PSObject.Properties["ok"])) {
        $isOk = [bool]$parsed.ok
    }

    if (-not $isOk) {
        if ($code -eq 10) {
            $errMsg = "触发飞书高风险操作确认门禁，请先确认后再操作"
        } elseif ($parsed -and $parsed.error -and $parsed.error.message) {
            $eCode = if ($parsed.error.code) { " [code=$($parsed.error.code)]" } else { "" }
            $errMsg = ([string]$parsed.error.message) + $eCode
        } else {
            $errMsg = "飞书 CLI 返回异常退出码 $code"
        }
    }

    return @{
        ok       = $isOk
        exitCode = $code
        stdout   = $stdout
        stderr   = $stderr
        json     = $parsed
        error    = $errMsg
    }
}

function Parse-SafeDouble($Val) {
    if ($null -eq $Val) { return $null }
    if ($Val -is [double] -or $Val -is [int] -or $Val -is [decimal] -or $Val -is [long]) {
        return [double]$Val
    }
    $s = ([string]$Val).Trim()
    if ([string]::IsNullOrWhiteSpace($s)) { return $null }
    $out = 0.0
    if ([double]::TryParse($s, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$out)) {
        return $out
    }
    return $null
}

function Parse-SafeBool($Val) {
    if ($null -eq $Val) { return $false }
    if ($Val -is [bool]) { return $Val }
    if ($Val -is [int] -or $Val -is [double]) { return ($Val -ne 0) }
    $s = ([string]$Val).Trim().ToLowerInvariant()
    return ($s -eq "true" -or $s -eq "1")
}

function Parse-SingleSelect($Val) {
    if ($null -eq $Val) { return "" }
    if ($Val -is [System.Array]) {
        if ($Val.Count -gt 0 -and $null -ne $Val[0]) { return [string]$Val[0] }
        return ""
    }
    return ([string]$Val).Trim()
}

function Get-SanitizedConfigView($Cfg) {
    $readyCount = 0
    $tableStatus = [ordered]@{}
    foreach ($k in $script:ExpectedTables.Keys) {
        $ok = (-not [string]::IsNullOrWhiteSpace([string]$Cfg.tables[$k]))
        if ($ok) { $readyCount++ }
        $tableStatus[$k] = @{ name = $script:ExpectedTables[$k]; ready = $ok }
    }
    $teamBaseBound = ($Cfg.team -and -not [string]::IsNullOrWhiteSpace([string]$Cfg.team.baseToken) -and -not [string]::IsNullOrWhiteSpace([string]$Cfg.team.tableId))
    return @{
        baseBound          = (-not [string]::IsNullOrWhiteSpace([string]$Cfg.baseToken))
        appBound           = (-not [string]::IsNullOrWhiteSpace([string]$Cfg.appToken))
        hasBaseUrl         = (-not [string]::IsNullOrWhiteSpace([string]$Cfg.baseUrl))
        hasAppUrl          = (-not [string]::IsNullOrWhiteSpace([string]$Cfg.appUrl))
        tablesReadyCount   = $readyCount
        tablesTotalCount   = $script:ExpectedTables.Count
        tables             = $tableStatus
        team               = @{
            memberName      = if ($Cfg.team) { [string]$Cfg.team.memberName } else { "" }
            groupName       = if ($Cfg.team) { [string]$Cfg.team.groupName } else { "" }
            chatBound       = ($Cfg.team -and -not [string]::IsNullOrWhiteSpace([string]$Cfg.team.chatId))
            pushChannel     = if ($Cfg.team -and $Cfg.team.pushChannel -in @("webhook", "lark_im")) { [string]$Cfg.team.pushChannel } else { "webhook" }
            tableBound      = [bool]$teamBaseBound
            hasBaseUrl      = ($Cfg.team -and -not [string]::IsNullOrWhiteSpace([string]$Cfg.team.baseUrl))
            lastPushAt      = if ($Cfg.team) { [string]$Cfg.team.lastPushAt } else { "" }
            lastTablePushAt = if ($Cfg.team) { [string]$Cfg.team.lastTablePushAt } else { "" }
        }
        chatConfigured     = (-not [string]::IsNullOrWhiteSpace([string]$Cfg.chatId))
        chatName           = [string]$Cfg.chatName
        defaultPushChannel = [string]$Cfg.defaultPushChannel
        lastPushAt         = [string]$Cfg.lastPushAt
        lastPullAt         = [string]$Cfg.lastPullAt
        lastSyncAt         = [string]$Cfg.lastSyncAt
        lastReconcileAt    = [string]$Cfg.lastReconcileAt
        configCorrupt      = [bool]$Cfg.configCorrupt
        configError        = [string]$Cfg.configError
    }
}

# S04: Strict Feishu/Lark custom-bot Webhook URI validator & no-redirect HTTPS sender
function Test-StrictFeishuWebhookUri([string]$Url) {
    if ([string]::IsNullOrWhiteSpace($Url)) { return $false }
    $s = $Url.Trim()
    # Exact canonical format: https://open.(feishu.cn|larksuite.com)/open-apis/bot/v2/hook/<alnum-hyphen>
    # Rejects explicit port, userinfo, query, fragment, backslash, dot segments, or lookalike hosts.
    if ($s -cnotmatch '^https://open\.(feishu\.cn|larksuite\.com)/open-apis/bot/v2/hook/[A-Za-z0-9-]+$') {
        return $false
    }
    $parsed = $null
    if (-not [System.Uri]::TryCreate($s, [System.UriKind]::Absolute, [ref]$parsed)) { return $false }
    if ($parsed.Scheme -cne "https") { return $false }
    if ($parsed.Host -cne "open.feishu.cn" -and $parsed.Host -cne "open.larksuite.com") { return $false }
    if (-not $parsed.IsDefaultPort) { return $false }
    if (-not [string]::IsNullOrEmpty($parsed.UserInfo) -or -not [string]::IsNullOrEmpty($parsed.Query) -or -not [string]::IsNullOrEmpty($parsed.Fragment)) { return $false }
    if ($parsed.AbsolutePath -cnotmatch '^/open-apis/bot/v2/hook/[A-Za-z0-9-]+$') { return $false }
    return $true
}

function Invoke-FeishuWebhookPostNoRedirect([string]$Url, [byte[]]$BodyBytes, [int]$TimeoutMs = 15000) {
    if (-not (Test-StrictFeishuWebhookUri $Url)) {
        return @{ ok = $false; error = "Webhook 地址未通过安全校验（仅允许官方飞书/Lark 机器人地址）" }
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $wr = [System.Net.HttpWebRequest]::Create($Url)
    $wr.Method = "POST"
    $wr.ContentType = "application/json; charset=utf-8"
    $wr.AllowAutoRedirect = $false
    $wr.Timeout = $TimeoutMs
    $wr.ReadWriteTimeout = $TimeoutMs
    $wr.ContentLength = $BodyBytes.Length
    try {
        $reqStream = $wr.GetRequestStream()
        try { $reqStream.Write($BodyBytes, 0, $BodyBytes.Length) } finally { $reqStream.Dispose() }
        $resp = $wr.GetResponse()
        try {
            $status = [int]$resp.StatusCode
            if ($status -ge 300 -and $status -lt 400) {
                return @{ ok = $false; error = "飞书 Webhook 拒绝重定向响应" }
            }
            $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try { $raw = $sr.ReadToEnd() } finally { $sr.Dispose() }
            $parsed = $null
            if (-not [string]::IsNullOrWhiteSpace($raw)) {
                try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null }
            }
            $apiOk = $false
            if ($null -ne $parsed) {
                if ($null -ne $parsed.PSObject.Properties["StatusCode"] -and [int]$parsed.StatusCode -eq 0) { $apiOk = $true }
                elseif ($null -ne $parsed.PSObject.Properties["code"] -and [int]$parsed.code -eq 0) { $apiOk = $true }
                elseif ($null -ne $parsed.PSObject.Properties["ok"] -and $parsed.ok -eq $true) { $apiOk = $true }
            }
            if ($status -lt 200 -or $status -ge 300 -or -not $apiOk) {
                return @{ ok = $false; error = "飞书 Webhook 返回失败，请检查机器人地址与签名校验 Secret。" }
            }
            return @{ ok = $true }
        } finally {
            $resp.Close()
        }
    } catch [System.Net.WebException] {
        $httpResp = $_.Exception.Response
        if ($null -ne $httpResp) {
            try {
                $stCode = [int]$httpResp.StatusCode
                if ($stCode -ge 300 -and $stCode -lt 400) {
                    return @{ ok = $false; error = "飞书 Webhook 拒绝重定向响应" }
                }
            } catch {}
            finally { try { $httpResp.Close() } catch {} }
        }
        return @{ ok = $false; error = "请求飞书 Webhook 网络异常，请稍后重试。" }
    } catch {
        return @{ ok = $false; error = "请求飞书 Webhook 网络异常，请稍后重试。" }
    }
}

function Get-FeishuStatusPayload {
    $cfg = Load-FeishuConfig
    $webhookUrl = Get-EnvSecret "FEISHU_WEBHOOK_URL"
    $webhookSecret = Get-EnvSecret "FEISHU_WEBHOOK_SECRET"
    $teamWebhookUrl = Get-EnvSecret "FEISHU_TEAM_WEBHOOK_URL"
    $teamWebhookSecret = Get-EnvSecret "FEISHU_TEAM_WEBHOOK_SECRET"
    $whReady = (Test-StrictFeishuWebhookUri $webhookUrl)
    $whSigned = (-not [string]::IsNullOrWhiteSpace($webhookSecret))
    $tWhReady = (Test-StrictFeishuWebhookUri $teamWebhookUrl)
    $tWhSigned = (-not [string]::IsNullOrWhiteSpace($teamWebhookSecret))
    $hasCli = Test-Path $script:LarkCliExe

    # S05: 10s redacted status cache invalidated on config generation or env readiness changes
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($null -ne $script:FeishuStatusCache -and
        $script:FeishuStatusCache.gen -eq $script:FeishuConfigGeneration -and
        ($nowMs - $script:FeishuStatusCache.ts) -lt 10000 -and
        $script:FeishuStatusCache.hasCli -eq $hasCli -and
        $script:FeishuStatusCache.whReady -eq $whReady -and
        $script:FeishuStatusCache.whSigned -eq $whSigned -and
        $script:FeishuStatusCache.tWhReady -eq $tWhReady -and
        $script:FeishuStatusCache.tWhSigned -eq $tWhSigned) {
        return $script:FeishuStatusCache.payload
    }

    # S05: Shared 15s total status budget across CLI probes
    $statusDeadlineMs = $nowMs + 15000
    $cliVersion = ""
    $auth = @{
        appConfigured = $false
        userLoggedIn  = $false
        userName      = ""
        tokenStatus   = "unconfigured"
        hint          = ""
    }

    if ($hasCli) {
        $b1 = Get-RemainingBudgetMs -DeadlineMs $statusDeadlineMs -StepCapMs 5000
        if ($b1 -gt 0) {
            $verRes = Invoke-LarkCli -ArgList @("--version") -TimeoutMs $b1
            if ($verRes.stdout) { $cliVersion = ($verRes.stdout.Trim() -replace "^lark-cli\s+version\s+", "v") }
        }

        $b2 = Get-RemainingBudgetMs -DeadlineMs $statusDeadlineMs -StepCapMs 8000
        if ($b2 -gt 0) {
            $stRes = Invoke-LarkCli -ArgList @("auth", "status", "--json") -TimeoutMs $b2
            if ($stRes.json) {
                $j = $stRes.json
                $d = if ($j.data) { $j.data } else { $j }
                if ($d.appId -or $d.app_id -or $d.configured -eq $true -or ($d.identities -and $d.identities.bot)) {
                    $auth.appConfigured = $true
                }
                if ($d.identities -and $d.identities.user) {
                    $u = $d.identities.user
                    $auth.userLoggedIn = ($u.status -eq "ready" -or $u.status -eq "authenticated" -or $u.available -eq $true -or $u.tokenStatus -eq "valid" -or $u.tokenStatus -eq "needs_refresh" -or $u.token_status -eq "valid" -or $u.loggedIn -eq $true)
                    if ($u.userName) { $auth.userName = [string]$u.userName }
                    elseif ($u.name) { $auth.userName = [string]$u.name }
                    if ($u.tokenStatus) { $auth.tokenStatus = [string]$u.tokenStatus }
                    elseif ($u.status) { $auth.tokenStatus = [string]$u.status }
                } elseif ($stRes.ok -and $d.identity -eq "user") {
                    $auth.userLoggedIn = $true
                    $auth.appConfigured = $true
                    $auth.tokenStatus = "valid"
                }
            } elseif ($stRes.error) {
                $auth.hint = $stRes.error
            }
        } else {
            $auth.hint = "状态检查总预算（15 秒）已耗尽，请稍后重试"
        }
    }

    $resultPayload = @{
        ok                = $true
        webhookReady      = $whReady
        webhookSigned     = $whSigned
        teamWebhookReady  = $tWhReady
        teamWebhookSigned = $tWhSigned
        cliInstalled      = $hasCli
        cliVersion        = $cliVersion
        auth              = $auth
        config            = (Get-SanitizedConfigView $cfg)
    }
    $script:FeishuStatusCache = @{
        gen       = $script:FeishuConfigGeneration
        ts        = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        hasCli    = $hasCli
        whReady   = $whReady
        whSigned  = $whSigned
        tWhReady  = $tWhReady
        tWhSigned = $tWhSigned
        payload   = $resultPayload
    }
    return $resultPayload
}

function Compute-FeishuWebhookSign([string]$Timestamp, [string]$Secret) {
    $stringToSign = "$Timestamp`n$Secret"
    $keyBytes = $Utf8NoBom.GetBytes($stringToSign)
    $hmac = New-Object System.Security.Cryptography.HMACSHA256(,$keyBytes)
    $hashBytes = $hmac.ComputeHash([byte[]]@())
    $hmac.Dispose()
    return [Convert]::ToBase64String($hashBytes)
}

# Strict privacy-sanitized one-way push to Teammate Study Group (Webhook card + optional isolated team Base table)
function Test-ContainsSensitiveText([string]$Text) {
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    if ($Text -match '(?i)[A-Z]:\\[^\s]{2,}|/(Users|home)/[^\s]{2,}') { return "本地文件路径" }
    if ($Text -match '(?i)open\.(feishu\.cn|larksuite\.com)/open-apis/bot/v2/hook/') { return "飞书 Webhook 地址" }
    if ($Text -match '(?i)https?://[A-Za-z0-9.-]+\.(feishu\.cn|larksuite\.com)/(base|app)/') { return "个人飞书多维表格链接" }
    if ($Text -match '\b(rec|tbl|bascn)[A-Za-z0-9]{10,}\b|\b(oc_|ou_|cli_)[A-Za-z0-9]{8,}\b') { return "飞书内部资源 ID" }
    return $null
}

function Limit-CleanText([string]$Val, [int]$MaxLen, [string]$Fallback) {
    $s = if ($null -eq $Val) { "" } else { ([string]$Val).Trim() }
    if ([string]::IsNullOrWhiteSpace($s)) { return $Fallback }
    $s = ($s -replace "`r`n", "`n" -replace "`r", "`n")
    if ($s.Length -gt $MaxLen) { $s = $s.Substring(0, $MaxLen) + "…" }
    return $s
}

function Invoke-FeishuTeamPush($Payload, [switch]$Isolated) {
    $cfg = Load-FeishuConfig
    if ($cfg.configCorrupt) { return @{ ok = $false; error = $cfg.configError } }

    $dryRun = ($null -ne $Payload.PSObject.Properties["dryRun"] -and [bool]$Payload.dryRun)
    $syncToTable = if ($Isolated) { $false } else { ($null -ne $Payload.PSObject.Properties["syncToTable"] -and [bool]$Payload.syncToTable) }
    $channel = if ($null -ne $Payload.PSObject.Properties["channel"] -and [string]$Payload.channel -in @("webhook", "lark_im")) {
        [string]$Payload.channel
    } elseif ($Isolated) {
        return @{ ok = $false; error = "请明确选择发送渠道（webhook 或 lark_im）" }
    } elseif ($cfg.team -and $cfg.team.pushChannel -in @("webhook", "lark_im")) {
        [string]$cfg.team.pushChannel
    } else { "webhook" }

    # Strict allowlist: ONLY 6 public teammate fields are accepted; mistakes/fuse/localPath are never forwarded
    $rawMember = if ($null -ne $Payload.PSObject.Properties["memberName"] -and $Payload.memberName) {
        [string]$Payload.memberName
    } elseif ($Isolated) {
        ""
    } else {
        [string]$cfg.team.memberName
    }
    $memberName = Limit-CleanText -Val $rawMember -MaxLen 32 -Fallback ""
    if ([string]::IsNullOrWhiteSpace($memberName)) {
        return @{ ok = $false; error = "请先填写成员昵称（用于在队友群中标识你的进度卡片）" }
    }

    $dateStr = if ($Payload.date) { ([string]$Payload.date).Trim() } else { (Get-Date).ToString("yyyy-MM-dd") }
    if ($dateStr -notmatch '^\d{4}-\d{2}-\d{2}$') {
        return @{ ok = $false; error = "日期格式无效（应为 YYYY-MM-DD）" }
    }

    $hrs = Parse-SafeDouble $Payload.effectiveHours
    if ($null -eq $hrs -or $hrs -lt 0 -or $hrs -gt 24) {
        return @{ ok = $false; error = "今日有效学时数值无效（须在 0–24 之间）" }
    }
    $hrs = [Math]::Round($hrs, 2)

    $mainTrack = Limit-CleanText -Val $Payload.mainTrack -MaxLen 48 -Fallback "综合推进"
    $summary = Limit-CleanText -Val $Payload.completedSummary -MaxLen 360 -Fallback "今日按计划推进中"
    $blocker = Limit-CleanText -Val $Payload.blocker -MaxLen 240 -Fallback "暂无阻塞"

    # Trust-boundary privacy guard against accidental leaks in user-entered summary/blocker
    foreach ($pair in @(
        @{ label = "成员昵称"; val = $memberName },
        @{ label = "主线方向"; val = $mainTrack },
        @{ label = "今日完成摘要"; val = $summary },
        @{ label = "当前卡点"; val = $blocker }
    )) {
        $hit = Test-ContainsSensitiveText $pair.val
        if ($hit) {
            return @{ ok = $false; error = ("脱敏校验拦截：「{0}」包含疑似{1}，已中止发送以保护隐私。" -f $pair.label, $hit) }
        }
    }

    $cardTitle = "📌 队友学习进度同步 · $memberName（$dateStr）"
    $mdLines = @(
        "**成员**：$memberName　｜　**日期**：``$dateStr``",
        "**主线方向**：$mainTrack　｜　**今日有效学时**：``$hrs h``",
        "**今日完成摘要**：$summary",
        "**当前卡点**：$blocker"
    )
    $cardMd = ($mdLines -join "`n")

    $cardBody = [ordered]@{
        msg_type = "interactive"
        card     = [ordered]@{
            config   = @{ wide_screen_mode = $true }
            header   = @{
                template = "turquoise"
                title    = @{ tag = "plain_text"; content = $cardTitle }
            }
            elements = @(
                @{ tag = "div"; text = @{ tag = "lark_md"; content = $cardMd } },
                @{ tag = "hr" },
                @{ tag = "note"; elements = @(@{ tag = "plain_text"; content = "单向脱敏同步 · 仅共享成员/日期/主线/有效学时/摘要/卡点（不含个人错题本、熔断细节与本地路径）" }) }
            )
        }
    }

    $teamWebhookUrl = Get-EnvSecret "FEISHU_TEAM_WEBHOOK_URL"
    $teamWebhookSecret = Get-EnvSecret "FEISHU_TEAM_WEBHOOK_SECRET"
    $webhookReady = (Test-StrictFeishuWebhookUri $teamWebhookUrl)
    $webhookSigned = (-not [string]::IsNullOrWhiteSpace($teamWebhookSecret))
    $teamChatId = if ($cfg.team) { [string]$cfg.team.chatId } else { "" }
    $chatBound = (-not [string]::IsNullOrWhiteSpace($teamChatId))
    $tableBound = (-not [string]::IsNullOrWhiteSpace([string]$cfg.team.baseToken) -and -not [string]::IsNullOrWhiteSpace([string]$cfg.team.tableId))
    $imFullMd = "**$cardTitle**`n`n$cardMd`n`n> 单向脱敏同步 · 仅共享进度摘要（不含个人错题本、熔断细节与本地路径）"

    $sanitized = [ordered]@{
        memberName       = $memberName
        date             = $dateStr
        mainTrack        = $mainTrack
        effectiveHours   = $hrs
        completedSummary = $summary
        blocker          = $blocker
    }

    # Optional isolated team table row fields
    $teamRowFields = [ordered]@{
        "成员"       = $memberName
        "日期"       = $dateStr
        "主线方向"   = $mainTrack
        "有效学时"   = $hrs
        "今日完成摘要" = $summary
        "当前卡点"   = $blocker
    }

    if ($dryRun) {
        $imCheck = @{ enabled = ($channel -eq "lark_im"); bound = $chatBound; ok = $true; detail = "当前通道为群机器人 Webhook" }
        if ($channel -eq "lark_im") {
            if (-not $chatBound) {
                $imCheck.ok = $false
                $imCheck.detail = "尚未绑定队友群聊（请在页面选择目标群或运行配置向导）"
            } else {
                $imDry = Invoke-LarkCli -ArgList @("im", "+messages-send", "--chat-id", $teamChatId, "--markdown", "-", "--as", "user", "--dry-run") -StdinText $imFullMd -TimeoutMs 15000
                $imCheck.ok = [bool]$imDry.ok
                $imCheck.detail = if ($imDry.ok) { "已绑定队友群（$($cfg.team.groupName)）IM --dry-run 预检通过（未发送真实消息）" } else { "IM 预检失败：" + $imDry.error }
            }
        }

        $tableCheck = @{ enabled = $syncToTable; bound = $tableBound; ok = $true; detail = "未勾选写入独立团队表" }
        if ($syncToTable) {
            if (-not $tableBound) {
                $tableCheck.ok = $false
                $tableCheck.detail = "尚未配置独立团队多维表格（可选，可通过 配置飞书连接.bat 绑定）"
            } else {
                $iso = Test-TeamTableIsolated -Cfg $cfg -TeamBaseToken $cfg.team.baseToken -TeamTableId $cfg.team.tableId
                if (-not $iso.ok) {
                    $tableCheck.ok = $false
                    $tableCheck.detail = $iso.error
                } else {
                    $relJson = "data/.tmp_team_dry_" + [Guid]::NewGuid().ToString("N").Substring(0, 8) + ".json"
                    $absJson = Join-Path $RootDir $relJson
                    $bodyJson = (@{ create_records = @($teamRowFields) } | ConvertTo-Json -Depth 8 -Compress)
                    [System.IO.File]::WriteAllText($absJson, $bodyJson, $Utf8NoBom)
                    try {
                        $dryRes = Invoke-LarkCli -ArgList @("base", "+record-batch-create", "--base-token", $cfg.team.baseToken, "--table-id", $cfg.team.tableId, "--json", "@$relJson", "--as", "user", "--dry-run") -TimeoutMs 20000
                        $tableCheck.ok = [bool]$dryRes.ok
                        $tableCheck.detail = if ($dryRes.ok) { "独立团队表 --dry-run 预检通过（未发生远端写入）" } else { "独立团队表预检失败：" + $dryRes.error }
                    } finally {
                        Remove-Item $absJson -Force -ErrorAction SilentlyContinue
                    }
                }
            }
        }

        return @{
            ok            = $true
            dryRun        = $true
            channel       = $channel
            privacyPassed = $true
            webhookReady  = $webhookReady
            webhookSigned = $webhookSigned
            chatBound     = $chatBound
            imCheck       = $imCheck
            tableCheck    = $tableCheck
            cardTitle     = $cardTitle
            cardMarkdown  = $cardMd
            sanitized     = $sanitized
        }
    }

    if ($channel -eq "webhook") {
        if (-not $webhookReady) {
            return @{ ok = $false; error = "未检测到队友群环境变量 FEISHU_TEAM_WEBHOOK_URL，请先运行「配置飞书连接.bat」选 [1] 配置队友群机器人，或改用「本机 lark-cli 直推群聊」。" }
        }

        if ($webhookSigned) {
            $ts = [string]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
            $cardBody["timestamp"] = $ts
            $cardBody["sign"] = Compute-FeishuWebhookSign -Timestamp $ts -Secret $teamWebhookSecret
        }

        $jsonBody = $cardBody | ConvertTo-Json -Depth 10
        $bodyBytes = $Utf8NoBom.GetBytes($jsonBody)
        $sendRes = Invoke-FeishuWebhookPostNoRedirect -Url $teamWebhookUrl -BodyBytes $bodyBytes -TimeoutMs 15000
        if (-not $sendRes.ok) {
            return @{ ok = $false; error = $sendRes.error }
        }
    } elseif ($channel -eq "lark_im") {
        if (-not $chatBound) {
            return @{ ok = $false; error = "尚未绑定队友目标群聊，请先在页面选定队友群。" }
        }
        $dryIm = Invoke-LarkCli -ArgList @("im", "+messages-send", "--chat-id", $teamChatId, "--markdown", "-", "--as", "user", "--dry-run") -StdinText $imFullMd -TimeoutMs 15000
        if (-not $dryIm.ok) { return @{ ok = $false; error = "队友群 IM 预检失败：" + $dryIm.error } }
        $sendIm = Invoke-LarkCli -ArgList @("im", "+messages-send", "--chat-id", $teamChatId, "--markdown", "-", "--as", "user") -StdinText $imFullMd -TimeoutMs 20000
        if (-not $sendIm.ok) { return @{ ok = $false; error = "队友群 IM 发送失败：" + $sendIm.error } }
    } else {
        return @{ ok = $false; error = "不支持的队友群推送通道：$channel" }
    }

    $nowIso = (Get-Date).ToString("o")
    if ($Isolated) {
        return @{
            ok           = $true
            channel      = $channel
            sent         = $true
            webhookSent  = ($channel -eq "webhook")
            signed       = ($channel -eq "webhook" -and $webhookSigned)
            tableSynced  = $false
            tableMessage = ""
            lastPushAt   = $nowIso
        }
    }

    $cfg.team.memberName = $memberName
    $cfg.team.pushChannel = $channel
    $cfg.team.lastPushAt = $nowIso

    $tableResult = @{ synced = $false; message = "" }
    if ($syncToTable -and $tableBound) {
        $iso = Test-TeamTableIsolated -Cfg $cfg -TeamBaseToken $cfg.team.baseToken -TeamTableId $cfg.team.tableId
        if (-not $iso.ok) {
            Save-FeishuConfig $cfg
            return @{ ok = $true; channel = $channel; sent = $true; tableSynced = $false; tableError = $iso.error; lastPushAt = $nowIso; config = (Get-SanitizedConfigView $cfg) }
        }
        $wr = Invoke-SafeBatchWrite -BaseToken $cfg.team.baseToken -TableId $cfg.team.tableId -Action "+record-batch-create" -BodyObj @{ create_records = @($teamRowFields) }
        if ($wr.ok) {
            $cfg.team.lastTablePushAt = $nowIso
            $tableResult.synced = $true
            $tableResult.message = "已同步写入独立团队进度表"
        } else {
            $tableResult.message = "群消息已发送，但独立团队表写入失败：" + $wr.error
        }
    }

    Save-FeishuConfig $cfg
    return @{
        ok           = $true
        channel      = $channel
        sent         = $true
        webhookSent  = ($channel -eq "webhook")
        signed       = ($channel -eq "webhook" -and $webhookSigned)
        tableSynced  = $tableResult.synced
        tableMessage = $tableResult.message
        lastPushAt   = $nowIso
        config       = (Get-SanitizedConfigView $cfg)
    }
}

function Invoke-FeishuPush($Payload) {
    $cfg = Load-FeishuConfig
    if ($cfg.configCorrupt) { return @{ ok = $false; error = $cfg.configError } }
    $channel = if ($Payload.channel) { [string]$Payload.channel } else { $cfg.defaultPushChannel }
    $title = if ($Payload.title) { [string]$Payload.title } else { "2027 寒假执行台战报" }
    $markdown = if ($Payload.markdown) { [string]$Payload.markdown } else { "" }
    $template = if ($Payload.templateColor) { [string]$Payload.templateColor } else { "indigo" }

    if ([string]::IsNullOrWhiteSpace($markdown)) {
        return @{ ok = $false; error = "推送内容不能为空" }
    }

    if ($channel -eq "webhook") {
        $webhookUrl = Get-EnvSecret "FEISHU_WEBHOOK_URL"
        if (-not (Test-StrictFeishuWebhookUri $webhookUrl)) {
            return @{ ok = $false; error = "未检测到合法的个人飞书 Webhook 环境变量 FEISHU_WEBHOOK_URL，请先配置官方群机器人地址或改用复制战报。" }
        }
        $secret = Get-EnvSecret "FEISHU_WEBHOOK_SECRET"

        $cardBody = [ordered]@{
            msg_type = "interactive"
            card     = [ordered]@{
                config   = @{ wide_screen_mode = $true }
                header   = @{
                    template = $template
                    title    = @{ tag = "plain_text"; content = $title }
                }
                elements = @(
                    @{ tag = "div"; text = @{ tag = "lark_md"; content = $markdown } },
                    @{ tag = "hr" },
                    @{ tag = "note"; elements = @(@{ tag = "plain_text"; content = "来源：2027 寒假 50 天执行工作台（路线 B 修订版 · 140h）" }) }
                )
            }
        }

        if (-not [string]::IsNullOrWhiteSpace($secret)) {
            $ts = [string]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
            $cardBody["timestamp"] = $ts
            $cardBody["sign"] = Compute-FeishuWebhookSign -Timestamp $ts -Secret $secret
        }

        $jsonBody = $cardBody | ConvertTo-Json -Depth 10
        $bodyBytes = $Utf8NoBom.GetBytes($jsonBody)
        $sendRes = Invoke-FeishuWebhookPostNoRedirect -Url $webhookUrl -BodyBytes $bodyBytes -TimeoutMs 15000
        if (-not $sendRes.ok) {
            return @{ ok = $false; error = $sendRes.error }
        }
        $cfg.lastPushAt = (Get-Date).ToString("o")
        Save-FeishuConfig $cfg
        return @{ ok = $true; channel = "webhook"; lastPushAt = $cfg.lastPushAt; signed = (-not [string]::IsNullOrWhiteSpace($secret)) }
    }

    if ($channel -eq "lark_im") {
        $chatId = if ($Payload.chatId) { [string]$Payload.chatId } else { $cfg.chatId }
        if ([string]::IsNullOrWhiteSpace($chatId)) {
            return @{ ok = $false; error = "请先选定或填写目标飞书群聊。" }
        }
        $fullMd = "**$title**`n`n$markdown"
        # Preflight dry-run first
        $dry = Invoke-LarkCli -ArgList @("im", "+messages-send", "--chat-id", $chatId, "--markdown", "-", "--as", "user", "--dry-run") -StdinText $fullMd -TimeoutMs 15000
        if (-not $dry.ok) { return @{ ok = $false; error = "IM 消息预检失败：" + $dry.error } }
        $res = Invoke-LarkCli -ArgList @("im", "+messages-send", "--chat-id", $chatId, "--markdown", "-", "--as", "user") -StdinText $fullMd -TimeoutMs 20000
        if (-not $res.ok) { return @{ ok = $false; error = "飞书 IM 发送失败：" + $res.error } }
        $cfg.lastPushAt = (Get-Date).ToString("o")
        Save-FeishuConfig $cfg
        return @{ ok = $true; channel = "lark_im"; lastPushAt = $cfg.lastPushAt }
    }

    return @{ ok = $false; error = "未知推送渠道：$channel" }
}

function Invoke-FeishuListChats {
    $res = Invoke-LarkCli -ArgList @("im", "+chat-list", "--as", "user") -TimeoutMs 15000
    if (-not $res.ok) { return @{ ok = $false; error = $res.error; chats = @() } }
    $items = @()
    $rawList = $null
    if ($res.json -and $res.json.data -and $res.json.data.items) { $rawList = $res.json.data.items }
    elseif ($res.json -and $res.json.data -and $res.json.data.chats) { $rawList = $res.json.data.chats }
    elseif ($res.json -and $res.json.items) { $rawList = $res.json.items }
    if ($rawList) {
        foreach ($c in $rawList) {
            $cid = if ($c.chat_id) { [string]$c.chat_id } elseif ($c.id) { [string]$c.id } else { "" }
            $cname = if ($c.name) { [string]$c.name } else { "未命名群聊" }
            if ($cid) { $items += @{ chatId = $cid; name = $cname } }
        }
    }
    return @{ ok = $true; chats = $items }
}

# Verify bound Base & all 6 expected tables (strict, never auto-creates duplicates!)
function Invoke-FeishuVerifySixTables($Cfg, [int64]$DeadlineMs = 0) {
    if (-not $Cfg) { $Cfg = Load-FeishuConfig }
    if ($Cfg.configCorrupt) { return @{ ok = $false; error = $Cfg.configError } }
    if ([string]::IsNullOrWhiteSpace($Cfg.baseToken)) {
        return @{ ok = $false; error = "尚未绑定飞书多维表格，请检查 data/feishu-config.json。" }
    }

    $bVer = Get-RemainingBudgetMs -DeadlineMs $DeadlineMs -StepCapMs 20000
    if ($bVer -le 0) {
        return @{ ok = $false; error = "批操作总时长已达 90 秒预算上限，已停止校验（不会自动重试）" }
    }
    $tl = Invoke-LarkCli -ArgList @("base", "+table-list", "--base-token", $Cfg.baseToken, "--as", "user") -TimeoutMs $bVer
    if (-not $tl.ok) {
        return @{ ok = $false; error = "无法访问已绑定的飞书多维表格：" + $tl.error }
    }

    $list = @()
    if ($tl.json -and $tl.json.data -and $tl.json.data.tables) { $list = @($tl.json.data.tables) }
    elseif ($tl.json -and $tl.json.data -and $tl.json.data.items) { $list = @($tl.json.data.items) }

    $byName = @{}
    foreach ($t in $list) {
        $tid = if ($t.id) { [string]$t.id } elseif ($t.table_id) { [string]$t.table_id } else { "" }
        $tname = [string]$t.name
        if ($tid -and $tname) { $byName[$tname] = @{ id = $tid; count = $t.records_count } }
    }

    $missing = @()
    $details = @()
    foreach ($k in $script:ExpectedTables.Keys) {
        $tname = $script:ExpectedTables[$k]
        if ($byName.ContainsKey($tname)) {
            $Cfg.tables[$k] = $byName[$tname].id
            $details += @{ key = $k; name = $tname; ok = $true; recordsCount = $byName[$tname].count }
        } else {
            $missing += $tname
            $details += @{ key = $k; name = $tname; ok = $false; recordsCount = 0 }
        }
    }

    if ($missing.Count -gt 0) {
        return @{ ok = $false; error = "已绑定 Base 缺少预期数据表：" + ($missing -join "、"); tables = $details; config = (Get-SanitizedConfigView $Cfg) }
    }

    Save-FeishuConfig $Cfg
    return @{ ok = $true; tables = $details; rawConfig = $Cfg; config = (Get-SanitizedConfigView $Cfg) }
}

# In-memory JSON paginated reader (ZERO stray .ndjson / .manifest.json files; strict validation!)
function Read-BaseRecordsAsList([string]$BaseToken, [string]$TableId, [int64]$DeadlineMs = 0) {
    $allRows = @()
    $offset = 0
    $pageSize = 200
    $seenOffsets = @{}

    while ($true) {
        if ($seenOffsets.ContainsKey($offset)) {
            return @{ ok = $false; error = "分页偏移量重复（offset=$offset），已中止读取防丢行"; records = @() }
        }
        $seenOffsets[$offset] = $true

        $bRead = Get-RemainingBudgetMs -DeadlineMs $DeadlineMs -StepCapMs 25000
        if ($bRead -le 0) {
            return @{ ok = $false; error = "批操作总时长已达 90 秒预算上限，已停止后续分页读取（不会自动重试）"; records = @() }
        }

        $argsList = @(
            "base", "+record-list",
            "--base-token", $BaseToken,
            "--table-id", $TableId,
            "--limit", [string]$pageSize,
            "--offset", [string]$offset,
            "--format", "json",
            "--as", "user"
        )
        $res = Invoke-LarkCli -ArgList $argsList -TimeoutMs $bRead
        if (-not $res.ok -or -not $res.json -or -not $res.json.data) {
            return @{ ok = $false; error = "读取表记录失败：" + $res.error; records = @() }
        }

        $d = $res.json.data
        $fields = @($d.fields)
        $ids = @($d.record_id_list)
        $matrix = @($d.data)

        if ($ids.Count -ne $matrix.Count) {
            return @{ ok = $false; error = "远端记录 ID 数（$($ids.Count)）与行数据数（$($matrix.Count)）不一致，已中止防覆盖"; records = @() }
        }

        for ($r = 0; $r -lt $ids.Count; $r++) {
            $rowVals = @($matrix[$r])
            if ($rowVals.Count -ne $fields.Count) {
                return @{ ok = $false; error = "第 $r 行列数（$($rowVals.Count)）与字段数（$($fields.Count)）不匹配"; records = @() }
            }
            $map = [ordered]@{ record_id = [string]$ids[$r] }
            for ($c = 0; $c -lt $fields.Count; $c++) {
                $map[[string]$fields[$c]] = $rowVals[$c]
            }
            $allRows += $map
        }

        $hasMore = ($d.has_more -eq $true)
        if (-not $hasMore) { break }
        if ($ids.Count -eq 0) {
            return @{ ok = $false; error = "服务端返回 has_more=true 但当前页为空，已中止防死循环"; records = @() }
        }
        $offset += $ids.Count
    }

    return @{ ok = $true; records = $allRows }
}

# Helper: batch create/update with mandatory --dry-run preflight & S05 remaining budget guard
function Invoke-SafeBatchWrite([string]$BaseToken, [string]$TableId, [string]$Action, $BodyObj, [int64]$DeadlineMs = 0) {
    $bDry = Get-RemainingBudgetMs -DeadlineMs $DeadlineMs -StepCapMs 20000
    if ($bDry -le 0) {
        return @{ ok = $false; error = "批操作总时长已达 90 秒预算上限，已停止下发新批次（不会自动重试，请先拉取核对）"; data = $null }
    }
    $relJson = "data/.tmp_sync_" + [Guid]::NewGuid().ToString("N").Substring(0, 8) + ".json"
    $absJson = Join-Path $RootDir $relJson
    $payload = ($BodyObj | ConvertTo-Json -Depth 10 -Compress)
    [System.IO.File]::WriteAllText($absJson, $payload, $Utf8NoBom)
    try {
        # Step 1: Mandatory --dry-run preflight
        $dry = Invoke-LarkCli -ArgList @("base", $Action, "--base-token", $BaseToken, "--table-id", $TableId, "--json", "@$relJson", "--as", "user", "--dry-run") -TimeoutMs $bDry
        if (-not $dry.ok) {
            return @{ ok = $false; error = "写入预检失败（未发生远端变更）：" + $dry.error; data = $null }
        }
        $bWrite = Get-RemainingBudgetMs -DeadlineMs $DeadlineMs -StepCapMs 30000
        if ($bWrite -le 0) {
            return @{ ok = $false; error = "批操作总时长已达 90 秒预算上限，预检后已停止写入（不会自动重试）"; data = $null }
        }
        # Step 2: Real write with identical parameters
        $res = Invoke-LarkCli -ArgList @("base", $Action, "--base-token", $BaseToken, "--table-id", $TableId, "--json", "@$relJson", "--as", "user") -TimeoutMs $bWrite
        if (-not $res.ok) {
            return @{ ok = $false; error = "批量写入失败（请先重新拉取核对远端现状）：" + $res.error; data = $null }
        }
        return @{ ok = $true; data = $res.json.data }
    } finally {
        Remove-Item $absJson -Force -ErrorAction SilentlyContinue
    }
}

function Test-RowChanged($ExistingMap, $TargetFields) {
    foreach ($k in $TargetFields.Keys) {
        $newVal = $TargetFields[$k]
        $oldVal = if ($ExistingMap.Contains($k)) { $ExistingMap[$k] } else { $null }

        if ($newVal -is [bool]) {
            if ((Parse-SafeBool $oldVal) -ne $newVal) { return $true }
        } elseif ($newVal -is [double] -or $newVal -is [int]) {
            $oldNum = Parse-SafeDouble $oldVal
            if ($null -eq $oldNum -or [Math]::Abs($oldNum - [double]$newVal) -gt 0.0001) { return $true }
        } elseif ($newVal -is [System.Array]) {
            $newSel = if ($newVal.Count -gt 0) { [string]$newVal[0] } else { "" }
            $oldSel = Parse-SingleSelect $oldVal
            if ($newSel -ne $oldSel) { return $true }
        } elseif ($null -eq $newVal) {
            if ($null -ne $oldVal -and ([string]$oldVal).Trim() -ne "") { return $true }
        } else {
            $oldStr = if ($null -eq $oldVal) { "" } else { [string]$oldVal }
            if ([string]$newVal -ne $oldStr) { return $true }
        }
    }
    return $false
}

# Diff-only, record_id-first upsert with name fallback (prevents mobile empty-ID duplicates and supports zero-hardcoded-ID open-source users!)
function Upsert-ExecutionRows([string]$BaseToken, [string]$TableId, [string]$KeyField, $Items, [switch]$UpdateOnlyExisting, [int64]$DeadlineMs = 0) {
    if (-not $Items -or $Items.Count -eq 0) {
        return @{ ok = $true; created = 0; updated = 0; skipped = 0; idMap = @{} }
    }

    $existing = Read-BaseRecordsAsList -BaseToken $BaseToken -TableId $TableId -DeadlineMs $DeadlineMs
    if (-not $existing.ok) { return $existing }

    $byRecId = @{}
    $byBizKey = @{}
    $dupKeys = @{}
    foreach ($rec in $existing.records) {
        $rid = [string]$rec["record_id"]
        $byRecId[$rid] = $rec
        if ($KeyField -and $rec.Contains($KeyField)) {
            $kv = ([string]$rec[$KeyField]).Trim()
            if ($kv) {
                if ($byBizKey.ContainsKey($kv)) { $dupKeys[$kv] = $true }
                else { $byBizKey[$kv] = $rid }
            }
        }
    }

    if (-not $UpdateOnlyExisting -and $dupKeys.Count -gt 0) {
        $firstDup = @($dupKeys.Keys)[0]
        return @{ ok = $false; error = "远端表存在重复业务键（$firstDup），已中止写入防误覆盖" }
    }

    $toCreate = @()
    $createLocalIds = @()
    $toUpdate = [ordered]@{}
    $skipped = 0
    $idMap = @{}

    foreach ($item in $Items) {
        $localId = [string]$item.localId
        $boundRid = if ($item.feishuRecordId) { [string]$item.feishuRecordId } else { "" }
        $matchName = if ($item.matchName) { ([string]$item.matchName).Trim() } else { "" }
        $fields = $item.fields

        # Resolve target record_id: 1) bound feishuRecordId, 2) legacy feishu_log_/feishu_mk_ prefix, 3) unique biz key / matchName
        $targetRid = ""
        if ($boundRid -and $byRecId.ContainsKey($boundRid)) {
            $targetRid = $boundRid
        } elseif ($localId -match "^feishu_(?:log|mk)_(rec[A-Za-z0-9]+)$" -and $byRecId.ContainsKey($Matches[1])) {
            $targetRid = $Matches[1]
        } elseif ($KeyField -and $fields.Contains($KeyField)) {
            $kv = ([string]$fields[$KeyField]).Trim()
            if ($kv -and $byBizKey.ContainsKey($kv) -and -not $dupKeys.ContainsKey($kv)) { $targetRid = $byBizKey[$kv] }
        } elseif ($KeyField -and $matchName) {
            if ($dupKeys.ContainsKey($matchName)) {
                return @{ ok = $false; error = "远端表存在重复名称（$matchName），请先在本地 config 绑定 recordIds 后再推送" }
            }
            if ($byBizKey.ContainsKey($matchName)) { $targetRid = $byBizKey[$matchName] }
        }

        if ($targetRid) {
            $idMap[$localId] = $targetRid
            $existingRow = $byRecId[$targetRid]
            # Do NOT force-stamp 记录编号 onto a mobile row that originally left it blank unless changed
            $patchFields = [ordered]@{}
            foreach ($fk in $fields.Keys) {
                if ($fk -eq $KeyField -and [string]::IsNullOrWhiteSpace([string]$existingRow[$KeyField]) -and ($localId -match "^feishu_(?:log|mk)_")) {
                    continue
                }
                $patchFields[$fk] = $fields[$fk]
            }
            if (Test-RowChanged -ExistingMap $existingRow -TargetFields $patchFields) {
                $toUpdate[$targetRid] = $patchFields
            } else {
                $skipped++
            }
        } else {
            if ($UpdateOnlyExisting) {
                return @{ ok = $false; error = "未在远端找到预期原行（localId=$localId），已拒绝新建重复行" }
            }
            $toCreate += $fields
            $createLocalIds += $localId
        }
    }

    $createdCount = 0
    $updatedCount = 0

    if ($toCreate.Count -gt 0) {
        for ($i = 0; $i -lt $toCreate.Count; $i += 100) {
            $end = [Math]::Min($i + 99, $toCreate.Count - 1)
            $batch = @($toCreate[$i..$end])
            $localChunk = @($createLocalIds[$i..$end])
            $r = Invoke-SafeBatchWrite -BaseToken $BaseToken -TableId $TableId -Action "+record-batch-create" -BodyObj @{ create_records = $batch } -DeadlineMs $DeadlineMs
            if (-not $r.ok) { return $r }
            $newIds = @()
            if ($r.data -and $r.data.record_id_list) { $newIds = @($r.data.record_id_list) }
            if ($newIds.Count -ne $batch.Count) {
                return @{ ok = $false; error = "新增返回记录数与提交数不符，请先重新拉取核对" }
            }
            for ($j = 0; $j -lt $newIds.Count; $j++) {
                $idMap[$localChunk[$j]] = [string]$newIds[$j]
            }
            $createdCount += $batch.Count
        }
    }

    if ($toUpdate.Count -gt 0) {
        $keys = @($toUpdate.Keys)
        for ($i = 0; $i -lt $keys.Count; $i += 100) {
            $end = [Math]::Min($i + 99, $keys.Count - 1)
            $chunk = [ordered]@{}
            foreach ($rk in $keys[$i..$end]) { $chunk[$rk] = $toUpdate[$rk] }
            $r = Invoke-SafeBatchWrite -BaseToken $BaseToken -TableId $TableId -Action "+record-batch-update" -BodyObj @{ update_records = $chunk } -DeadlineMs $DeadlineMs
            if (-not $r.ok) { return $r }
            $updatedCount += $chunk.Count
        }
    }

    return @{ ok = $true; created = $createdCount; updated = $updatedCount; skipped = $skipped; idMap = $idMap }
}

# Pull all 6 tables cleanly (4 writable execution tables + live formula week reconciliation + annual count)
function Invoke-FeishuBasePull {
    $batchDeadlineMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 90000
    $ver = Invoke-FeishuVerifySixTables -DeadlineMs $batchDeadlineMs
    if (-not $ver.ok) { return $ver }
    $cfg = $ver.rawConfig
    $bt = $cfg.baseToken

    # 1. 学时流水
    $rLogs = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.logs -DeadlineMs $batchDeadlineMs
    if (-not $rLogs.ok) { return $rLogs }
    $pulledLogs = @()
    foreach ($rec in $rLogs.records) {
        $rid = [string]$rec["record_id"]
        $bizId = ([string]$rec["记录编号"]).Trim()
        $id = if ($bizId) { $bizId } else { "feishu_log_$rid" }
        $rawDate = ([string]$rec["日期"]).Trim()
        $calcDate = ([string]$rec["核算日期"]).Trim()
        $effDate = if ($calcDate) { $calcDate } else { $rawDate }
        $hrs = Parse-SafeDouble $rec["学时"]
        $pulledLogs += @{
            id             = $id
            feishuRecordId = $rid
            rawDate        = $rawDate
            date           = $effDate
            autoWeek       = ([string]$rec["自动周次"]).Trim()
            trackName      = Parse-SingleSelect $rec["主线"]
            hours          = if ($null -ne $hrs) { $hrs } else { 0 }
            note           = [string]$rec["备注"]
            hint           = ([string]$rec["记账提示"]).Trim()
        }
    }

    # 2. 蓝桥错题本
    $rMk = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.mistakes -DeadlineMs $batchDeadlineMs
    if (-not $rMk.ok) { return $rMk }
    $pulledMistakes = @()
    foreach ($rec in $rMk.records) {
        $rid = [string]$rec["record_id"]
        $title = ([string]$rec["错题考点"]).Trim()
        if (-not $title) { continue }
        $bizId = ([string]$rec["记录编号"]).Trim()
        $id = if ($bizId) { $bizId } else { "feishu_mk_$rid" }
        $rawDate = ([string]$rec["记录日期"]).Trim()
        $archDate = ([string]$rec["归档日期"]).Trim()
        $pulledMistakes += @{
            id             = $id
            feishuRecordId = $rid
            topicLabel     = Parse-SingleSelect $rec["考点分类"]
            title          = $title
            reason         = [string]$rec["防错结论"]
            mastered       = Parse-SafeBool $rec["已掌握"]
            date           = if ($archDate) { $archDate } else { $rawDate }
            rawDate        = $rawDate
        }
    }

    # 3. 50天周进度 (read-only formula reconciliation!)
    $rWeeks = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.weeks -DeadlineMs $batchDeadlineMs
    if (-not $rWeeks.ok) { return $rWeeks }
    $pulledWeeks = @()
    foreach ($rec in $rWeeks.records) {
        $pulledWeeks += @{
            weekId       = ([string]$rec["周次ID"]).Trim()
            stage        = ([string]$rec["阶段"]).Trim()
            plannedHours = Parse-SafeDouble $rec["计划学时"]
            liveHours    = Parse-SafeDouble $rec["实时已记h"]
            remainHours  = Parse-SafeDouble $rec["剩余学时h"]
            pctLabel     = ([string]$rec["完成率"]).Trim()
            liveDone     = Parse-SafeDouble $rec["实时独立数"]
            validTotal   = Parse-SafeDouble $rec["有效任务数"]
            bufferHours  = Parse-SafeDouble $rec["本周机动h"]
            mock1Status  = ([string]$rec["首考状态"]).Trim()
            v2TotalHours = Parse-SafeDouble $rec["V2累计h"]
            v2Hint       = ([string]$rec["V2提示"]).Trim()
            remindSwitch = ([string]$rec["提醒开关"]).Trim()
        }
    }

    # 4. 核心任务与能力台账 (resolve localId from local config recordIds; zero hardcoded IDs in frontend!)
    $revTaskIds = @{}
    if ($cfg.recordIds -and $cfg.recordIds.tasks) {
        foreach ($lk in $cfg.recordIds.tasks.Keys) {
            $rv = [string]$cfg.recordIds.tasks[$lk]
            if ($rv) { $revTaskIds[$rv] = [string]$lk }
        }
    }
    $rTasks = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.tasks -DeadlineMs $batchDeadlineMs
    if (-not $rTasks.ok) { return $rTasks }
    $pulledTasks = @()
    foreach ($rec in $rTasks.records) {
        $rid = [string]$rec["record_id"]
        $pulledTasks += @{
            localId     = if ($revTaskIds.ContainsKey($rid)) { $revTaskIds[$rid] } else { "" }
            name        = ([string]$rec["任务名称"]).Trim()
            stage       = Parse-SingleSelect $rec["所属阶段"]
            statusLabel = Parse-SingleSelect $rec["验收等级"]
            execHint    = ([string]$rec["执行提示"]).Trim()
            note        = [string]$rec["验收标准与备注"]
        }
    }

    # 5. 真题模考与熔断判定 (resolve localId from local config recordIds)
    $revExamIds = @{}
    if ($cfg.recordIds -and $cfg.recordIds.exams) {
        foreach ($lk in $cfg.recordIds.exams.Keys) {
            $rv = [string]$cfg.recordIds.exams[$lk]
            if ($rv) { $revExamIds[$rv] = [string]$lk }
        }
    }
    $rExams = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.exams -DeadlineMs $batchDeadlineMs
    if (-not $rExams.ok) { return $rExams }
    $pulledExams = @()
    foreach ($rec in $rExams.records) {
        $rid = [string]$rec["record_id"]
        $pulledExams += @{
            localId        = if ($revExamIds.ContainsKey($rid)) { $revExamIds[$rid] } else { "" }
            name           = ([string]$rec["考次名称"]).Trim()
            targetDate     = ([string]$rec["目标日期"]).Trim()
            bodyMinutes    = Parse-SafeDouble $rec["实测主体耗时(分钟)"]
            checkMinutes   = Parse-SafeDouble $rec["核查耗时(分钟)"]
            objectiveScore = Parse-SafeDouble $rec["客观题得分(满分15)"]
            bodyUnder270   = Parse-SafeBool $rec["270min前完主设计"]
            noHardError    = Parse-SafeBool $rec["无封装规则DRC硬伤"]
            reopenOk       = Parse-SafeBool $rec["交付副本重打开通过"]
            nextDayFixed   = Parse-SafeBool $rec["次日独立修完失分项"]
            statusLabel    = Parse-SingleSelect $rec["完成状态"]
            mock1Verdict   = ([string]$rec["首考判定"]).Trim()
            notes          = [string]$rec["熔断与复盘记录"]
        }
    }

    # 6. 2027全年节奏与红线 (read-only count check)
    $rAnnual = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.annual -DeadlineMs $batchDeadlineMs
    if (-not $rAnnual.ok) { return $rAnnual }

    $nowIso = (Get-Date).ToString("o")
    $cfg.lastPullAt = $nowIso
    $cfg.lastSyncAt = $nowIso
    $cfg.lastReconcileAt = $nowIso
    Save-FeishuConfig $cfg

    return @{
        ok            = $true
        logs          = $pulledLogs
        mistakes      = $pulledMistakes
        weeks         = $pulledWeeks
        tasks         = $pulledTasks
        exams         = $pulledExams
        annualCount   = $rAnnual.records.Count
        lastPullAt    = $nowIso
        config        = (Get-SanitizedConfigView $cfg)
    }
}

# Push 4 writable execution tables (diff-only, dry-run gated, never overwrites 50天周进度 formulas!)
function Invoke-FeishuBasePush($SyncPayload) {
    $batchDeadlineMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 90000
    $ver = Invoke-FeishuVerifySixTables -DeadlineMs $batchDeadlineMs
    if (-not $ver.ok) { return $ver }
    $cfg = $ver.rawConfig
    $bt = $cfg.baseToken

    $summary = [ordered]@{
        logs     = @{ created = 0; updated = 0; skipped = 0 }
        mistakes = @{ created = 0; updated = 0; skipped = 0 }
        tasks    = @{ created = 0; updated = 0; skipped = 0 }
        exams    = @{ created = 0; updated = 0; skipped = 0 }
    }
    $idMaps = [ordered]@{ logs = @{}; mistakes = @{} }

    # 1. 学时流水
    if ($SyncPayload.logs) {
        $items = @()
        foreach ($l in $SyncPayload.logs) {
            $hrs = Parse-SafeDouble $l.hours
            if ($null -eq $hrs -or $hrs -le 0 -or $hrs -gt 24) { continue }
            $hasRaw = ($null -ne $l.PSObject.Properties["rawDate"])
            $dateToWrite = if ($hasRaw) { [string]$l.rawDate } else { [string]$l.date }
            $flds = [ordered]@{
                "记录编号" = [string]$l.id
                "日期"     = $dateToWrite
                "主线"     = @([string]$l.trackName)
                "学时"     = $hrs
                "备注"     = [string]$l.note
            }
            $items += @{ localId = [string]$l.id; feishuRecordId = [string]$l.feishuRecordId; fields = $flds }
        }
        $r1 = Upsert-ExecutionRows -BaseToken $bt -TableId $cfg.tables.logs -KeyField "记录编号" -Items $items -DeadlineMs $batchDeadlineMs
        if (-not $r1.ok) { return @{ ok = $false; error = "【学时流水】" + $r1.error; partial = $summary } }
        $summary.logs = @{ created = $r1.created; updated = $r1.updated; skipped = $r1.skipped }
        $idMaps.logs = $r1.idMap
    }

    # 2. 蓝桥错题本
    if ($SyncPayload.mistakes) {
        $items = @()
        foreach ($m in $SyncPayload.mistakes) {
            if ([string]::IsNullOrWhiteSpace([string]$m.title)) { continue }
            $hasRawMk = ($null -ne $m.PSObject.Properties["rawDate"])
            $mkDateToWrite = if ($hasRawMk) { [string]$m.rawDate } else { [string]$m.date }
            $flds = [ordered]@{
                "记录编号" = [string]$m.id
                "考点分类" = @([string]$m.topicLabel)
                "错题考点" = [string]$m.title
                "防错结论" = [string]$m.reason
                "已掌握"   = [bool]$m.mastered
                "记录日期" = $mkDateToWrite
            }
            $items += @{ localId = [string]$m.id; feishuRecordId = [string]$m.feishuRecordId; fields = $flds }
        }
        $r2 = Upsert-ExecutionRows -BaseToken $bt -TableId $cfg.tables.mistakes -KeyField "记录编号" -Items $items -DeadlineMs $batchDeadlineMs
        if (-not $r2.ok) { return @{ ok = $false; error = "【蓝桥错题本】" + $r2.error; partial = $summary } }
        $summary.mistakes = @{ created = $r2.created; updated = $r2.updated; skipped = $r2.skipped }
        $idMaps.mistakes = $r2.idMap
    }

    # 3. 核心任务与能力台账 (resolve record_id from local config first, fall back to 任务名称)
    if ($SyncPayload.tasks) {
        $items = @()
        foreach ($t in $SyncPayload.tasks) {
            $tid = [string]$t.id
            $rid = if ($cfg.recordIds.tasks.Contains($tid)) { [string]$cfg.recordIds.tasks[$tid] } elseif ($t.feishuRecordId) { [string]$t.feishuRecordId } else { "" }
            $tName = if ($t.name) { ([string]$t.name).Trim() } else { "" }
            if ([string]::IsNullOrWhiteSpace($rid) -and [string]::IsNullOrWhiteSpace($tName)) { continue }
            $flds = [ordered]@{
                "验收等级" = @([string]$t.statusLabel)
            }
            $items += @{ localId = $tid; feishuRecordId = $rid; matchName = $tName; fields = $flds }
        }
        $r3 = Upsert-ExecutionRows -BaseToken $bt -TableId $cfg.tables.tasks -KeyField "任务名称" -Items $items -UpdateOnlyExisting -DeadlineMs $batchDeadlineMs
        if (-not $r3.ok) { return @{ ok = $false; error = "【核心任务与能力台账】" + $r3.error; partial = $summary } }
        foreach ($lk in $r3.idMap.Keys) { $cfg.recordIds.tasks[$lk] = [string]$r3.idMap[$lk] }
        $summary.tasks = @{ created = 0; updated = $r3.updated; skipped = $r3.skipped }
    }

    # 4. 真题模考与熔断判定 (resolve record_id from local config first, fall back to 考次名称)
    if ($SyncPayload.exams) {
        $items = @()
        foreach ($e in $SyncPayload.exams) {
            $eid = [string]$e.id
            $rid = if ($cfg.recordIds.exams.Contains($eid)) { [string]$cfg.recordIds.exams[$eid] } elseif ($e.feishuRecordId) { [string]$e.feishuRecordId } else { "" }
            $eName = if ($e.name) { ([string]$e.name).Trim() } else { "" }
            if ([string]::IsNullOrWhiteSpace($rid) -and [string]::IsNullOrWhiteSpace($eName)) { continue }
            $flds = [ordered]@{
                "完成状态"         = @([string]$e.statusLabel)
                "270min前完主设计" = [bool]$e.bodyUnder270
                "无封装规则DRC硬伤" = [bool]$e.noHardError
                "交付副本重打开通过" = [bool]$e.reopenOk
                "次日独立修完失分项" = [bool]$e.nextDayFixed
                "熔断与复盘记录"   = [string]$e.notes
            }
            if ($null -ne $e.bodyMinutes -and "$($e.bodyMinutes)" -ne "") { $flds["实测主体耗时(分钟)"] = [int]$e.bodyMinutes }
            if ($null -ne $e.checkMinutes -and "$($e.checkMinutes)" -ne "") { $flds["核查耗时(分钟)"] = [int]$e.checkMinutes }
            if ($null -ne $e.objectiveScore -and "$($e.objectiveScore)" -ne "" -and $e.isLanqiao -eq $true) { $flds["客观题得分(满分15)"] = [int]$e.objectiveScore }
            $items += @{ localId = $eid; feishuRecordId = $rid; matchName = $eName; fields = $flds }
        }
        $r4 = Upsert-ExecutionRows -BaseToken $bt -TableId $cfg.tables.exams -KeyField "考次名称" -Items $items -UpdateOnlyExisting -DeadlineMs $batchDeadlineMs
        if (-not $r4.ok) { return @{ ok = $false; error = "【真题模考与熔断判定】" + $r4.error; partial = $summary } }
        foreach ($lk in $r4.idMap.Keys) { $cfg.recordIds.exams[$lk] = [string]$r4.idMap[$lk] }
        $summary.exams = @{ created = 0; updated = $r4.updated; skipped = $r4.skipped }
    }

    # Re-read live 50天周进度 formulas after push so UI immediately reflects real cloud aggregation
    $rWeeks = Read-BaseRecordsAsList -BaseToken $bt -TableId $cfg.tables.weeks -DeadlineMs $batchDeadlineMs
    $cloudWeeks = @()
    if ($rWeeks.ok) {
        foreach ($rec in $rWeeks.records) {
            $cloudWeeks += @{
                weekId       = ([string]$rec["周次ID"]).Trim()
                stage        = ([string]$rec["阶段"]).Trim()
                plannedHours = Parse-SafeDouble $rec["计划学时"]
                liveHours    = Parse-SafeDouble $rec["实时已记h"]
                remainHours  = Parse-SafeDouble $rec["剩余学时h"]
                pctLabel     = ([string]$rec["完成率"]).Trim()
                liveDone     = Parse-SafeDouble $rec["实时独立数"]
                validTotal   = Parse-SafeDouble $rec["有效任务数"]
                bufferHours  = Parse-SafeDouble $rec["本周机动h"]
                mock1Status  = ([string]$rec["首考状态"]).Trim()
                v2TotalHours = Parse-SafeDouble $rec["V2累计h"]
                v2Hint       = ([string]$rec["V2提示"]).Trim()
            }
        }
    }

    $nowIso = (Get-Date).ToString("o")
    $cfg.lastPushAt = $nowIso
    $cfg.lastSyncAt = $nowIso
    $cfg.lastReconcileAt = $nowIso
    Save-FeishuConfig $cfg

    return @{
        ok         = $true
        summary    = $summary
        idMaps     = $idMaps
        cloudWeeks = $cloudWeeks
        lastPushAt = $nowIso
        config     = (Get-SanitizedConfigView $cfg)
    }
}

function Invoke-FeishuUpdateSettings($Payload) {
    Invalidate-FeishuStatusCache
    $cfg = Load-FeishuConfig
    if ($cfg.configCorrupt) { return @{ ok = $false; error = $cfg.configError } }

    $action = if ($Payload.action) { ([string]$Payload.action).Trim() } else { "" }

    if ($action -eq "save_team_webhook") {
        if ($null -ne $Payload.PSObject.Properties["memberName"]) {
            $cfg.team.memberName = Limit-CleanText -Val $Payload.memberName -MaxLen 32 -Fallback ""
        }
        if ($null -ne $Payload.PSObject.Properties["groupName"]) {
            $cfg.team.groupName = Limit-CleanText -Val $Payload.groupName -MaxLen 48 -Fallback ""
        }
        $url = if ($null -ne $Payload.PSObject.Properties["webhookUrl"] -and $Payload.webhookUrl) { ([string]$Payload.webhookUrl).Trim() } else { "" }
        $sec = if ($null -ne $Payload.PSObject.Properties["webhookSecret"] -and $Payload.webhookSecret) { ([string]$Payload.webhookSecret).Trim() } else { "" }
        $clearSec = ($null -ne $Payload.PSObject.Properties["clearSecret"] -and [bool]$Payload.clearSecret)

        if ($url) {
            if (-not (Test-StrictFeishuWebhookUri $url)) {
                return @{ ok = $false; error = "队友群 Webhook 地址无效：仅允许 https://open.feishu.cn 或 https://open.larksuite.com 的官方机器人路径，不得含端口、查询串或片段" }
            }
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_URL", $url, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_URL", $url, "User")
            $cfg.team.pushChannel = "webhook"
        }
        if ($clearSec) {
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $null, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $null, "User")
        } elseif ($sec) {
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $sec, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $sec, "User")
        }
        Save-FeishuConfig $cfg
        return @{ ok = $true; message = "已保存队友群配置（Webhook 密钥仅写入本机用户环境变量，未落盘任何文件）"; status = (Get-FeishuStatusPayload) }
    }

    if ($action -eq "clear_team_webhook") {
        [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_URL", $null, "Process")
        [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_URL", $null, "User")
        [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $null, "Process")
        [Environment]::SetEnvironmentVariable("FEISHU_TEAM_WEBHOOK_SECRET", $null, "User")
        return @{ ok = $true; message = "已清除本机队友群 Webhook 环境变量"; status = (Get-FeishuStatusPayload) }
    }

    if ($action -eq "save_team_table") {
        $clear = ($null -ne $Payload.PSObject.Properties["clear"] -and [bool]$Payload.clear)
        if ($clear) {
            $cfg.team.baseToken = ""
            $cfg.team.baseUrl = ""
            $cfg.team.tableId = ""
            Save-FeishuConfig $cfg
            return @{ ok = $true; message = "已解绑独立团队多维表格"; status = (Get-FeishuStatusPayload) }
        }
        $rawBase = if ($Payload.baseUrlOrToken) { ([string]$Payload.baseUrlOrToken).Trim() } else { "" }
        $rawTid = if ($Payload.tableId) { ([string]$Payload.tableId).Trim() } else { "" }
        $bt = Parse-FeishuTokenFromInput -Raw $rawBase -Kind "base"
        if (-not $bt) { return @{ ok = $false; error = "无法识别团队多维表格 Base Token，请粘贴完整链接或 Token" } }
        $tid = if ($rawTid) { Parse-FeishuTokenFromInput -Raw $rawTid -Kind "table" } else { Parse-FeishuTokenFromInput -Raw $rawBase -Kind "table" }
        if (-not $tid -or $tid -notmatch "^tbl[A-Za-z0-9]+$") {
            return @{ ok = $false; error = "无法识别团队数据表 Table ID（链接未带 ?table=tbl... 时请单独填写 tbl 开头的 Table ID）" }
        }
        $iso = Test-TeamTableIsolated -Cfg $cfg -TeamBaseToken $bt -TeamTableId $tid
        if (-not $iso.ok) { return @{ ok = $false; error = $iso.error } }

        $cfg.team.baseToken = $bt
        $cfg.team.baseUrl = if ($rawBase -match "^https://") { $rawBase } else { "" }
        $cfg.team.tableId = $tid
        Save-FeishuConfig $cfg
        return @{ ok = $true; message = "已安全绑定独立团队进度表（已通过与个人 6 表的物理隔离校验）"; status = (Get-FeishuStatusPayload) }
    }

    if ($action -eq "save_personal_webhook") {
        $clearUrl = ($null -ne $Payload.PSObject.Properties["clearUrl"] -and [bool]$Payload.clearUrl)
        if ($clearUrl) {
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_URL", $null, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_URL", $null, "User")
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $null, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $null, "User")
            return @{ ok = $true; message = "已清除个人战报 Webhook 环境变量"; status = (Get-FeishuStatusPayload) }
        }
        $url = if ($null -ne $Payload.PSObject.Properties["webhookUrl"] -and $Payload.webhookUrl) { ([string]$Payload.webhookUrl).Trim() } else { "" }
        $sec = if ($null -ne $Payload.PSObject.Properties["webhookSecret"] -and $Payload.webhookSecret) { ([string]$Payload.webhookSecret).Trim() } else { "" }
        $clearSec = ($null -ne $Payload.PSObject.Properties["clearSecret"] -and [bool]$Payload.clearSecret)

        if ($url) {
            if (-not (Test-StrictFeishuWebhookUri $url)) {
                return @{ ok = $false; error = "个人 Webhook 地址无效：仅允许 https://open.feishu.cn 或 https://open.larksuite.com 的官方机器人路径，不得含端口、查询串或片段" }
            }
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_URL", $url, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_URL", $url, "User")
        }
        if ($clearSec) {
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $null, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $null, "User")
        } elseif ($sec) {
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $sec, "Process")
            [Environment]::SetEnvironmentVariable("FEISHU_WEBHOOK_SECRET", $sec, "User")
        }
        return @{ ok = $true; message = "已保存个人战报 Webhook（仅写入用户环境变量）"; status = (Get-FeishuStatusPayload) }
    }

    if ($action -eq "save_personal_base") {
        $rawBase = if ($Payload.baseUrlOrToken) { ([string]$Payload.baseUrlOrToken).Trim() } else { "" }
        $rawApp = if ($Payload.appUrlOrToken) { ([string]$Payload.appUrlOrToken).Trim() } else { "" }
        $bt = Parse-FeishuTokenFromInput -Raw $rawBase -Kind "base"
        if (-not $bt) { return @{ ok = $false; error = "无法识别个人多维表格 Base Token，请粘贴完整链接或 Token" } }
        $cfg.baseToken = $bt
        if ($rawBase -match "^https://") { $cfg.baseUrl = $rawBase }
        if ($rawApp) {
            $at = Parse-FeishuTokenFromInput -Raw $rawApp -Kind "app"
            if ($at) { $cfg.appToken = $at }
            if ($rawApp -match "^https://") { $cfg.appUrl = $rawApp }
        }
        Save-FeishuConfig $cfg
        $ver = Invoke-FeishuVerifySixTables $cfg
        if ($ver.ok) {
            return @{ ok = $true; message = "已绑定个人多维表格并自动识别全部 6 张数据表"; tables = $ver.tables; status = (Get-FeishuStatusPayload) }
        }
        return @{ ok = $false; error = "已保存 Base Token，但核对 6 表未通过：" + $ver.error; status = (Get-FeishuStatusPayload) }
    }

    return @{ ok = $false; error = "不支持的配置动作：$action" }
}

function Handle-FeishuApiRequest($Request, $Response, [string]$Path) {
    if ($Path -eq "/api/feishu/status" -and $Request.HttpMethod -eq "GET") {
        $st = Get-FeishuStatusPayload
        Send-Json -Response $Response -StatusCode 200 -JsonText ($st | ConvertTo-Json -Depth 8 -Compress)
        return $true
    }

    # Safe server-side redirect so browser opens bound Feishu App / Base / Team Base without leaking tokens in status JSON
    if (($Path -eq "/api/feishu/open/app" -or $Path -eq "/api/feishu/open/base" -or $Path -eq "/api/feishu/open/team-base") -and $Request.HttpMethod -eq "GET") {
        $cfg = Load-FeishuConfig
        $target = if ($Path -eq "/api/feishu/open/app") { [string]$cfg.appUrl } elseif ($Path -eq "/api/feishu/open/team-base") { [string]$cfg.team.baseUrl } else { [string]$cfg.baseUrl }
        if ($target -match "^https://[A-Za-z0-9.-]+\.(feishu\.cn|larksuite\.com)/") {
            $Response.StatusCode = 302
            $Response.Headers.Add("Location", $target)
            $Response.OutputStream.Close()
        } else {
            Send-Json -Response $Response -StatusCode 404 -JsonText '{"ok":false,"error":"尚未绑定有效的飞书资源链接"}'
        }
        return $true
    }

    if ($Path -eq "/api/feishu/verify" -and $Request.HttpMethod -eq "POST") {
        $res = Invoke-FeishuVerifySixTables
        $out = @{ ok = $res.ok; error = $res.error; tables = $res.tables; config = $res.config }
        Send-Json -Response $Response -StatusCode 200 -JsonText ($out | ConvertTo-Json -Depth 6 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/chats" -and $Request.HttpMethod -eq "GET") {
        $chats = Invoke-FeishuListChats
        Send-Json -Response $Response -StatusCode 200 -JsonText ($chats | ConvertTo-Json -Depth 6 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/config" -and $Request.HttpMethod -eq "POST") {
        $cfg = Load-FeishuConfig
        if ($cfg.configCorrupt) {
            Send-Json -Response $Response -StatusCode 409 -JsonText ((@{ ok = $false; error = $cfg.configError }) | ConvertTo-Json -Compress)
            return $true
        }
        $body = Read-RequestBodySafe $Request
        $inObj = $body | ConvertFrom-Json
        if ($null -ne $inObj.PSObject.Properties["chatId"]) { $cfg.chatId = ([string]$inObj.chatId).Trim() }
        if ($null -ne $inObj.PSObject.Properties["chatName"]) { $cfg.chatName = ([string]$inObj.chatName).Trim() }
        if ($null -ne $inObj.PSObject.Properties["memberName"]) { $cfg.team.memberName = Limit-CleanText -Val $inObj.memberName -MaxLen 32 -Fallback "" }
        if ($null -ne $inObj.PSObject.Properties["teamGroupName"]) { $cfg.team.groupName = Limit-CleanText -Val $inObj.teamGroupName -MaxLen 48 -Fallback "" }
        if ($null -ne $inObj.PSObject.Properties["teamChatId"]) { $cfg.team.chatId = ([string]$inObj.teamChatId).Trim() }
        if ($null -ne $inObj.PSObject.Properties["teamPushChannel"]) {
            $tch = [string]$inObj.teamPushChannel
            if ($tch -in @("webhook", "lark_im")) { $cfg.team.pushChannel = $tch }
        }
        if ($null -ne $inObj.PSObject.Properties["defaultPushChannel"]) {
            $ch = [string]$inObj.defaultPushChannel
            if ($ch -in @("webhook", "lark_im")) { $cfg.defaultPushChannel = $ch }
        }
        Save-FeishuConfig $cfg
        Send-Json -Response $Response -StatusCode 200 -JsonText ((@{ ok = $true; config = (Get-SanitizedConfigView $cfg) }) | ConvertTo-Json -Depth 6 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/settings" -and $Request.HttpMethod -eq "POST") {
        $body = Read-RequestBodySafe $Request
        $inObj = $body | ConvertFrom-Json
        $res = Invoke-FeishuUpdateSettings $inObj
        Send-Json -Response $Response -StatusCode 200 -JsonText ($res | ConvertTo-Json -Depth 10 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/team/summary" -and $Request.HttpMethod -eq "POST") {
        $origin = $Request.Headers["Origin"]
        if ($origin -and $origin -ne $Request.Url.GetLeftPart([UriPartial]::Authority)) {
            Send-Json -Response $Response -StatusCode 403 -JsonText '{"ok":false,"error":"仅允许同源工作台发送摘要"}'
            return $true
        }
        $body = Read-RequestBodySafe $Request
        try {
            $inObj = $body | ConvertFrom-Json
        } catch {
            Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"摘要请求体不是合法 JSON"}'
            return $true
        }
        if (-not $inObj) {
            Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"摘要请求体为空"}'
            return $true
        }
        $allowedSummaryKeys = @("channel", "memberName", "date", "mainTrack", "effectiveHours", "completedSummary", "blocker", "dryRun", "syncToTable")
        foreach ($prop in $inObj.PSObject.Properties) {
            if ($prop.Name -cnotin $allowedSummaryKeys) {
                Send-Json -Response $Response -StatusCode 400 -JsonText ('{"ok":false,"error":"包含不允许的字段：' + $prop.Name + '"}')
                return $true
            }
        }
        if ($null -eq $inObj.PSObject.Properties["channel"] -or ([string]$inObj.channel -cnotin @("webhook", "lark_im"))) {
            Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"必须显式指定合法的发送方式（webhook 或 lark_im）"}'
            return $true
        }
        if ($null -eq $inObj.PSObject.Properties["dryRun"] -or $inObj.dryRun -isnot [bool]) {
            Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"dryRun 必须为布尔值"}'
            return $true
        }
        if ($null -ne $inObj.PSObject.Properties["syncToTable"] -and ($inObj.syncToTable -isnot [bool] -or $inObj.syncToTable -ne $false)) {
            Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"隔离摘要接口不允许写入团队多维表格"}'
            return $true
        }
        $res = Invoke-FeishuTeamPush -Payload $inObj -Isolated
        Send-Json -Response $Response -StatusCode 200 -JsonText ($res | ConvertTo-Json -Depth 10 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/team/push" -and $Request.HttpMethod -eq "POST") {
        $body = Read-RequestBodySafe $Request
        $inObj = $body | ConvertFrom-Json
        $res = Invoke-FeishuTeamPush $inObj
        Send-Json -Response $Response -StatusCode 200 -JsonText ($res | ConvertTo-Json -Depth 10 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/push" -and $Request.HttpMethod -eq "POST") {
        $body = Read-RequestBodySafe $Request
        $inObj = $body | ConvertFrom-Json
        $res = Invoke-FeishuPush $inObj
        Send-Json -Response $Response -StatusCode 200 -JsonText ($res | ConvertTo-Json -Depth 6 -Compress)
        return $true
    }

    # Guard against accidental duplicate Base provisioning when already bound!
    if ($Path -eq "/api/feishu/base/provision" -and $Request.HttpMethod -eq "POST") {
        $cfg = Load-FeishuConfig
        if (-not [string]::IsNullOrWhiteSpace($cfg.baseToken)) {
            Send-Json -Response $Response -StatusCode 409 -JsonText '{"ok":false,"error":"已绑定现有 6 表飞书多维表格，已阻止重复新建；请直接使用「核对 6 表结构」。"}'
            return $true
        }
        Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"当前工作台采用已绑定 6 表与原生 BaseApp 架构，请先核对 data/feishu-config.json。"}'
        return $true
    }

    if ($Path -eq "/api/feishu/base/push" -and $Request.HttpMethod -eq "POST") {
        $body = Read-RequestBodySafe $Request
        $inObj = $body | ConvertFrom-Json
        if (-not $inObj) {
            Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"同步请求体无效"}'
            return $true
        }
        foreach ($fk in @("plan", "kind", "instanceVersion", "progressVersion")) {
            if ($null -ne $inObj.PSObject.Properties[$fk]) {
                Send-Json -Response $Response -StatusCode 400 -JsonText '{"ok":false,"error":"通用计划禁止调用原版个人 6 表写入接口"}'
                return $true
            }
        }
        $res = Invoke-FeishuBasePush $inObj
        Send-Json -Response $Response -StatusCode 200 -JsonText ($res | ConvertTo-Json -Depth 8 -Compress)
        return $true
    }

    if ($Path -eq "/api/feishu/base/pull" -and $Request.HttpMethod -eq "POST") {
        $res = Invoke-FeishuBasePull
        Send-Json -Response $Response -StatusCode 200 -JsonText ($res | ConvertTo-Json -Depth 8 -Compress)
        return $true
    }

    return $false
}
