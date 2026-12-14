[CmdletBinding()]
param(
    [switch]$Console,
    [switch]$FromTray
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $projectRoot ".env"
$secretsPath = Join-Path $projectRoot ".secrets"
$vaultPath = Join-Path $secretsPath "vault.json"

# Only read these non-secret preferences; never print or import the environment document.
$initialDisplayUnits = "mgdl"
$initialSensorLifetimeDays = [decimal]0
$sensorLifetimePreferences = @{}
if (Test-Path -LiteralPath $envPath) {
    foreach ($line in [IO.File]::ReadAllLines($envPath)) {
        if ($line -match '^\s*DISPLAY_UNITS\s*=\s*["'']?(mgdl|mmol)["'']?\s*(?:#.*)?$') {
            $initialDisplayUnits = $Matches[1].ToLowerInvariant()
        }
        # Read the historical key only as a fallback for an existing installation.
        if ($line -match '^\s*(SENSOR_LIFETIME_DAYS|LIBRE_SENSOR_LIFETIME_DAYS)\s*=(.*)$') {
            $preferenceKey = $Matches[1]
            $rawDuration = $Matches[2].Split('#')[0].Trim().Trim('"').Trim("'")
            if ([string]::IsNullOrWhiteSpace($rawDuration)) {
                $sensorLifetimePreferences.Remove($preferenceKey)
            } else {
                $parsedDuration = [decimal]0
                $validDuration = [decimal]::TryParse($rawDuration, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsedDuration)
                $sensorLifetimePreferences[$preferenceKey] = if ($validDuration -and $parsedDuration -ge 0 -and $parsedDuration -le 365) { $parsedDuration } else { [decimal]0 }
            }
        }
    }
}
foreach ($key in @("SENSOR_LIFETIME_DAYS", "LIBRE_SENSOR_LIFETIME_DAYS")) {
    if ($sensorLifetimePreferences.ContainsKey($key)) {
        if ($sensorLifetimePreferences[$key] -ge 0 -and $sensorLifetimePreferences[$key] -le 365) { $initialSensorLifetimeDays = $sensorLifetimePreferences[$key] }
        break
    }
}

function Read-WithDefault {
    param(
        [Parameter(Mandatory = $true)][string]$Prompt,
        [Parameter(Mandatory = $true)][string]$Default,
        [string]$Setting
    )
    if ($Setting -and $null -ne $setupStart.values) {
        $Default = [Convert]::ToString($setupStart.values.$Setting, [Globalization.CultureInfo]::InvariantCulture)
    }
    $answer = Read-Host "$Prompt [$Default]"
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return $answer.Trim()
}

function Read-YesNoBoolean {
    param(
        [Parameter(Mandatory = $true)][string]$Prompt,
        [Parameter(Mandatory = $true)][string]$Default,
        [string]$Setting
    )
    if ($Setting -and $null -ne $setupStart.values) {
        $Default = if ($setupStart.values.$Setting) { "sim" } else { "nao" }
    }
    $displayDefault = if ((Get-UlanziLanguage) -eq "en") { if ($Default -eq "sim") { "yes" } else { "no" } } else { $Default }
    $answer = (Read-WithDefault -Prompt $Prompt -Default $displayDefault).ToLowerInvariant()
    if ($answer -notin @("sim", "nao", "yes", "no")) { throw (Get-UlanziText -Key 'Resposta invalida. Use sim ou nao.') }
    if ($answer -in @("sim", "yes")) { return "true" }
    return "false"
}

function ConvertTo-EnvLiteral {
    param([AllowEmptyString()][string]$Value)
    $escaped = $Value.Replace("\", "\\").Replace('"', '\"')
    return '"' + $escaped + '"'
}

function ConvertTo-ProtectedValue {
    param([Security.SecureString]$Secret)
    if ($null -eq $Secret -or $Secret.Length -eq 0) { return $null }
    return ($Secret | ConvertFrom-SecureString)
}

function Commit-StagedFile {
    param(
        [Parameter(Mandatory = $true)][string]$StagedPath,
        [Parameter(Mandatory = $true)][string]$TargetPath,
        [Parameter(Mandatory = $true)][string]$BackupPath
    )
    if (Test-Path -LiteralPath $TargetPath) {
        if (Test-Path -LiteralPath $BackupPath) { Remove-Item -LiteralPath $BackupPath -Force }
        [IO.File]::Replace($StagedPath, $TargetPath, $BackupPath, $true)
    } else {
        [IO.File]::Move($StagedPath, $TargetPath)
    }
}

function Restore-PreviousFile {
    param(
        [Parameter(Mandatory = $true)][string]$TargetPath,
        [Parameter(Mandatory = $true)][string]$BackupPath,
        [Parameter(Mandatory = $true)][bool]$HadOriginal,
        [Parameter(Mandatory = $true)][bool]$CommitStarted
    )
    if (-not $CommitStarted) { return }
    if ($HadOriginal -and (Test-Path -LiteralPath $BackupPath)) {
        if (Test-Path -LiteralPath $TargetPath) { Remove-Item -LiteralPath $TargetPath -Force }
        Move-Item -LiteralPath $BackupPath -Destination $TargetPath
    } elseif (-not $HadOriginal -and (Test-Path -LiteralPath $TargetPath)) {
        Remove-Item -LiteralPath $TargetPath -Force
    }
}

function Acquire-ConfigWriteFileLock {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $false)][ValidateRange(1, 3600)][int]$StaleAfterSeconds = 120
    )

    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        $stream = $null
        $created = $false
        try {
            $stream = [IO.File]::Open(
                $Path,
                [IO.FileMode]::CreateNew,
                [IO.FileAccess]::Write,
                [IO.FileShare]::None
            )
            $created = $true
            $token = [Guid]::NewGuid().ToString("D")
            $metadata = [ordered]@{
                pid = $PID
                createdAt = [DateTime]::UtcNow.ToString("o", [Globalization.CultureInfo]::InvariantCulture)
                token = $token
            } | ConvertTo-Json -Compress
            $bytes = [Text.UTF8Encoding]::new($false).GetBytes($metadata)
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
            $stream.Dispose()
            $stream = $null
            return [pscustomobject]@{ Path = $Path; Token = $token }
        } catch {
            if ($null -ne $stream) { $stream.Dispose() }
            if ($created) {
                Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
                throw
            }

            if (-not (Test-Path -LiteralPath $Path)) { throw }
            $stale = $false
            try {
                $lockItem = Get-Item -LiteralPath $Path -Force
                $stale = ([DateTime]::UtcNow - $lockItem.LastWriteTimeUtc).TotalSeconds -gt $StaleAfterSeconds
            } catch {
                throw (Get-UlanziText -Key 'Nao foi possivel verificar a trava compartilhada da configuracao.')
            }
            if ($attempt -eq 0 -and $stale) {
                Remove-Item -LiteralPath $Path -Force
                continue
            }
            throw (Get-UlanziText -Key 'Outro salvamento ou restauracao de configuracao esta em andamento; tente novamente em alguns segundos.')
        }
    }

    throw (Get-UlanziText -Key 'Nao foi possivel reservar o arquivo de configuracao.')
}

