# Windows x64. Supplying Bundle prohibits downloading anything.
param([string]$Bundle, [string]$Destination = (Join-Path $env:LOCALAPPDATA 'LunaCLI'))
$ErrorActionPreference = 'Stop'
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($cpu -ne 'AMD64') { throw "No native Luna CLI for $cpu in this bundle" }
$name = 'luna-win32-x64.exe'
New-Item -ItemType Directory -Path $Destination -Force | Out-Null
$tmp = Join-Path $Destination ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  foreach ($file in @($name, "$name.sha256")) {
    $target = Join-Path $tmp $file
    if ($PSBoundParameters.ContainsKey('Bundle')) {
      Copy-Item -LiteralPath (Join-Path $Bundle $file) -Destination $target
    } else {
      Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/Dushe4ka/luna-ts/releases/latest/download/$file" -OutFile $target
    }
  }
  $binary = Join-Path $tmp $name
  $hash = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash
  if ((Get-Content -Raw -LiteralPath "$binary.sha256").Trim() -ne "$hash  $name") { throw 'Luna CLI checksum mismatch' }
  & $binary --version
  if ($LASTEXITCODE -ne 0) { throw 'Unsupported Luna CLI build' }
  $installed = Join-Path $Destination 'luna.exe'
  Move-Item -LiteralPath $binary -Destination $installed -Force
  Write-Output "Run $installed. Add $Destination to your PATH to use luna."
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force }
