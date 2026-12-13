[CmdletBinding()]
param(
  [switch] $Status, [switch] $Wake, [switch] $NoWake,
  [ValidateSet('Analyze','Summarize','Implement','Retry','Review')]
  [string] $Mode='Analyze',
  [string] $Task='', [string[]] $Files=@(), [string[]] $Targets=@(),
  [string] $Root=(Get-Location).Path,
  [ValidateSet('low','medium','high','xhigh')][string] $Thinking,
  [ValidateRange(5,1800)][int] $TimeoutSec,
  [switch] $Report, [string] $Feedback, [string] $Decision,
  [string] $Batch, [string] $Client,
  [int] $Days, [int] $Recent
)
$ErrorActionPreference='Stop'
if ($Wake -and $NoWake) {throw 'Conflicting wake switches'}
$canonical = @('Analyze','Summarize','Implement','Retry','Review') | Where-Object { $_ -eq $Mode }
$request = @{
    Status=$Status.IsPresent
    Wake=$Wake.IsPresent
    NoWake=$NoWake.IsPresent
    Mode=$canonical
    Files=$Files
    Targets=$Targets
    Task=$Task
    Root=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
    Thinking=([string]$Thinking).ToLowerInvariant()
    TimeoutSec=$TimeoutSec
    Report=$Report.IsPresent
    Feedback=$Feedback
    Decision=$Decision
    Batch=$Batch
    Client=$Client
    Days=$Days
    Recent=$Recent
} | ConvertTo-Json -Compress
$oldOutput = $OutputEncoding
$oldConsole = [Console]::OutputEncoding
try {
    $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $runner = Join-Path $HOME '.local/share/qwen-delegate/runner.py'
    $linuxRunner = '/mnt/' + $runner.Substring(0,1).ToLowerInvariant() + $runner.Substring(2).Replace('\','/')
    $request | & "$env:WINDIR\System32\wsl.exe" -d Ubuntu --cd '~' --exec /usr/bin/python3 -I -B $linuxRunner --stdin-json
    $code = $LASTEXITCODE
} finally {
    [Console]::OutputEncoding = $oldConsole
    $OutputEncoding = $oldOutput
}
exit $code