function Release-ConfigWriteFileLock {
    param([Parameter(Mandatory = $false)][AllowNull()][object]$Lock)

    if ($null -eq $Lock) { return }
    $lockPath = [string]$Lock.Path
    try {
        if (-not (Test-Path -LiteralPath $lockPath)) { return }
        $metadata = Get-Content -Raw -LiteralPath $lockPath | ConvertFrom-Json
        if ([string]$metadata.token -ceq [string]$Lock.Token) {
            Remove-Item -LiteralPath $lockPath -Force
        }
    } catch {
        Write-Warning (Get-UlanziText -Key 'A trava temporaria da configuracao sera removida automaticamente se ficar obsoleta.')
    }
}

. (Join-Path $PSScriptRoot "ui-language.ps1")
[void](Initialize-UlanziLanguage -EnvPath $envPath)
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
# Keep the historical mutex so old and new versions cannot configure simultaneously.
$configMutex = [Threading.Mutex]::new($false, "Local\UlanziLibreConfig-$currentSid")
$ownsConfigMutex = $false
try {
    $ownsConfigMutex = $configMutex.WaitOne(0, $false)
} catch [Threading.AbandonedMutexException] {
    $ownsConfigMutex = $true
}
if (-not $ownsConfigMutex) {
    throw (Get-UlanziText -Key 'Outra janela ou assistente de configuracao ja esta em uso.')
}

