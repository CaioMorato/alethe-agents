$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64') {
  throw 'This script is only for the disposable GitHub-hosted Windows x64 job.'
}
$settings = Get-Content -LiteralPath 'src-tauri/tauri.conf.json' -Raw | ConvertFrom-Json
if ($settings.plugins.updater -or $settings.bundle.createUpdaterArtifacts -or
    $settings.bundle.windows.webviewInstallMode.type -ne 'skip') {
  throw 'An upstream updater or WebView2 bootstrapper was configured.'
}
$native = Join-Path $env:CARGO_TARGET_DIR 'release'
$candidates = @(Get-ChildItem -LiteralPath (Join-Path $native 'bundle\nsis') -Filter '*-setup.exe' -File)
if ($candidates.Count -ne 1) { throw 'Expected exactly one NSIS installer.' }
$installer = $candidates[0]
$cleanExe = Join-Path $native 'alethe.exe'
$cleanHash = (Get-FileHash -LiteralPath $cleanExe -Algorithm SHA256).Hash.ToLowerInvariant()
$sha = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
$signature = Get-AuthenticodeSignature -LiteralPath $installer.FullName
if ($signature.Status -notin @('NotSigned', 'Valid')) { throw "Unexpected installer signature state: $($signature.Status)" }

$installDir = Join-Path $env:RUNNER_TEMP ('alethe-install-' + [guid]::NewGuid())
if (Test-Path -LiteralPath $installDir) { throw 'Install directory is not clean.' }
$installedPath = Join-Path $installDir 'alethe.exe'
$uninstallPath = Join-Path $installDir 'uninstall.exe'
$homeDir = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
if (-not $homeDir) { throw 'Runner profile is unavailable.' }
$bridge = Join-Path $homeDir '.config\opencode\plugin\alethe-bridge.js'
if (Test-Path -LiteralPath $bridge) { throw 'Unexpected OpenCode bridge before installation.' }

$roots = @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)
$webviews = @(foreach ($root in $roots) {
  if ($root) {
    Get-ChildItem -Path (Join-Path $root 'Microsoft\EdgeWebView\Application\*\msedgewebview2.exe') -File -ErrorAction SilentlyContinue
  }
}) | Select-Object -ExpandProperty FullName -Unique
if (-not $webviews) { throw 'Microsoft WebView2 Runtime is required for this installer.' }

$rules = 'AletheInstallerCI-' + [guid]::NewGuid()
$app = $null
try {
  foreach ($program in (@($installer.FullName, $installedPath, $uninstallPath) + @($webviews))) {
    New-NetFirewallRule -DisplayName $rules -Group $rules -Direction Outbound -Action Block -Program $program -Profile Any | Out-Null
  }
  $active = @(Get-NetFirewallRule -PolicyStore ActiveStore -Group $rules | Where-Object { $_.Action -eq 'Block' -and $_.Enabled -eq 'True' })
  if ($active.Count -ne (3 + @($webviews).Count)) { throw 'Expected outbound program blocks are not active.' }
  $install = Start-Process -FilePath $installer.FullName -ArgumentList "/S /D=$installDir" -Wait -PassThru
  if ($install.ExitCode -ne 0) { throw "NSIS installation exited with $($install.ExitCode)." }
  if (-not (Test-Path -LiteralPath $installedPath) -or -not (Test-Path -LiteralPath $uninstallPath)) {
    throw 'Installation did not create the expected executable and uninstaller.'
  }
  if ((Get-FileHash -LiteralPath $installedPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $cleanHash) {
    throw 'Installed executable differs from the clean Release build.'
  }
  Write-Output 'PASS: installation and installed executable integrity'

  Remove-Item Env:ALETHE_ENABLE_OPENCODE_BRIDGE -ErrorAction SilentlyContinue
  $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:RUNNER_TEMP ('alethe-installed-webview-' + [guid]::NewGuid())
  $out = Join-Path $env:RUNNER_TEMP ('alethe-update-' + [guid]::NewGuid() + '.txt')
  $update = Start-Process -FilePath $installedPath -ArgumentList 'update' -PassThru -Wait -RedirectStandardError $out
  if ($update.ExitCode -ne 1) { throw "Installed update command was not blocked (exit $($update.ExitCode))." }
  if ((Get-Content -LiteralPath $out -Raw) -notmatch 'Updates are disabled for this hardened build') {
    throw 'No explicit update-policy refusal received from the installed app.'
  }

  $app = Start-Process -FilePath $installedPath -WorkingDirectory $installDir -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(60)
  $launchOk = $false
  do {
    Start-Sleep -Seconds 2
    $app.Refresh()
    if ($app.HasExited) { throw "Installed app exited before its window opened (exit $($app.ExitCode))." }
    $child = Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe' AND ParentProcessId = $($app.Id)"
    $launchOk = $app.MainWindowHandle -ne [IntPtr]::Zero -and $app.Responding -and $child
    if ($launchOk) { break }
  } while ([DateTime]::UtcNow -lt $deadline)
  if (-not $launchOk) { throw 'No responsive installed-app window and WebView2 child.' }
  if (Test-Path -LiteralPath $bridge) { throw 'Installed app wrote an OpenCode bridge on default startup.' }
  Write-Output 'PASS: installed app opened with WebView2; update blocked and OpenCode unchanged'
  & taskkill.exe /PID $app.Id /T /F | Out-Null
  $app.WaitForExit(10000) | Out-Null

  $uninstall = Start-Process -FilePath $uninstallPath -ArgumentList "/S _?=$installDir" -Wait -PassThru
  if ($uninstall.ExitCode -ne 0) { throw "NSIS uninstallation exited with $($uninstall.ExitCode)." }
  if (Test-Path -LiteralPath $installedPath) { throw 'The installed application binary remained after uninstall.' }
  Write-Output 'PASS: uninstall removed the application binary'

  $output = 'verified-windows'
  if (Test-Path -LiteralPath $output) { throw 'Unexpected existing output directory.' }
  New-Item -ItemType Directory -Path $output | Out-Null
  Copy-Item -LiteralPath $installer.FullName -Destination (Join-Path $output $installer.Name)
  "$sha  $($installer.Name)" | Set-Content -LiteralPath (Join-Path $output 'SHA256SUMS.txt') -Encoding utf8NoBOM
  @{
    commit = $env:GITHUB_SHA
    run = $env:GITHUB_RUN_ID
    version = $settings.version
    installer = $installer.Name
    installer_sha256 = $sha
    installed_binary_sha256 = $cleanHash
    authenticode = $signature.Status.ToString()
    signer = $signature.SignerCertificate.Subject
    install = 'passed'
    launch = 'passed'
    cli_update_disabled = 'passed'
    opencode_default_no_write = 'passed'
    uninstall_removed_binary = 'passed'
    requires_installed_webview2 = $true
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'verification.json') -Encoding utf8NoBOM
  "Commit: $env:GITHUB_SHA. Installer SHA-256: $sha. Authenticode: $($signature.Status)." >> $env:GITHUB_STEP_SUMMARY
  'Installed binary matched the clean Release, opened with WebView2, and was removed by uninstall.' >> $env:GITHUB_STEP_SUMMARY
} finally {
  if ($app -and -not $app.HasExited) { & taskkill.exe /PID $app.Id /T /F | Out-Null }
  Remove-NetFirewallRule -Group $rules -ErrorAction SilentlyContinue
}
