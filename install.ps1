param(
    [string[]]$Plugins = @('deveco-acp-provider', 'mcode-acp-provider', 'doubao-acp-provider', 'codebuddy-acp-provider', 'trae-acp-provider', 'grok-acp-provider', 'acp-quota-hub'),
    [string]$TargetDir = $(if ($env:ALMA_PLUGINS_DIR) { $env:ALMA_PLUGINS_DIR } else { Join-Path $env:USERPROFILE '.config\alma\plugins' }),
    [int]$AlmaPort = $(if ($env:ALMA_PORT) { [int]$env:ALMA_PORT } else { 23001 }),
    [switch]$SkipAlmaApi,
    [switch]$Sync,
    [switch]$KeepIndividualBars
)

$ErrorActionPreference = 'Stop'

# Support both array binding and comma-separated string input
$Plugins = @($Plugins | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($Plugins.Count -eq 0) {
    throw 'No plugins specified.'
}

$sourceRoot = [System.IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\', '/')
$targetRoot = [System.IO.Path]::GetFullPath($TargetDir).TrimEnd('\', '/')

# 1. Validate requested plugin folders exist with manifest.json
$manifests = @{}
foreach ($pluginName in $Plugins) {
    $srcDir = Join-Path $sourceRoot $pluginName
    $manifestPath = Join-Path $srcDir 'manifest.json'
    if (-not (Test-Path $srcDir -PathType Container) -or -not (Test-Path $manifestPath -PathType Leaf)) {
        throw "Plugin '$pluginName' not found or missing manifest.json at: $srcDir"
    }
    $manifests[$pluginName] = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
}

# 2. Copy plugin directories if not already running from TargetDir
if (-not (Test-Path $targetRoot -PathType Container)) {
    New-Item -ItemType Directory -Path $targetRoot -Force | Out-Null
}

if ($sourceRoot -ieq $targetRoot) {
    Write-Host "[INFO] Repository is already located in Alma plugins directory ($targetRoot); skipping copy."
} else {
    Write-Host "[INFO] Installing $($Plugins.Count) plugin(s) into: $targetRoot"
    foreach ($pluginName in $Plugins) {
        $srcDir = Join-Path $sourceRoot $pluginName
        $destDir = Join-Path $targetRoot $pluginName
        if (Test-Path $destDir) {
            Remove-Item -Path $destDir -Recurse -Force
        }
        Copy-Item -Path $srcDir -Destination $destDir -Recurse -Force
        Write-Host "  [OK] Copied $pluginName"
    }
}

if ($SkipAlmaApi) {
    Write-Host '[INFO] -SkipAlmaApi specified. Done copying files.'
    exit 0
}

# 3. Probe local Alma HTTP API
$base = "http://127.0.0.1:$AlmaPort"
try {
    $null = Invoke-RestMethod -Method Get -Uri "$base/api/plugins" -TimeoutSec 5
} catch {
    Write-Host "[WARN] Alma API is not reachable at $base. Plugin files are installed." -ForegroundColor Yellow
    Write-Host '[WARN] Start Alma and re-run .\install.ps1 (or enable plugins in Alma Settings -> Plugins).' -ForegroundColor Yellow
    exit 0
}

# 4. Refresh, grant permissions, optionally collapse child bars, and enable
Write-Host "[INFO] Refreshing Alma plugins via $base ..."
$null = Invoke-RestMethod -Method Post -Uri "$base/api/plugins/refresh" -TimeoutSec 15

foreach ($pluginName in $Plugins) {
    $manifest = $manifests[$pluginName]
    $id = $manifest.id
    $perms = @($manifest.permissions | Where-Object { $_ })
    foreach ($perm in $perms) {
        $permBody = @{ permission = $perm; status = 'granted' } | ConvertTo-Json
        $null = Invoke-RestMethod -Method Put -Uri "$base/api/plugins/$id/permissions" -ContentType 'application/json' -Body $permBody -TimeoutSec 10
    }
    Write-Host "  [OK] Granted $($perms.Count) permission(s) to $id"
}

if (($Plugins -contains 'acp-quota-hub') -and (-not $KeepIndividualBars)) {
    $childSettingsBody = @{ showQuotaStatusBar = $false; quotaRefreshIntervalMinutes = 0 } | ConvertTo-Json
    foreach ($child in @('deveco-acp-provider', 'mcode-acp-provider', 'codebuddy-acp-provider', 'trae-acp-provider', 'grok-acp-provider')) {
        if ($Plugins -contains $child) {
            $childId = $manifests[$child].id
            $null = Invoke-RestMethod -Method Put -Uri "$base/api/plugins/$childId/settings" -ContentType 'application/json' -Body $childSettingsBody -TimeoutSec 10
            Write-Host "  [OK] Hid duplicate status bar & timer for $childId (managed by acp-quota-hub)"
        }
    }
}

foreach ($pluginName in $Plugins) {
    $id = $manifests[$pluginName].id
    $null = Invoke-RestMethod -Method Post -Uri "$base/api/plugins/$id/enable" -TimeoutSec 15
    Write-Host "  [OK] Enabled $id"
}

$null = Invoke-RestMethod -Method Post -Uri "$base/api/plugins/refresh" -TimeoutSec 15
Start-Sleep -Milliseconds 500

# 5. Summary check
$hasError = $false
$summary = foreach ($pluginName in $Plugins) {
    $id = $manifests[$pluginName].id
    $info = Invoke-RestMethod -Method Get -Uri "$base/api/plugins/$id" -TimeoutSec 10
    if ($info.status -ne 'enabled' -or (-not $info.enabled) -or ($info.error)) {
        $hasError = $true
    }
    [PSCustomObject]@{
        id      = $info.id
        version = $info.version
        status  = $info.status
        enabled = $info.enabled
        error   = $info.error
    }
}

Write-Host ''
Write-Host '=== Plugin Status Summary ==='
$summary | Format-Table -AutoSize

if ($hasError) {
    Write-Host '[WARN] One or more plugins did not enable cleanly. Check the error column above.' -ForegroundColor Yellow
}

# 6. Optional model sync (non-fatal per provider)
if ($Sync) {
    Write-Host '=== Syncing Models ==='
    foreach ($providerPlugin in @('deveco-acp-provider', 'mcode-acp-provider', 'doubao-acp-provider', 'codebuddy-acp-provider', 'trae-acp-provider', 'grok-acp-provider')) {
        if ($Plugins -contains $providerPlugin) {
            $id = $manifests[$providerPlugin].id
            try {
                $syncBody = @{ commandId = "$id.sync"; args = @() } | ConvertTo-Json -Depth 4
                $res = Invoke-RestMethod -Method Post -Uri "$base/api/plugins/execute-command" -ContentType 'application/json' -Body $syncBody -TimeoutSec 60
                if ($res.success) {
                    Write-Host "  [OK] Synced $id"
                } else {
                    Write-Host "  [WARN] $id.sync returned success=false: $($res | ConvertTo-Json -Compress)" -ForegroundColor Yellow
                }
            } catch {
                Write-Host "  [WARN] Failed to sync $id (CLI may not be installed or signed in): $($_.Exception.Message)" -ForegroundColor Yellow
            }
        }
    }
}

if ($hasError) {
    exit 1
}
Write-Host '[DONE] Alma ACP plugins installation complete.'