$useGraphicalWizard = -not $Console
$node = Get-Command node -ErrorAction Stop
$setupCli = Join-Path $projectRoot "src\setup-config-cli.mjs"
$setupStart = & $node.Source $setupCli read $projectRoot | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $null -eq $setupStart) {
    throw (Get-UlanziText -Key 'A configuracao informada e invalida; os arquivos anteriores foram preservados.')
}
$wizardSettings = $null
if ($useGraphicalWizard) {
    if (-not [Environment]::UserInteractive) {
        if ($ownsConfigMutex) { $configMutex.ReleaseMutex() }
        $configMutex.Dispose()
        throw (Get-UlanziText -Key 'O assistente visual precisa de uma sessao interativa do Windows. Use -Console somente se quiser configurar pelo terminal.')
    }

    try {
        . (Join-Path $PSScriptRoot "ui-theme.ps1")
        [void](Initialize-UlanziWindowsIdentity -ApplicationId "UlanziLibre.Bridge")
        . (Join-Path $PSScriptRoot "primeira-configuracao-ui.ps1")
        if (-not (Show-UlanziLanguagePicker)) {
            if ($ownsConfigMutex) { $configMutex.ReleaseMutex() }
            $configMutex.Dispose()
            exit 0
        }
        $wizardSettings = Show-UlanziFirstRunWizard -HasExistingConfiguration:(Test-Path -LiteralPath $envPath) -InitialDisplayUnits $initialDisplayUnits -InitialSensorLifetimeDays $initialSensorLifetimeDays -InitialSettings $setupStart.values
    } catch {
        try {
            Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
            [void][Windows.Forms.MessageBox]::Show(
                (Get-UlanziText -Key 'Wizard.OpenFailed'),
                "Ulanzi Glucose",
                [Windows.Forms.MessageBoxButtons]::OK,
                [Windows.Forms.MessageBoxIcon]::Error
            )
        } catch {
            # A falha original sera devolvida ao iniciador; nunca aguardamos
            # perguntas de console numa janela iniciada de forma oculta.
        }
        if ($ownsConfigMutex) { $configMutex.ReleaseMutex() }
        $configMutex.Dispose()
        throw (Get-UlanziText -Key 'Nao foi possivel abrir o assistente visual de configuracao.')
    }
}

