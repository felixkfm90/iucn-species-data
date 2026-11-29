param([Parameter(Mandatory=$true)][string]$Base)
$ErrorActionPreference = 'Stop'
$installBase = [IO.Path]::GetFullPath($Base)
if ($installBase -eq [IO.Path]::GetPathRoot($installBase) -or $installBase -notmatch '^[A-Za-z]:\\') {
  throw 'Die Deinstallation benötigt einen lokalen Installationsordner.'
}
for ($directory = [IO.DirectoryInfo]::new($installBase); $null -ne $directory; $directory = $directory.Parent) {
  if (!$directory.Exists -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Der Installationsordner oder ein übergeordneter Pfad ist nicht eindeutig.'
  }
}
$gatePath = Join-Path $installBase '.fn-explorer-installation-gate'
if ((Test-Path -LiteralPath $gatePath) -and ([IO.File]::GetAttributes($gatePath) -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Die native Installationssperre ist verknüpft.'
}
$lease = [IO.File]::Open($gatePath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Read, [IO.FileShare]::None)
$engine = Join-Path $installBase 'program\install-engine.mjs'
$node = Join-Path $installBase 'workspace\runtime\node\node.exe'
$optionsPath = Join-Path $installBase ('.uninstall-' + [guid]::NewGuid().ToString() + '.json')
try {
  if ($lease.Length -ne 0) { throw 'Die native Installationssperre ist nicht eindeutig.' }
  # Read the integration script before the engine removes unchanged program files.
  $integration = [scriptblock]::Create((Get-Content -LiteralPath (Join-Path $installBase 'program\windows-integration.ps1') -Raw))
  @{ base=$installBase; operation='uninstall'; testMode=$false; nativeInstallationGate=$true } | ConvertTo-Json | Set-Content -LiteralPath $optionsPath -Encoding UTF8
  & $node $engine $optionsPath
  if ($LASTEXITCODE -ne 0) { throw 'Die Deinstallation wurde angehalten. Bitte prüfe die erhaltenen Dateien.' }
  & $integration -Action Remove -Base $installBase
} finally {
  Remove-Item -LiteralPath $optionsPath -Force -ErrorAction SilentlyContinue
  $lease.Dispose()
}
Add-Type -AssemblyName System.Windows.Forms
[void][Windows.Forms.MessageBox]::Show('Der Arten-Explorer wurde deinstalliert. Der Arbeitsordner mit deinen Daten und Einstellungen bleibt erhalten.', 'Arten-Explorer')
