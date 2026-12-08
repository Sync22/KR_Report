param(
    [string]$TaskPrefix = "StockMonitor",
    [string]$PythonExe = "",
    [switch]$IncludeShutdown
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "task_scheduler_contract.ps1")

$pollStart = [datetime]::ParseExact("08:30", "HH:mm", $null)
$pollTimes = @(0..16 | ForEach-Object { $pollStart.AddMinutes($_ * 30).ToString("HH:mm") })

function Test-TaskSchedulerAccessDenied {
    param([string]$Message)

    if ($Message -like "*액세스가 거부*" -or $Message -like "*0x80070005*" -or $Message -like "*0x80041003*" -or $Message -like "*PermissionDenied*") {
        return $true
    }

    return (
        $Message -like "*Access is denied*" -or
        $Message -like "*액세스가 거부*" -or
        $Message -like "*UnauthorizedAccess*"
    )
}

function Get-ExpectedScheduledTask {
    param([string]$TaskName)

    try {
        return Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    }
    catch {
        $message = "$($_.Exception.Message) $($_.FullyQualifiedErrorId)"
        if (Test-TaskSchedulerAccessDenied -Message $message) {
            Write-Error (
                "Task Scheduler metadata access denied while checking $TaskName. " +
                "Run this verifier from an elevated local PowerShell session."
            )
            exit 1
        }
        return $null
    }
}

function Get-ExpectedScheduledTaskInfo {
    param([string]$TaskName)

    try {
        return Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction Stop
    }
    catch {
        $message = "$($_.Exception.Message) $($_.FullyQualifiedErrorId)"
        if (Test-TaskSchedulerAccessDenied -Message $message) {
            Write-Error (
                "Task Scheduler metadata access denied while reading $TaskName. " +
                "Run this verifier from an elevated local PowerShell session."
            )
            exit 1
        }
        Write-Error "Unable to read scheduler task info for ${TaskName}: $($_.Exception.Message)"
        exit 1
    }
}

# Default task names:
# - StockMonitor-Notify
# - StockMonitor-Poll
# - StockMonitor-MarketBriefingMood
# - StockMonitor-MarketBriefingLunch
# - StockMonitor-MarketBriefingPreclose
# - StockMonitor-PreliminaryMarketClose
# - StockMonitor-TossCloseSnapshot
# - StockMonitor-TelegramCommands
# - StockMonitor-WebViewHourlyRestart
$expectedTasks = @(
    @{ Name = "$TaskPrefix-Notify"; Script = "run_scheduled_notify.ps1"; Schedule = @{ Type = "weekly"; Times = @("08:20") } },
    @{ Name = "$TaskPrefix-Poll"; Script = "run_scheduled_poll.ps1"; Schedule = @{ Type = "weekly"; Times = $pollTimes } },
    @{ Name = "$TaskPrefix-MarketBriefingMood"; Script = "run_scheduled_market_briefing_slot.ps1"; Schedule = @{ Type = "weekly"; Times = @("09:15") } },
    @{ Name = "$TaskPrefix-MarketBriefingLunch"; Script = "run_scheduled_market_briefing_slot.ps1"; Schedule = @{ Type = "weekly"; Times = @("12:00") } },
    @{ Name = "$TaskPrefix-MarketBriefingPreclose"; Script = "run_scheduled_market_briefing_slot.ps1"; Schedule = @{ Type = "weekly"; Times = @("15:15") } },
    @{ Name = "$TaskPrefix-PreliminaryMarketClose"; Script = "run_scheduled_preliminary_market_close.ps1"; Schedule = @{ Type = "weekly"; Times = @("16:05", "17:05", "18:05", "19:05") } },
    @{ Name = "$TaskPrefix-TossCloseSnapshot"; Script = "run_scheduled_toss_priority_baseline.ps1"; Schedule = @{ Type = "weekly"; Times = @("20:05") } },
    @{ Name = "$TaskPrefix-TelegramCommands"; Script = "run_process_telegram_commands.ps1"; Schedule = @{ Type = "weekly"; Times = @("08:00") } },
    @{ Name = "$TaskPrefix-WebViewHourlyRestart"; Script = "ensure_next_web_view.ps1"; RequiresPython = $false; Schedule = @{ Type = "hourly"; Start = "00:05"; Interval = "PT1H" } }
)