if ($useGraphicalWizard) {
    if ($null -eq $wizardSettings) {
        Write-Host (Get-UlanziText -Key 'Configuracao preservada; nenhuma alteracao foi feita.')
        if ($ownsConfigMutex) { $configMutex.ReleaseMutex() }
        $configMutex.Dispose()
        exit 0
    }
    $awtrixHost = $wizardSettings.AwtrixHost
    $awtrixUser = $wizardSettings.AwtrixUser
    $awtrixPassword = $wizardSettings.AwtrixPassword
    $source = $wizardSettings.Source
    $nightscoutUrl = $wizardSettings.NightscoutUrl
    $nightscoutToken = $wizardSettings.NightscoutToken
    $nightscoutApiSecret = $wizardSettings.NightscoutApiSecret
    $jsonSourceUrl = $wizardSettings.JsonSourceUrl
    $jsonToken = $wizardSettings.JsonToken
    $lowThreshold = $wizardSettings.LowThreshold
    $highThreshold = $wizardSettings.HighThreshold
    $displayUnits = $wizardSettings.DisplayUnits
    $staleMinutes = $wizardSettings.StaleMinutes
    $sensorLifetimeDays = $wizardSettings.SensorLifetimeDays
    $alarmEnabled = $wizardSettings.AlarmEnabled
    $upSlightThreshold = $wizardSettings.UpSlightThreshold
    $downThreshold = $wizardSettings.DownThreshold
    $doubleUpEnabled = $wizardSettings.DoubleUpEnabled
    $noDataEnabled = $wizardSettings.NoDataEnabled
    $alarmHysteresis = $wizardSettings.AlarmHysteresis
    $alarmCooldown = $wizardSettings.AlarmCooldown
    $alarmOnStartupExtreme = $wizardSettings.AlarmOnStartupExtreme
    $alarmOnRecoveryExtreme = $wizardSettings.AlarmOnRecoveryExtreme
    $alarmMaxDeliveryAttempts = $wizardSettings.AlarmMaxDeliveryAttempts
    $alarmDeliveryRetrySeconds = $wizardSettings.AlarmDeliveryRetrySeconds
} else {
    $selectedLanguage = Read-WithDefault -Prompt "Language / Idioma (en, pt-BR)" -Default (Get-UlanziLanguage)
    [void](Set-UlanziLanguage -Language $selectedLanguage)
    if (Test-Path -LiteralPath $envPath) {
        $replace = Read-Host (Get-UlanziText -Key 'Ja existe um arquivo .env. Substituir? (digite SIM para confirmar)')
        if ($replace -cne $(if ((Get-UlanziLanguage) -eq "pt-BR") { "SIM" } else { "YES" })) {
            Write-Host (Get-UlanziText -Key 'Configuracao preservada; nenhuma alteracao foi feita.')
            exit 0
        }
    }

    Write-Host ""
    Write-Host (Get-UlanziText -Key 'Configuracao do Ulanzi Glucose Bridge')
    Write-Host (Get-UlanziText -Key 'As senhas serao protegidas pelo DPAPI do Windows e so este usuario podera abri-las.')
    Write-Host ""

    $awtrixHost = Read-WithDefault -Prompt (Get-UlanziText -Key 'IP ou hostname do TC001 com AWTRIX') -Default "http://awtrix-ng.local"
    $awtrixUser = Read-Host (Get-UlanziText -Key 'Usuario HTTP do AWTRIX (Enter se a autenticacao estiver desativada)')
    $awtrixPassword = $null
    if (-not [string]::IsNullOrWhiteSpace($awtrixUser)) {
        $awtrixPassword = Read-Host (Get-UlanziText -Key 'Senha HTTP do AWTRIX') -AsSecureString
    }

    Write-Host ""
    Write-Host (Get-UlanziText -Key 'Fontes disponiveis:')
    Write-Host (Get-UlanziText -Key '  nightscout - uma instancia Nightscout que voce ja controla')
    Write-Host (Get-UlanziText -Key '  json        - um endpoint local/autorizado no formato documentado')
    Write-Host (Get-UlanziText -Key '  mock        - leitura simulada para testar o display')
    $source = (Read-WithDefault -Prompt (Get-UlanziText -Key 'Fonte') -Default "nightscout").ToLowerInvariant()
    if ($source -notin @("nightscout", "json", "mock")) {
        throw (Get-UlanziText -Key 'Fonte invalida. Use nightscout, json ou mock.')
    }

    $nightscoutUrl = ""
    $jsonSourceUrl = ""
    $nightscoutToken = $null
    $nightscoutApiSecret = $null
    $jsonToken = $null
    if ($source -eq "nightscout") {
        $nightscoutUrl = Read-Host (Get-UlanziText -Key 'URL HTTPS final do Nightscout (ex.: https://meu-nightscout.example)')
        if ([string]::IsNullOrWhiteSpace($nightscoutUrl)) { throw (Get-UlanziText -Key 'A URL do Nightscout e obrigatoria.') }
        $nightscoutAuth = (Read-WithDefault -Prompt (Get-UlanziText -Key 'Autenticacao Nightscout (token, api-secret ou public)') -Default "token").ToLowerInvariant()
        if ($nightscoutAuth -eq "token") {
            $nightscoutToken = Read-Host (Get-UlanziText -Key 'Access token criado no Nightscout Admin Tools') -AsSecureString
            if ($nightscoutToken.Length -eq 0) { throw (Get-UlanziText -Key 'O access token e obrigatorio para este modo.') }
        } elseif ($nightscoutAuth -eq "api-secret") {
            $nightscoutApiSecret = Read-Host (Get-UlanziText -Key 'API_SECRET do Nightscout') -AsSecureString
            if ($nightscoutApiSecret.Length -eq 0) { throw (Get-UlanziText -Key 'O API_SECRET e obrigatorio para este modo.') }
        } elseif ($nightscoutAuth -ne "public") {
            throw (Get-UlanziText -Key 'Autenticacao invalida. Use token, api-secret ou public.')
        }
    } elseif ($source -eq "json") {
        $jsonSourceUrl = Read-Host (Get-UlanziText -Key 'URL HTTPS final do endpoint JSON autorizado (http somente em localhost)')
        if ([string]::IsNullOrWhiteSpace($jsonSourceUrl)) { throw (Get-UlanziText -Key 'A URL JSON e obrigatoria.') }
        $jsonToken = Read-Host (Get-UlanziText -Key 'Bearer token do endpoint JSON (Enter se nao houver)') -AsSecureString
    }

    Write-Host ""
    Write-Host (Get-UlanziText -Key 'Os proximos limites controlam as cores do visor; nao sao recomendacoes de tratamento.')
    Write-Host (Get-UlanziText -Key 'Os limites sonoros comecam iguais e poderao ser ajustados separadamente depois.')
    $displayUnits = (Read-WithDefault -Prompt (Get-UlanziText -Key 'Unidade das leituras (mgdl ou mmol)') -Default $initialDisplayUnits).ToLowerInvariant()
    if ($displayUnits -notin @("mgdl", "mmol")) { throw (Get-UlanziText -Key 'Unidade invalida. Use mgdl ou mmol.') }
    Write-Host (Get-UlanziText -Key 'A unidade escolhida altera as leituras. Todos os limites abaixo continuam em mg/dL.')
    $lowThreshold = Read-WithDefault -Prompt (Get-UlanziText -Key 'Abaixo de qual valor usar a cor de glicemia baixa (mg/dL)') -Default "70" -Setting "LOW_THRESHOLD_MGDL"
    $highThreshold = Read-WithDefault -Prompt (Get-UlanziText -Key 'Acima de qual valor usar a cor de glicemia alta (mg/dL)') -Default "180" -Setting "HIGH_THRESHOLD_MGDL"
    $staleMinutes = Read-WithDefault -Prompt (Get-UlanziText -Key 'Depois de quantos minutos considerar o dado antigo') -Default "15" -Setting "STALE_AFTER_MINUTES"
    $sensorLifetimeDays = Read-WithDefault -Prompt (Get-UlanziText -Key 'Estimativa de duracao em dias (0 desativa; ponto decimal, ex. 10.5)') -Default ($initialSensorLifetimeDays.ToString([Globalization.CultureInfo]::InvariantCulture))
    if ($source -eq "mock" -or $env:GLUCOSE_SOURCE -eq "mock") {
        Write-Host (Get-UlanziText -Key 'Demo.AlarmPreferences')
    } else {
        Write-Host (Get-UlanziText -Key 'As regras sonoras a seguir ficam pre-selecionadas, mas so terao efeito depois de ativar o alarme geral.')
    }
    $alarmEnabled = Read-YesNoBoolean -Prompt (Get-UlanziText -Key 'Ativar alarmes sonoros (sim/nao)') -Default "nao" -Setting "GLUCOSE_ALARM_ENABLED"
    $upSlightThreshold = Read-WithDefault -Prompt (Get-UlanziText -Key 'Acima de qual valor alertar seta diagonal para cima (mg/dL)') -Default "140" -Setting "GLUCOSE_ALARM_UP_SLIGHT_THRESHOLD_MGDL"
    $downThreshold = Read-WithDefault -Prompt (Get-UlanziText -Key 'Abaixo de qual valor alertar seta para baixo ou diagonal para baixo (mg/dL)') -Default "90" -Setting "GLUCOSE_ALARM_DOWN_THRESHOLD_MGDL"
    $doubleUpEnabled = Read-YesNoBoolean -Prompt (Get-UlanziText -Key 'Alertar seta dupla para cima (sim/nao)') -Default "sim" -Setting "GLUCOSE_ALARM_DOUBLE_UP_ENABLED"
    $noDataEnabled = Read-YesNoBoolean -Prompt (Get-UlanziText -Key 'Alertar quando a leitura ficar SEM DADO (sim/nao)') -Default "sim" -Setting "GLUCOSE_ALARM_NO_DATA_ENABLED"
    $alarmHysteresis = Read-WithDefault -Prompt (Get-UlanziText -Key 'Histerese para rearmar alarmes por valor (mg/dL)') -Default "5" -Setting "GLUCOSE_ALARM_HYSTERESIS_MGDL"
    $alarmCooldown = Read-WithDefault -Prompt (Get-UlanziText -Key 'Intervalo minimo para rearmar o mesmo alarme (minutos)') -Default "5" -Setting "GLUCOSE_ALARM_COOLDOWN_MINUTES"
    $alarmOnStartupExtreme = Read-YesNoBoolean -Prompt (Get-UlanziText -Key 'Alertar baixa ou alta ja na primeira leitura (sim/nao)') -Default "sim" -Setting "GLUCOSE_ALARM_ON_STARTUP_EXTREME"
    $alarmOnRecoveryExtreme = Read-YesNoBoolean -Prompt (Get-UlanziText -Key 'Alertar baixa ou alta ao recuperar de SEM DADO (sim/nao)') -Default "sim" -Setting "GLUCOSE_ALARM_ON_RECOVERY_EXTREME"
    $alarmMaxDeliveryAttempts = Read-WithDefault -Prompt (Get-UlanziText -Key 'Maximo de tentativas para entregar cada alarme') -Default "3" -Setting "GLUCOSE_ALARM_MAX_DELIVERY_ATTEMPTS"
    $alarmDeliveryRetrySeconds = Read-WithDefault -Prompt (Get-UlanziText -Key 'Segundos entre tentativas de entrega do alarme') -Default "30" -Setting "GLUCOSE_ALARM_DELIVERY_RETRY_SECONDS"
}

