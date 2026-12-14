import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("Windows warm-up status and manual activation use the real controls without writing on cancel", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "ulanzi-warmup-ui-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await cp(join(root, "src"), join(fixture, "src"), { recursive: true });
  await writeFile(join(fixture, ".env"), "GLUCOSE_SOURCE=mock\nAWTRIX_HOST=http://example.test\nSENSOR_WARMUP_MINUTES=25\n");
  const harness = `
param($Repo,$Fixture)
$ErrorActionPreference='Stop'
. (Join-Path $Repo 'scripts/ui-theme.ps1')
. (Join-Path $Repo 'scripts/configuracoes-ui.ps1')
. (Join-Path $Repo 'scripts/painel-ui.ps1')
. (Join-Path $Repo 'scripts/diagnosticos-ui.ps1')
[void](Set-UlanziLanguage -Language 'en')
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Repo 'scripts/iniciar-bandeja.ps1'),[ref]$null,[ref]$null)
foreach($name in 'Update-GlucoseDisplay','Get-OverallTrayStatus','Get-StatusProperty','ConvertTo-UtcDate','Read-RuntimeStatus','Invoke-PanelMenuAction','Get-PreferredDialogOwner','Test-BridgeRestartBusy') {
    $def=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$false)
    . ([scriptblock]::Create($def.Extent.Text))
}
function Set-GlucoseDisplay {param($Text,$Color,[switch]$Warmup) $script:widgetText=$Text;$script:widgetColor=$Color}
function Get-BridgeResponsiveness { @{Responsive=$true;Text='ready'} }
function AllControls($parent) { foreach($child in $parent.Controls){$child; AllControls $child} }
function Check($condition,$message) { if (-not $condition) { throw $message } }
function Show-UlanziOwnedMessageBox {
    param($Owner,$Text,$Caption,$Buttons,$Icon)
    Check ($Text -eq (Get-UlanziText -Key 'Warmup.ClearConfirm')) 'Unexpected confirmation'
    return [Windows.Forms.DialogResult]::Yes
}
$now=[DateTimeOffset]::UtcNow
$sensor=@{status='warmup';warmupEndsAt=$now.AddSeconds(100).ToString('o');warmupTrackingEndsAt=$now.AddHours(2).ToString('o')}
$script:sample=@{version=2;kind='sensor-warmup';status='sensor-warmup';healthStatus='warming-up';sensor=$sensor
    text='previous';trend='flat';source=@{simulated=$false;mode='json';state='connected'};tc001=@{state='confirmed'}
    reading=@{timestamp=$now.AddHours(-2).ToString('o');expiresAt=$null}}
Update-GlucoseDisplay $sample
Check ($widgetText -eq 'WARM-UP ~2 min' -and $widgetColor -eq '#FF8C00') 'Incorrect widget state'
Check ((Get-OverallTrayStatus $sample).Healthy) 'Warm-up reported as unhealthy'
$sensor.warmupEndsAt=$now.AddSeconds(-5).ToString('o')
Update-GlucoseDisplay $sample
Check ($widgetText -eq 'NO DATA') 'An elapsed estimate must not imply readiness or renew the wait'
Check ($null -eq (Get-UlanziWarmupPresentation @{})) 'Missing timing data allowed an unbounded wait'
$sensor.warmupEndsAt=$null
Check ((Get-UlanziWarmupPresentation $sensor).Short -eq 'WARM-UP') 'Unknown duration invented a countdown'
$sensor.warmupTrackingEndsAt=$now.AddMinutes(-1).ToString('o')
Update-GlucoseDisplay $sample
Check ($widgetText -eq 'NO DATA') 'Expired tracking window survived'
$sensor.warmupTrackingEndsAt=$now.AddHours(2).ToString('o')
$sensor.warmupEndsAt=$now.AddSeconds(100).ToString('o')
$sample.tc001.state='error'
Check (-not (Get-OverallTrayStatus $sample).Healthy) 'Warm-up hid a device failure'
$sample.healthStatus='degraded'
$noop = {}
$projectRoot=$Fixture;$envPath=Join-Path $Fixture '.env'
$script:closing=$false;$script:preferredDialogOwner=$null;$script:controlPanelController=$null
$script:configurationDialogOpen=$false;$script:volumeDialogOpen=$false;$script:diagnosticsDialogOpen=$false;$script:maintenanceDialogOpen=$false
$script:configurationState='ready';$script:pendingSoundRequestId=$null;$script:bridgeRestartPhase='idle'
foreach ($name in 'configureItem','diagnosticsItem','maintenanceItem','volumeControlItem','testSoundItem','restartItem','firstRunItem') {
    Set-Variable $name ([Windows.Forms.ToolStripMenuItem]::new())
}
$configureItem.Tag='alerts'
$handler=$ast.Find({param($n) $n -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Expression.Extent.Text -eq '$configureItem' -and $n.Member.Value -eq 'add_Click'},$true)
$configureItem.add_Click($handler.Arguments[0].ScriptBlock.GetScriptBlock())
function Get-SettingsAction {
    $assignment=$ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$openSettings'},$true)
    . ([scriptblock]::Create($assignment.Extent.Text))
    return $openSettings
}
$openSettingsAction=Get-SettingsAction
$script:readDisk=$false
$p = New-UlanziControlPanel -ProjectRoot $Fixture -EnvPath $envPath -PreferenceRoot (Join-Path $Fixture 'profile') -ReadStatus {if ($script:readDisk) {return Read-RuntimeStatus}; $script:sample} -BridgeHealth {@{Responsive=$true}} -OpenSettings $openSettingsAction -OpenVolume $noop -RequestSoundTest $noop -OpenDiagnostics $noop -OpenMaintenance $noop -OpenNightscout $noop -OpenFolder $noop -RestartBridge $noop -ToggleWidget $noop -GetWidgetVisible {$false}
$script:controlPanelController=$p
$file=Join-Path $Fixture '.runtime/manual-sensor-start.json'
$timer=[Windows.Forms.Timer]::new();$timer.Interval=50
$timer.add_Tick({
    try {
        $dlg=[Windows.Forms.Application]::OpenForms['sensorStartDialog']
        if ($null -eq $dlg) {return}
        $dlg.Opacity=0
        $when=$dlg.Controls.Find('activationTime',$true)[0]
        $duration=$dlg.Controls.Find('warmupMinutes',$true)[0]
        $save=$dlg.Controls.Find('saveSensorStart',$true)[0]
        $cancel=$dlg.Controls.Find('cancelSensorStart',$true)[0]
        $feedback=$dlg.Controls.Find('sensorStartFeedback',$true)[0]
        $timer.Stop()
        if ($script:action -in @('cancel','0','clear')) {
            $expectedMinutes = if ($script:action -eq 'clear') { '0' } else { '36' }
            Check ($duration.Text -eq $expectedMinutes -and [Math]::Abs(($when.Value-$script:activation).TotalSeconds) -lt 1.1) 'Did not preserve active marker for corrections'
        } else {
            Check ($duration.Text -eq '25' -and [Math]::Abs(($when.Value-[DateTime]::Now).TotalMinutes) -lt 1) 'New sensor did not start at the current time with configured minutes'
        }
        if ($script:action -eq 'invalid') {
            $when.Value=[DateTime]::Now.AddHours(1);$save.PerformClick()
            Check (-not (Test-Path -LiteralPath $file) -and $feedback.Text -eq (Get-UlanziText -Key 'Warmup.InvalidTime')) 'Future time was accepted'
            $when.Value=[DateTime]::Now.AddMinutes(-12);$duration.Text='1441';$save.PerformClick()
            Check (-not (Test-Path -LiteralPath $file) -and $feedback.Text -eq (Get-UlanziText -Key 'Warmup.InvalidDuration')) 'Out-of-range minutes were accepted'
            $cancel.PerformClick()
        } elseif ($script:action -eq 'clear') {
            $remove=$dlg.Controls.Find('clearSensorStart',$true)[0]
            Check $remove.Enabled 'Missing clear action for a stored marker'
            $remove.PerformClick()
        } elseif ($script:action -in @('cancel','expired')) {
            $when.Value=[DateTime]::Now.AddHours(-3);$duration.Text='3';$cancel.PerformClick()
        } else {
            $when.Value=$script:activation
            $duration.Text=$script:action
            $save.PerformClick()
            Check ($dlg.DialogResult -eq [Windows.Forms.DialogResult]::OK) ('Save failed: '+$feedback.Text)
        }
    } catch { [Console]::Error.WriteLine($_.Exception.Message); [Environment]::Exit(70) }
})
try {
    $p.Form.StartPosition='Manual';$p.Form.Location=[Drawing.Point]::new(-30000,-30000);$p.Form.Opacity=0;$p.Form.ShowInTaskbar=$false
    $p.Form.Show()
    $due=[DateTime]::UtcNow.AddSeconds(8)
    $nav=$p.Form.Controls.Find('nav-display',$true)[0]
    do { [Windows.Forms.Application]::DoEvents();Start-Sleep -Milliseconds 20 } until ($nav.Enabled -or [DateTime]::UtcNow -gt $due)
    & $p.Refresh
    $controls=@(AllControls $p.Form)
    $orange=@($controls | Where-Object { $_.Text -eq 'WARM-UP ~2 min' -and $_.ForeColor.ToArgb() -eq [Drawing.Color]::DarkOrange.ToArgb() })
    Check ($orange.Count -gt 0) 'Panel has no orange waiting indicator'
    Check ($controls.Text -contains (Get-UlanziText -Key 'Precisa de atencao')) 'Panel concealed device failure'
    Check ($controls.Text -notcontains 'previous mg/dL') 'Leaked previous numeric state'
    $inspect=[Windows.Forms.Timer]::new();$inspect.Interval=80
    $inspect.add_Tick({
        $diagnostics=[Windows.Forms.Application]::OpenForms|Where-Object {$_ -ne $p.Form}|Select-Object -First 1
        if ($null -eq $diagnostics) {return}
        $diagnostics.Opacity=0
        $labels=@(AllControls $diagnostics|Where-Object {$_ -is [Windows.Forms.Label]})
        $script:warmCheck=@($labels|Where-Object {$_.Text -like '*Estimated time remaining*' -and $_.ForeColor.ToArgb() -eq [Drawing.Color]::DarkOrange.ToArgb()}).Count -gt 0
        $inspect.Stop();$diagnostics.Close()
    })
    try {
        $inspect.Start()
        Show-UlanziDiagnosticsDialog -Owner $p.Form -ProjectRoot $Fixture -ReadStatus {$script:sample} -BridgeHealth {@{Responsive=$true;Text='ready'}} -BridgeRunning {$true} -SendCommand $noop
        Check $script:warmCheck 'Diagnostics did not present warm-up in orange'
    } finally { $inspect.Dispose() }
    $sample.kind='in-range';$sample.status='active';$sample.healthStatus='active';$sample.text='115 -'
    $sample.reading.timestamp=$now.ToString('o');$sample.reading.expiresAt=$now.AddMinutes(8).ToString('o');$sample.tc001.state='confirmed'
    & $p.Refresh
    $newLabels=@(AllControls $p.Form|Where-Object {$_ -is [Windows.Forms.Label]})
    Check ($newLabels.Text -contains '115 - mg/dL' -and $newLabels.Text -notcontains 'WARM-UP ~2 min') 'First valid reading did not replace warm-up'
    $nav.PerformClick()
    $button=$p.Form.Controls.Find('recordSensorStart',$true)[0]
    do { [Windows.Forms.Application]::DoEvents();Start-Sleep -Milliseconds 20 } until (($button.Visible -and $button.Enabled) -or [DateTime]::UtcNow -gt $due)
    Check ($button.Visible -and $button.Enabled) 'Record button is not reachable'
    $settingsButton=AllControls $p.Form|Where-Object {$_ -is [Windows.Forms.Button] -and $_.Text -eq (Get-UlanziText -Key 'Configurar tela e sensor')}|Select-Object -First 1
    $inspectTab=[Windows.Forms.Timer]::new();$inspectTab.Interval=80
    $inspectTab.add_Tick({
        $settings=[Windows.Forms.Application]::OpenForms|Where-Object {$_ -ne $p.Form}|Select-Object -First 1
        if($null -eq $settings){return}
        $settings.Opacity=0
        $tabs=AllControls $settings|Where-Object {$_ -is [Windows.Forms.TabControl]}|Select-Object -First 1
        if($null -ne $tabs) {
            $script:visibleWarmup=$tabs.SelectedTab.Name -eq 'displayTab' -and $tabs.SelectedTab.Controls.Find('sensorWarmupControl',$true)[0].Visible
        }
        $inspectTab.Stop();$settings.CancelButton.PerformClick()
    })
    $script:visibleWarmup=$false
    try {$inspectTab.Start();$settingsButton.PerformClick()} finally {$inspectTab.Dispose()}
    Check ($script:visibleWarmup -and $configureItem.Tag -eq 'alerts') 'Display button did not open the settings on the visible sensor preference'
    $script:sample.source.simulated=$true
    $button.PerformClick()
    Check (-not (Test-Path -LiteralPath $file)) 'Mock source changed a manual marker'
    $script:sample.source.simulated=$false
    $statusPath=Join-Path $Fixture 'old-status.json';$script:bridgeInstanceId='current-worker';$script:lastRuntimeStatusFileStamp='';$script:lastRuntimeStatus=$null
    $old=@{version=2;bridge=@{instanceId='previous-worker'};source=@{mode='json';simulated=$false}}
    [IO.File]::WriteAllText($statusPath,($old|ConvertTo-Json -Depth 4))
    $script:readDisk=$true
    $button.PerformClick()
    Check (-not (Test-Path -LiteralPath $file)) 'Stale instance overrode configured demo source'
    $script:readDisk=$false
    $script:activation=[DateTime]::Now.AddMinutes(-15)
    foreach($script:action in 'invalid','36','cancel','0','clear') {
        $timer.Start();$button.PerformClick();$timer.Stop()
        if ($action -eq 'invalid') { Check (-not (Test-Path -LiteralPath $file)) 'Invalid/cancelled form saved a marker';continue }
        if ($action -eq 'clear') { Check (-not (Test-Path -LiteralPath $file)) 'Confirmed clear did not remove the marker';continue }
        $marker=Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
        $recorded=[DateTimeOffset]::Parse($marker.startedAt)
        Check ([Math]::Abs(($recorded.UtcDateTime-$activation.ToUniversalTime()).TotalSeconds) -lt 1.1) 'Wrong local-to-UTC conversion'
        if ($action -eq '0') { Check ($null -eq $marker.warmupMinutes) 'Unknown estimate became a duration' }
        else { Check ($marker.warmupMinutes -eq 36) 'Saved duration changed' }
    }
    $oldTime=[DateTime]::UtcNow.AddDays(-2).ToString('o')
    & node (Join-Path $Fixture 'src/manual-sensor-start.mjs') set $Fixture $oldTime 5
    $script:action='expired';$timer.Start();$button.PerformClick();$timer.Stop()
    Check ((Get-Content -Raw -LiteralPath $file|ConvertFrom-Json).warmupMinutes -eq 5) 'Opening a new sensor changed an expired marker'
} finally { $timer.Dispose(); & $p.Dispose }
'OK'
`;
  const path = join(fixture, "test-ui.ps1");
  await writeFile(path, "\uFEFF" + harness);
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", path, root, fixture], {
    windowsHide: true, timeout: 25_000, encoding: "utf8",
  });
  assert.equal(output.trim(), "OK");
});
