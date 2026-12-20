$ErrorActionPreference = 'Stop'
Set-Location 'E:\Dev\YSNP'

Get-Content '.env' | ForEach-Object {
  $line = $_.Trim()
  if ($line -and -not $line.StartsWith('#')) {
    $idx = $line.IndexOf('=')
    if ($idx -gt 0) {
      $k = $line.Substring(0, $idx).Trim()
      $v = $line.Substring($idx + 1).Trim()
      Set-Item -Path ("Env:" + $k) -Value $v
    }
  }
}

$env:PATH = 'C:\Program Files\nodejs;' + $env:PATH

Remove-Item 'server.out' -ErrorAction SilentlyContinue
Remove-Item 'server.log' -ErrorAction SilentlyContinue

$p = Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' `
  -ArgumentList 'server.js' `
  -WorkingDirectory 'E:\Dev\YSNP' `
  -RedirectStandardOutput 'E:\Dev\YSNP\server.out' `
  -RedirectStandardError 'E:\Dev\YSNP\server.log' `
  -PassThru -WindowStyle Hidden

Start-Sleep -Seconds 3

$out = [ordered]@{
  Pid = $p.Id
  HasExited = $p.HasExited
}
if ($p.HasExited) { $out.ExitCode = $p.ExitCode }
$out | Format-List
Write-Host '--- server.out ---'
if (Test-Path 'server.out') { Get-Content 'server.out' }
Write-Host '--- server.log ---'
if (Test-Path 'server.log') { Get-Content 'server.log' }