$generation = [Guid]::NewGuid().ToString("D")
$lines = @(
    "# Gerado por configurar.cmd em $([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss'))",
    "CONFIG_SCHEMA_VERSION=1",
    "APP_LANGUAGE=$(Get-UlanziLanguage)",
    "CONFIG_GENERATION=$generation",
    "GLUCOSE_SOURCE=$source",
    "AWTRIX_HOST=$(ConvertTo-EnvLiteral $awtrixHost)",
    "AWTRIX_API=auto",
    "AWTRIX_APP_NAME=glicemia",
    "AWTRIX_USERNAME=$(ConvertTo-EnvLiteral $awtrixUser)",
    "AWTRIX_ACTIVATE_ON_UPDATE=true",
    "DISPLAY_DURATION_SECONDS=10",
    "POLL_INTERVAL_SECONDS=60",
    "STALE_AFTER_MINUTES=$staleMinutes",
    "SENSOR_LIFETIME_DAYS=$sensorLifetimeDays",
    "SENSOR_WARMUP_MINUTES=0",
    "LOW_THRESHOLD_MGDL=$lowThreshold",
    "HIGH_THRESHOLD_MGDL=$highThreshold",
    "DISPLAY_UNITS=$displayUnits",
    "GLUCOSE_ALARM_ENABLED=$alarmEnabled",
    "GLUCOSE_ALARM_SOUND_PROFILE=normal",
    "GLUCOSE_ALARM_LOW_THRESHOLD_MGDL=$lowThreshold",
    "GLUCOSE_ALARM_HIGH_THRESHOLD_MGDL=$highThreshold",
    "GLUCOSE_ALARM_UP_SLIGHT_THRESHOLD_MGDL=$upSlightThreshold",
    "GLUCOSE_ALARM_DOWN_THRESHOLD_MGDL=$downThreshold",
    "GLUCOSE_ALARM_DOUBLE_UP_ENABLED=$doubleUpEnabled",
    "GLUCOSE_ALARM_NO_DATA_ENABLED=$noDataEnabled",
    "GLUCOSE_ALARM_HYSTERESIS_MGDL=$alarmHysteresis",
    "GLUCOSE_ALARM_COOLDOWN_MINUTES=$alarmCooldown",
    "GLUCOSE_ALARM_ON_STARTUP_EXTREME=$alarmOnStartupExtreme",
    "GLUCOSE_ALARM_ON_RECOVERY_EXTREME=$alarmOnRecoveryExtreme",
    "GLUCOSE_ALARM_MAX_DELIVERY_ATTEMPTS=$alarmMaxDeliveryAttempts",
    "GLUCOSE_ALARM_DELIVERY_RETRY_SECONDS=$alarmDeliveryRetrySeconds",
    "WINDOWS_FALLBACK_ALERT_ENABLED=false",
    "WINDOWS_STATUS_NOTIFICATION_DELAY_MINUTES=2",
    "NIGHTSCOUT_URL=$(ConvertTo-EnvLiteral $nightscoutUrl)",
    "JSON_SOURCE_URL=$(ConvertTo-EnvLiteral $jsonSourceUrl)",
    "MOCK_GLUCOSE_MGDL=112",
    "MOCK_TREND=flat",
    "MOCK_AGE_MINUTES=0",
    "REQUEST_TIMEOUT_SECONDS=10",
    "LOG_LEVEL=info",
    "UPDATE_MANIFEST_URL=",
    "UPDATE_CHANNEL=stable",
    "UPDATE_EXPECTED_PUBLISHER="
)

