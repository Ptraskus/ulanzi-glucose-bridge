import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("tray keeps monitoring during setup and applies validated snapshots without reopening", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "ulanzi-tray-flow-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await cp(join(root, "src"), join(fixture, "src"), { recursive: true });
  await writeFile(join(fixture, ".env"), "GLUCOSE_SOURCE=mock\nAWTRIX_HOST=http://clock.example\n");
  const history = join(fixture, "src", "config-history-cli.mjs");
  const { snapshot } = JSON.parse(execFileSync(process.execPath, [history, "create", fixture], { encoding: "utf8" }));
  await writeFile(join(fixture, "wizard.ps1"), `param([switch]$FromTray)
$finish = Join-Path $PSScriptRoot 'finish'
$deadline = [DateTime]::UtcNow.AddSeconds(15)
while (-not [IO.File]::Exists($finish) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 25 }
if ([IO.File]::Exists($finish)) { exit ([int][IO.File]::ReadAllText($finish)) }
exit 1`);

  const harness = `
param($Repo, $Fixture, $Snapshot)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
. (Join-Path $Repo 'scripts/configuracoes-ui.ps1')
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Repo 'scripts/iniciar-bandeja.ps1'), [ref]$null, [ref]$null)
foreach ($name in @('Get-UlanziSetupState','Start-UlanziFirstRunConfiguration','Update-UlanziFirstRunConfiguration',
        'Stop-UlanziFirstRunConfiguration','Start-UlanziConfigurationCheck','Complete-UlanziConfigurationCheck',
        'Request-BridgeRestart','Update-BridgeRestart','Reset-BridgeRestartState','Test-BridgeRestartBusy',
        'Update-WindowsFallbackNotifications','Get-StatusProperty','Read-RuntimeStatus')) {
    $definition = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    . ([scriptblock]::Create($definition.Extent.Text))
}
function EventHandler($element, $method) {
    $call = $ast.Find({ param($n) $n -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Expression.Extent.Text -eq $element -and $n.Member.Value -eq $method }, $true)
    return $call.Arguments[0].ScriptBlock.GetScriptBlock()
}
$tick = EventHandler '$timer' 'add_Tick'
$maintenance = EventHandler '$maintenanceItem' 'add_Click'
function Get-UlanziText { param($Key,$Arguments) return $Key }
function Get-PreferredDialogOwner {}
function Invoke-PendingPanelRequest {}
function Set-WidgetPosition {}
function Set-TrayStatus {}
function Set-GlucoseDisplay {}
function Update-GlucoseDisplay {}
function Update-StatusDetails {}
function Update-SoundTestRequest {}
function Show-UlanziControlPanel {}
function Get-BridgeRestartText { 'restarting' }
function Get-OverallTrayStatus { @{ Text='ok'; Healthy=$true } }
function Get-BridgeResponsiveness { @{ Responsive=$true } }
function Test-BridgeRunning { return $script:running }
function Clear-ExitedBridgeProcess { return (-not $script:running) }
function Write-StopBridgeRequest { $script:running = $false }
function Start-Bridge {
    if ($script:configurationState -ne 'ready') { throw 'Started before validating configuration' }
    $script:starts++
    $script:bridgeInstanceId = "worker-$script:starts"
    $script:running = $true
}
function Update-ConfigurationDependentValues { $script:applied++ }
function Invoke-WindowsFallbackSound { $script:fallbacks++ }
function Show-TrayBalloon { param($Text,$Icon) $script:balloons += $Text }
function Show-UlanziMaintenanceDialog {
    $result = & node (Join-Path $Fixture 'src/config-history-cli.mjs') restore $Fixture $Snapshot | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or -not $result.restored) { throw 'Fixture restoration failed' }
    return @{ InstallerStarted=$false; ConfigurationRestored=$true }
}
function WriteStatus($instance) {
    $value = @{version=2; bridge=@{instanceId=$instance}; tc001=@{state='error'}} | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($statusPath,$value)
}
function FinishWizard($code) {
    [IO.File]::WriteAllText($finish, [string]$code)
    if (-not $script:firstRunProcess.WaitForExit(5000)) { throw 'Fixture wizard timeout' }
    & $tick
    [IO.File]::Delete($finish)
}
function WaitForCheck {
    if ($null -eq $script:configurationCheckOperation -or -not $script:configurationCheckOperation.Process.WaitForExit(5000)) {
        throw 'Missing or stalled configuration check'
    }
    & $tick
}
$projectRoot=$Fixture; $envPath=Join-Path $Fixture '.env'; $statusPath=Join-Path $Fixture 'status.json'
$firstRunUiScript=Join-Path $Fixture 'wizard.ps1'; $finish=Join-Path $Fixture 'finish'
$powershellExe=(Get-Process -Id $PID).Path
foreach ($item in @('timer','exitItem','testSoundItem','volumeControlItem','configureItem','restartItem','firstRunItem',
        'glucoseItem','diagnosticsItem','maintenanceItem')) { Set-Variable $item @{} }
$script:controlPanelController=$null; $script:closing=$false; $script:firstRunProcess=$null
$script:configurationCheckOperation=$null; $script:queuedConfigurationCheckReason=$null
$script:bridgeRestartPhase='idle'; $script:bridgeForcedStopProcess=$null
$script:configurationState='ready'; $script:configurationMessage='ready'
$script:applicationIcon=$null; $script:configurationDialogOpen=$false; $script:maintenanceDialogOpen=$false
$script:diagnosticsDialogOpen=$false; $script:volumeDialogOpen=$false; $script:pendingSoundRequestId=$null
$script:lastRuntimeStatus=$null; $script:lastRuntimeStatusFileStamp=''; $script:lastFallbackAlarmFingerprint=$null
$script:pendingConfigApplyInstanceId=$null; $script:pendingConfigApplyDeadline=[DateTime]::MinValue
$script:bridgeInstanceId='original-worker'; $script:starts=0; $script:running=$true
$script:windowsFallbackEnabled=$true; $script:windowsNotificationDelayMinutes=1
$script:failureStartedAt=@{tc001=[DateTime]::UtcNow.AddMinutes(-3)}; $script:failureNotified=@{}
$script:applied=0; $script:fallbacks=0; $script:balloons=@()
try {
    WriteStatus 'original-worker'
    if (-not (Start-UlanziFirstRunConfiguration)) { throw 'Wizard did not start' }
    & $tick
    if ((Get-UlanziSetupState).State -ne 'ready' -or $script:fallbacks -ne 1) { throw 'Wizard suppressed active monitoring' }
    $script:running=$false; $script:nextRestart=[DateTime]::MinValue
    & $tick
    if ($script:configurationCheckReason -ne 'recovery') { throw 'A stopped worker was not scheduled for recovery' }
    WaitForCheck
    if ($script:starts -ne 1) { throw 'Worker was not recovered with wizard open' }
    WriteStatus 'worker-1'
    FinishWizard 0
    if ($script:starts -ne 1 -or $script:configurationState -ne 'ready') { throw 'Cancel restarted the recovered worker' }

    if (-not (Start-UlanziFirstRunConfiguration)) { throw 'Second wizard did not start' }
    $script:running=$false; $script:nextRestart=[DateTime]::MinValue
    & $tick
    FinishWizard 10
    while ($null -ne $script:configurationCheckOperation) { WaitForCheck }
    if ($script:starts -ne 2 -or $script:bridgeRestartReason -ne 'configuration') { throw 'Save was lost or duplicated during recovery' }
    WriteStatus 'worker-2'
    & $tick

    $script:configurationState='required'; $script:configurationMessage='required'; $script:running=$false
    [IO.File]::WriteAllText($envPath, 'GLUCOSE_SOURCE=invalid')
    if (-not (Start-UlanziFirstRunConfiguration)) { throw 'First setup did not start' }
    & $tick
    if ((Get-UlanziSetupState).State -ne 'configuring' -or $script:starts -ne 2) { throw 'First setup started without settings' }
    FinishWizard 0
    if ((Get-UlanziSetupState).State -ne 'required' -or -not $maintenanceItem.Enabled) { throw 'Cancel hid recovery' }
    $beforeRestore=$script:applied
    & $maintenance
    if ($script:configurationState -ne 'checking' -or $script:starts -ne 2) { throw 'Restoration did not validate first' }
    WaitForCheck
    if ($script:starts -ne 3 -or $script:applied -ne $beforeRestore+1 -or $script:bridgeRestartReason -ne 'restoration') { throw 'Restoration did not start once' }
    WriteStatus 'another-worker'
    & $tick
    if ($script:bridgeRestartPhase -ne 'awaiting-status' -or $script:pendingConfigApplyInstanceId -ne 'worker-3') { throw 'Accepted stale confirmation' }
    WriteStatus 'worker-3'
    & $tick
    if ($script:configurationState -ne 'ready' -or $script:bridgeRestartPhase -ne 'idle' -or $script:pendingConfigApplyInstanceId -or $script:starts -ne 3) { throw 'New status did not confirm a single restart' }
} finally { Stop-UlanziFirstRunConfiguration }
`;
  const script = join(fixture, "tray-flow.ps1");
  await writeFile(script, harness);
  const result = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, root, fixture, snapshot.name,
  ], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(result.trim(), "");
});
