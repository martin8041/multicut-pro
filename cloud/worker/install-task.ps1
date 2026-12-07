# Registers the MultiCut GPU worker to start hidden at logon (current user, no admin).
#   .\install-task.ps1            install and start
#   .\install-task.ps1 -Remove    stop and remove
param([switch]$Remove)
$name = 'MultiCutGpuWorker'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($Remove) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*gpu_worker.py*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*worker.cmd*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    "Removed $name."
    return
}

$cmd = Join-Path $here 'worker.cmd'
if (-not (Test-Path $cmd)) { throw "Copy worker.example.cmd to worker.cmd and fill in MC_API and MC_WORKER_TOKEN first." }
if ((Get-Content $cmd -Raw) -match 'YOUR-DOMAIN|PASTE-WORKER_TOKEN-HERE') { throw "worker.cmd still has the placeholder values." }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + (Join-Path $here 'worker-hidden.vbs') + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
"Installed and started $name. Log: $here\logs\worker.log"
