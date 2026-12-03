# Render a local HTML/SVG file to PNG with headless Chrome.
# Usage: .\render.ps1 <input> <output.png> <width> <height> [scale]
param([string]$In, [string]$Out, [int]$W, [int]$H, [double]$Scale = 1)
$chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$prof = Join-Path $PSScriptRoot "..\..\.tmp\chrome-render-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$file, $frag = $In -split '#', 2
$inPath = (Resolve-Path $file).Path
$url = "file:///" + ($inPath -replace '\\', '/')
if ($frag) { $url += "#$frag" }
$outFull = [IO.Path]::GetFullPath((Join-Path (Get-Location) $Out))
Remove-Item $outFull -ErrorAction SilentlyContinue
Start-Process $chrome -ArgumentList "--headless=new","--no-sandbox","--disable-gpu","--user-data-dir=$prof","--hide-scrollbars",
  "--force-device-scale-factor=$Scale","--virtual-time-budget=5000","--window-size=$W,$H","--screenshot=$outFull",$url -WindowStyle Hidden
for ($i = 0; $i -lt 45 -and -not (Test-Path $outFull); $i++) { Start-Sleep 1 }
Start-Sleep 2
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$(Split-Path $prof -Leaf)*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
if (Test-Path $outFull) { "ok $outFull $((Get-Item $outFull).Length) bytes" } else { "FAILED $outFull" }
