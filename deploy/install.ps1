param([int]$Port = 18765)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = 'D:/board'
$taskName = 'BoardEndls'
$nginx = 'D:/nginx'
$config = "$nginx/conf/nginx.conf"
$stage = "$nginx/conf/nginx.board-stage.conf"
$backup = "$nginx/conf/nginx.conf.board-$((Get-Date).ToString('yyyyMMdd-HHmmss')).bak"
$python = (& python -c "import sys; print(sys.executable)").Trim()
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $python)) { throw 'Python unavailable' }

function Reload-Nginx {
    $name = 'BoardNginxReload-' + [Guid]::NewGuid().ToString('N')
    $reload = New-ScheduledTaskAction -Execute "$nginx/nginx.exe" -Argument '-s reload' -WorkingDirectory $nginx
    Register-ScheduledTask -TaskName $name -Action $reload -User SYSTEM | Out-Null
    try {
        $before = (Get-ScheduledTaskInfo -TaskName $name).LastRunTime
        Start-ScheduledTask -TaskName $name
        for ($attempt = 0; $attempt -lt 24; $attempt++) {
            $info = Get-ScheduledTaskInfo -TaskName $name
            if ($info.LastRunTime -gt $before -and (Get-ScheduledTask -TaskName $name).State -ne 'Running') {
                if ($info.LastTaskResult -ne 0) { throw "Nginx reload exited $($info.LastTaskResult)" }
                return
            }
            Start-Sleep -Milliseconds 500
        }
        throw 'Nginx reload timed out'
    } finally {
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
}

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$existingArguments = $task.Actions.Arguments
if ($existingArguments -match '\brun-board-direct\.py\b') {
    $arguments = $existingArguments -replace '--port\s+\d+', "--port $Port"
} else {
    $arguments = "-u D:/board/server.py --port $Port"
}
if ($task) { Stop-ScheduledTask -TaskName $taskName }
$action = New-ScheduledTaskAction -Execute $python -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$health = $null
for ($attempt = 0; $attempt -lt 12 -and !$health; $attempt++) {
    try { $health = Invoke-RestMethod "http://127.0.0.1:$Port/api/health" -TimeoutSec 2 }
    catch { Start-Sleep -Milliseconds 500 }
}
if (!$health.ok) { throw 'Board task did not start' }

$encoding = [Text.Encoding]::GetEncoding(28591)
$original = $encoding.GetString([IO.File]::ReadAllBytes($config))
$target = [regex]'(?m)(server_name[ \t]+board\.endls\.ru;(?:(?!server_name)[\s\S])*?proxy_pass[ \t]+http://127\.0\.0\.1:)(1234|18765);'
if ($target.Matches($original).Count -ne 1) { throw 'Cannot identify the dedicated board proxy' }
$updated = $target.Replace($original, { param($match) $match.Groups[1].Value + $Port + ';' })
if ($updated -cne $original) {
    [IO.File]::WriteAllBytes($stage, $encoding.GetBytes($updated))
    & "$nginx/nginx.exe" -p "$nginx/" -c conf/nginx.board-stage.conf -t
    if ($LASTEXITCODE -ne 0) { throw 'Nginx rejected staged configuration' }
    [IO.File]::Replace($stage, $config, $backup)
    try { Reload-Nginx }
    catch {
        [IO.File]::Copy($backup, $config, $true)
        Reload-Nginx
        throw
    }
}
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName,State
