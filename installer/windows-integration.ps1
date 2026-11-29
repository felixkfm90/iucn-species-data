param(
  [Parameter(Mandatory=$true)][ValidateSet('Preflight','Install','Remove')][string]$Action,
  [Parameter(Mandatory=$true)][string]$Base,
  [switch]$DesktopShortcut,
  [switch]$LightroomPlugin
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$installBase = [IO.Path]::GetFullPath($Base)
$registryPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\FN.ArtenExplorer'
$programs = [Environment]::GetFolderPath('Programs')
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutName = 'Arten-Explorer.lnk'
$launcher = Join-Path $installBase 'program\Arten-Explorer.exe'
$icon = Join-Path $installBase 'program\arten-explorer.ico'
$shell = New-Object -ComObject WScript.Shell
function Remove-OwnedShortcut([string]$ShortcutPath) {
  if (Test-Path -LiteralPath $ShortcutPath) {
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    if ($shortcut.TargetPath -eq $launcher) { Remove-Item -LiteralPath $ShortcutPath }
  }
}
function Assert-OrdinaryDirectoryChain([string]$Folder) {
  for ($current = [IO.DirectoryInfo]::new($Folder); $null -ne $current; $current = $current.Parent) {
    try { $item = Get-Item -LiteralPath $current.FullName -Force -ErrorAction Stop }
    catch [System.Management.Automation.ItemNotFoundException] { continue }
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Der Lightroom-Plug-in-Ordner ist kein eindeutiger lokaler Ordner.'
    }
  }
}
function Invoke-LightroomIntegration([string]$Mode, [string]$InstallPath, [string]$AppDataPath) {
  $workspace = Join-Path $InstallPath 'workspace'
  $bundled = Join-Path $workspace 'lightroom-plugin\FNWildlifeTaxonomy.lrplugin'
  $modules = Join-Path $AppDataPath 'Adobe\Lightroom\Modules'
  if ($modules -notmatch '^[A-Za-z]:\\') { throw 'Der Lightroom-Plug-in-Ordner muss auf einem lokalen Laufwerk liegen.' }
  Assert-OrdinaryDirectoryChain $modules
  $destination = Join-Path $modules 'FNWildlifeTaxonomy.lrplugin'
  $link = $null
  try { $link = Get-Item -LiteralPath $destination -Force -ErrorAction Stop }
  catch [System.Management.Automation.ItemNotFoundException] {}
  $owned = $link -and $link.LinkType -eq 'Junction' -and @($link.Target).Count -eq 1 -and @($link.Target)[0] -eq $bundled
  if ($Mode -eq 'Remove') {
    if ($owned) { [IO.Directory]::Delete($destination) }
    return
  }
  if ($link -and !$owned) { throw 'Im Lightroom-Ordner liegt bereits ein Zusatzmodul mit diesem Namen. Es bleibt erhalten.' }
  Assert-OrdinaryDirectoryChain $bundled
  $binding = Join-Path $bundled '.fn-explorer-workspace.json'
  if ([IO.File]::Exists($binding) -or [IO.Directory]::Exists($binding)) {
    $record = Get-Item -LiteralPath $binding -Force
    if ($record.PSIsContainer -or ($record.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $record.Length -gt 4096) {
      throw 'Die vorhandene Bindung des Lightroom-Plug-ins ist ungültig.'
    }
    $metadata = Get-Content -LiteralPath $binding -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($metadata.schemaVersion -ne 1 -or $metadata.productId -ne 'FN.ArtenExplorer' -or $metadata.workspaceRoot -ne $workspace) {
      throw 'Die vorhandene Bindung des Lightroom-Plug-ins gehört zu einer anderen Installation.'
    }
  } elseif ($Mode -eq 'Install') {
    $metadata = @{ schemaVersion=1; productId='FN.ArtenExplorer'; workspaceRoot=$workspace } | ConvertTo-Json -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($metadata)
    $stream = [IO.File]::Open($binding, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  }
  if ($Mode -eq 'Install' -and !$owned) {
    [void][IO.Directory]::CreateDirectory($modules)
    [void](New-Item -Path $destination -ItemType Junction -Target $bundled)
  }
}
$shortcutFolders = @($programs) + $(if ($DesktopShortcut) { @($desktop) } else { @() })
if ($Action -ne 'Remove') {
  $existing = $null
  try { $existing = Get-ItemProperty -LiteralPath $registryPath -ErrorAction Stop }
  catch [System.Management.Automation.ItemNotFoundException] {}
  if ($existing -and $existing.InstallLocation -ne $installBase) { throw 'Der Arten-Explorer ist bereits in einem anderen Ordner installiert. Öffne das Setup erneut.' }
  if ($LightroomPlugin) { Invoke-LightroomIntegration $Action $installBase ([Environment]::GetFolderPath('ApplicationData')) }
  foreach ($folder in $shortcutFolders) {
    $shortcutPath = Join-Path $folder $shortcutName
    if (Test-Path -LiteralPath $shortcutPath) {
      $existingShortcut = $shell.CreateShortcut($shortcutPath)
      if ($existingShortcut.TargetPath -ne $launcher) { throw "Vorhandene fremde Verknüpfung bleibt erhalten: $shortcutPath" }
    }
  }
  if ($Action -eq 'Preflight') { return }
}
$record = Get-Content -LiteralPath (Join-Path $installBase 'installation.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($record.productId -ne 'FN.ArtenExplorer' -or $record.base -ne $installBase) { throw 'Installationsnachweis passt nicht zum Ziel.' }
if ($Action -eq 'Install') {
  foreach ($folder in $shortcutFolders) {
    $shortcutPath = Join-Path $folder $shortcutName
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $launcher
    $shortcut.WorkingDirectory = Join-Path $installBase 'workspace'
    $shortcut.IconLocation = "$icon,0"
    $shortcut.Description = 'Arten-Explorer - FN Wildlife & Travel'
    $shortcut.Save()
  }
  [void](New-Item -Path $registryPath -Force)
  $maintenance = Join-Path $installBase 'program\maintain.ps1'
  $powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $uninstall = '"' + $powershell + '" -NoProfile -ExecutionPolicy Bypass -File "' + $maintenance + '" -Base "' + $installBase + '"'
  $values = @{ DisplayName='Arten-Explorer'; DisplayVersion=$record.packageId; Publisher='FN Wildlife & Travel';
    InstallLocation=$installBase; DisplayIcon=$icon; UninstallString=$uninstall; NoModify=1; NoRepair=1; LightroomPlugin=[int][bool]$LightroomPlugin }
  foreach ($name in $values.Keys) {
    $valueType = if ($name -in @('NoModify','NoRepair','LightroomPlugin')) { 'DWord' } else { 'String' }
    [void](New-ItemProperty -Path $registryPath -Name $name -Value $values[$name] -PropertyType $valueType -Force)
  }
  $record.nativeRegistration = 'registered-current-user'
  $stateText = $record | ConvertTo-Json -Depth 20
  [IO.File]::WriteAllText((Join-Path $installBase 'installation.json'), $stateText, (New-Object Text.UTF8Encoding($false)))
} else {
  $existing = Get-ItemProperty -LiteralPath $registryPath -ErrorAction SilentlyContinue
  if ($existing -and $existing.InstallLocation -eq $installBase) {
    if ($existing.LightroomPlugin -eq 1) {
      try { Invoke-LightroomIntegration 'Remove' $installBase ([Environment]::GetFolderPath('ApplicationData')) }
      catch { Write-Warning ('Lightroom-Verknüpfung konnte nicht entfernt werden. ' + $_.Exception.Message) }
    }
    Remove-Item -LiteralPath $registryPath
  }
  Remove-OwnedShortcut (Join-Path $programs $shortcutName)
  Remove-OwnedShortcut (Join-Path $desktop $shortcutName)
}