if (-not (Test-Path -LiteralPath $secretsPath)) {
    New-Item -ItemType Directory -Path $secretsPath | Out-Null
}
$envStagedPath = Join-Path $projectRoot ".env.new"
$vaultStagedPath = Join-Path $secretsPath "vault.json.new"
$envBackupPath = Join-Path $projectRoot ".env.backup"
$vaultBackupPath = Join-Path $secretsPath "vault.json.backup"
$envHadOriginal = $false
$vaultHadOriginal = $false
$envCommitStarted = $false
$vaultCommitStarted = $false
$configWriteLock = $null
$configWriteLockPath = Join-Path $projectRoot ".env.ui-write.lock"

try {
    # O editor visual e a restauracao de snapshots usam esta mesma trava.
    # Ela e adquirida somente durante a validacao e o commit, nunca enquanto
    # o usuario ainda esta preenchendo o assistente.
    $configWriteLock = Acquire-ConfigWriteFileLock -Path $configWriteLockPath -StaleAfterSeconds 120
    $envHadOriginal = Test-Path -LiteralPath $envPath
    $vaultHadOriginal = Test-Path -LiteralPath $vaultPath
    [IO.File]::WriteAllLines($envStagedPath, $lines, [Text.UTF8Encoding]::new($false))

    $protectedSecrets = [ordered]@{}
    $protectedAwtrixPassword = ConvertTo-ProtectedValue $awtrixPassword
    $protectedNightscoutToken = ConvertTo-ProtectedValue $nightscoutToken
    $protectedNightscoutApiSecret = ConvertTo-ProtectedValue $nightscoutApiSecret
    $protectedJsonToken = ConvertTo-ProtectedValue $jsonToken
    if ($null -ne $protectedAwtrixPassword) { $protectedSecrets.AWTRIX_PASSWORD = $protectedAwtrixPassword }
    if ($null -ne $protectedNightscoutToken) { $protectedSecrets.NIGHTSCOUT_TOKEN = $protectedNightscoutToken }
    if ($null -ne $protectedNightscoutApiSecret) { $protectedSecrets.NIGHTSCOUT_API_SECRET = $protectedNightscoutApiSecret }
    if ($null -ne $protectedJsonToken) { $protectedSecrets.JSON_SOURCE_TOKEN = $protectedJsonToken }

    $vault = [ordered]@{
        generation = $generation
        secrets = $protectedSecrets
    }
    $vaultJson = $vault | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText($vaultStagedPath, $vaultJson, [Text.UTF8Encoding]::new($false))
    $setupMode = if ($Console) { "console" } else { "graphical" }
    & $node.Source $setupCli prepare $projectRoot $setupStart.revision $setupMode
    if ($LASTEXITCODE -ne 0) {
        throw (Get-UlanziText -Key 'A configuracao informada e invalida; os arquivos anteriores foram preservados.')
    }

    # Commit complete staged files. The shared generation makes a partial commit
    # fail closed in iniciar.ps1 instead of mixing old and new credentials.
    $vaultCommitStarted = $true
    Commit-StagedFile -StagedPath $vaultStagedPath -TargetPath $vaultPath -BackupPath $vaultBackupPath
    $envCommitStarted = $true
    Commit-StagedFile -StagedPath $envStagedPath -TargetPath $envPath -BackupPath $envBackupPath

    foreach ($legacySecret in @("awtrix-password.dpapi", "nightscout-token.dpapi", "nightscout-api-secret.dpapi", "json-token.dpapi")) {
        $legacyPath = Join-Path $secretsPath $legacySecret
        if (Test-Path -LiteralPath $legacyPath) { Remove-Item -LiteralPath $legacyPath -Force }
    }
} catch {
    Restore-PreviousFile -TargetPath $envPath -BackupPath $envBackupPath -HadOriginal $envHadOriginal -CommitStarted $envCommitStarted
    Restore-PreviousFile -TargetPath $vaultPath -BackupPath $vaultBackupPath -HadOriginal $vaultHadOriginal -CommitStarted $vaultCommitStarted
    throw
} finally {
    if ($null -ne $configWriteLock) {
        try {
            foreach ($temporaryPath in @($envStagedPath, $vaultStagedPath, $envBackupPath, $vaultBackupPath)) {
                if (Test-Path -LiteralPath $temporaryPath) { Remove-Item -LiteralPath $temporaryPath -Force }
            }
        } finally { Release-ConfigWriteFileLock -Lock $configWriteLock }
    }
}

Write-Host ""
Write-Host (Get-UlanziText -Key 'Configuracao salva em {0}' -Arguments @(($envPath)))
Write-Host (Get-UlanziText -Key 'Teste sem enviar ao relogio: iniciar.cmd --once --dry-run')
Write-Host (Get-UlanziText -Key 'Teste do display com 112 mg/dL simulado: iniciar.cmd --source=mock --once')

if ($ownsConfigMutex) { $configMutex.ReleaseMutex() }
$configMutex.Dispose()
# Only the tray uses this exit code; cancel remains a successful no-op for direct callers.
if ($FromTray) { exit 10 }