if ($IncludeShutdown) {
    # Desktop validation task:
    # - StockMonitor-Shutdown
    $expectedTasks += @{ Name = "$TaskPrefix-Shutdown"; Script = "run_scheduled_shutdown.ps1"; Schedule = @{ Type = "weekly"; Times = @("17:10") } }
}
else {
    $unexpectedShutdownTaskName = "$TaskPrefix-Shutdown"
    $unexpectedShutdownTask = Get-ExpectedScheduledTask -TaskName $unexpectedShutdownTaskName
    if ($null -ne $unexpectedShutdownTask) {
        Write-Error (
            "Unexpected desktop validation shutdown task is registered: $unexpectedShutdownTaskName. " +
            "Use -IncludeShutdown only for desktop validation, or disable/delete this task for mini PC always-on operation."
        )
        exit 1
    }
}

foreach ($legacyTaskName in @(
    "$TaskPrefix-KrxDailyBackfill",
    "$TaskPrefix-KrxMentionedFlowBackfill",
    "$TaskPrefix-KrxFlowLoginReminder",
    "$TaskPrefix-TossMarketContextCapture",
    "$TaskPrefix-TossPriorityBaseline"
)) {
    if ($null -ne (Get-ExpectedScheduledTask -TaskName $legacyTaskName)) {
        Write-Error "Legacy KRX or duplicate Toss task is registered: $legacyTaskName"
        exit 1
    }
}

$missing = @()
$invalid = @()

foreach ($expected in $expectedTasks) {
    $taskName = [string]$expected.Name
    $scriptName = [string]$expected.Script
    $task = Get-ExpectedScheduledTask -TaskName $taskName
    if ($null -eq $task) {
        $missing += $taskName
        continue
    }

    $taskInfo = Get-ExpectedScheduledTaskInfo -TaskName $taskName
    $actionText = ($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join " "
    $expectedScriptPath = Join-Path $projectRoot "scripts\$scriptName"

    if ($actionText -notlike "*$scriptName*") {
        $invalid += "$taskName action does not reference $scriptName"
    }
    if ($actionText -notlike "*$expectedScriptPath*") {
        $invalid += "$taskName action does not reference project script path $expectedScriptPath"
    }
    $scheduleIssues = @(Test-ScheduledTaskContract -Task $task -Expected $expected.Schedule)
    foreach ($issue in $scheduleIssues) {
        $invalid += "$taskName $issue"
    }
    if ($scheduleIssues.Count -gt 0) {
        $invalid += "$taskName schedule differs from documented defaults; this verifier does not support custom registration times"
    }
    if ($taskName -eq "$TaskPrefix-TelegramCommands" -and
        ($actionText -notlike "*-EndTime 16:30*" -or $actionText -notlike "*-IntervalSeconds 60*")) {
        $invalid += "$taskName action does not use the expected 16:30 end time and 60-second interval"
    }
    if ($PythonExe -and $expected.RequiresPython -ne $false -and $actionText -notlike "*$PythonExe*") {
        $invalid += "$taskName action does not reference PythonExe $PythonExe"
    }

    Write-Output "- ${taskName}: $($task.State); last_result=$($taskInfo.LastTaskResult); script=$scriptName; user=$($task.Principal.UserId); logon_type=$($task.Principal.LogonType); run_level=$($task.Principal.RunLevel)"
}

if ($missing.Count -gt 0) {
    Write-Error "Missing scheduler tasks: $($missing -join ', ')"
    exit 1
}

if ($invalid.Count -gt 0) {
    Write-Error "Invalid scheduler task registration: $($invalid -join '; ')"
    exit 1
}

Write-Output "Task scheduler registration verified."
Write-Output "- expected_tasks: $($expectedTasks.Count)"
if ($PythonExe) {
    Write-Output "- python_exe: $PythonExe"
}
