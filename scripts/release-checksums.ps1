param(
  [Parameter(Mandatory)]
  [string]$Directory,

  [Parameter(Mandatory)]
  [ValidatePattern('^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$')]
  [string]$Version,

  [switch]$Write
)

$ErrorActionPreference = 'Stop'
$root = (Get-Item -LiteralPath $Directory).FullName
$manifest = Join-Path $root 'SHA256SUMS.txt'
$licenseRoot = Join-Path $root 'licenses'
$artifacts = @(
  'plaindo-mcp.exe'
  "plaindo-mcp-$Version.mcpb"
  'plaindo-mcp-source.zip'
  'plaindo-core-source.zip'
  'release-provenance.json'
)

$licenses = @(Get-ChildItem -LiteralPath $licenseRoot -Recurse -File)
if ($licenses.Count -eq 0) { throw 'The release license directory is empty.' }

$artifacts += $licenses | ForEach-Object {
  $_.FullName.Substring($root.Length + 1).Replace('\', '/')
} | Sort-Object -CaseSensitive

$checksums = foreach ($artifact in $artifacts) {
  $hash = (Get-FileHash -LiteralPath (Join-Path $root $artifact) -Algorithm SHA256).Hash.ToLowerInvariant()
  "$hash  $artifact"
}

if ($Write) {
  $checksums | Set-Content -LiteralPath $manifest -Encoding ascii
  return
}

$recorded = Get-Content -LiteralPath $manifest
if (($recorded -join "`n") -cne ($checksums -join "`n")) {
  throw 'The release files do not match SHA256SUMS.txt.'
}
Write-Output "Verified $($checksums.Count) release files."
