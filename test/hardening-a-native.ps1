$ErrorActionPreference = 'Stop'

# Load only the command dispatcher AST. Its native type and Get-Desktop are
# test doubles in this PowerShell process; no real wallpaper API is loaded.
$errors = $null
$tokens = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $PSScriptRoot '..\core\wallpaper.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$dispatcher = $ast.Find({ param($node)
  $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-Action'
}, $true)
. ([scriptblock]::Create($dispatcher.Extent.Text))

class DesktopMonitors {
  static [string[]] $Writes = @()
  static [void] Write([string] $id, [string] $previous, [string] $file) { [DesktopMonitors]::Writes += $id }
  static [void] SetPosition([int] $position) { throw 'Unexpected global position write' }
}

$script:plan = @{
  before = @{
    position = 4; flags = 0; color = 0
    monitors = @(
      @{ id = 'first'; x = 0; y = 0; width = 100; height = 100; wallpaper = 'previous' },
      @{ id = 'second'; x = 100; y = 0; width = 100; height = 100; wallpaper = 'previous' }
    )
  }
  position = 4
  changes = @(@{ id = 'second'; wallpaper = '' }, @{ id = 'first'; wallpaper = '' })
}
function Read-Plan { return ($script:plan | ConvertTo-Json -Depth 5 | ConvertFrom-Json) }
function Get-Desktop {
  $state = (Read-Plan).before
  if ($script:initiallyDisconnected -or [DesktopMonitors]::Writes.Count) {
    $state.monitors = @($state.monitors[0])
  }
  return $state
}

$script:initiallyDisconnected = $true
$r = Invoke-Action 'batch' '' ''
if ($r.ok -or $r.code -ne 'DESKTOP_CHANGED' -or [DesktopMonitors]::Writes.Count) {
  throw "Expected zero writes when the target is absent: $($r | ConvertTo-Json)"
}
$script:initiallyDisconnected = $false
$r = Invoke-Action 'batch' '' ''
if ($r.ok -or ([DesktopMonitors]::Writes -join ',') -ne 'second') {
  throw "Unexpected writes after unplug: $([DesktopMonitors]::Writes -join ',')"
}


# Exercise the real GDI+ compositor only on fixture files. The script's
# compose action never creates IDesktopWallpaper or accesses a display.
$dir = Join-Path ([IO.Path]::GetTempPath()) ('wallspace-a-compose-' + [guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($dir)
$source = Join-Path $dir 'red.png'
$output = Join-Path $dir 'frame.png'
$planFile = Join-Path $dir 'plan.json'
try {
  Add-Type -AssemblyName System.Drawing
  $sample = [Drawing.Bitmap]::new(4, 4)
  try {
    $brush = [Drawing.Graphics]::FromImage($sample)
    try { $brush.Clear([Drawing.Color]::Red) } finally { $brush.Dispose() }
    $sample.Save($source, [Drawing.Imaging.ImageFormat]::Png)
  } finally { $sample.Dispose() }
  $compose = @{ jobs = @(@{ source = $source; output = $output; width = 32; height = 20
        x = 5; y = 3; imageWidth = 16; imageHeight = 12; tile = $false; color = 0 }) }
  [IO.File]::WriteAllText($planFile, ($compose | ConvertTo-Json -Depth 4))
  $native = Join-Path $PSScriptRoot '..\core\wallpaper.ps1'
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = Join-Path $PSHOME 'powershell.exe'
  $start.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Action compose -PlanFile "{1}"' -f $native, $planFile
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $child = [Diagnostics.Process]::Start($start)
  try {
    $errorsRead = $child.StandardError.ReadToEndAsync()
    $json = $child.StandardOutput.ReadToEnd()
    $child.WaitForExit()
    if ($child.ExitCode) { throw $errorsRead.GetAwaiter().GetResult() }
    $receipt = $json | ConvertFrom-Json
  } finally { $child.Dispose() }
  if (-not $receipt.ok) { throw $receipt.error }
  $frame = [Drawing.Bitmap]::new($output)
  try {
    if ($frame.Width -ne 32 -or $frame.Height -ne 20) { throw 'Wrong export size' }
    $redX = @(0..31 | Where-Object { $frame.GetPixel($_, 8).R -gt 128 })
    $redY = @(0..19 | Where-Object { $frame.GetPixel(12, $_).R -gt 128 })
    if ([Math]::Abs($redX[0] - 5) -gt 1 -or [Math]::Abs($redX[-1] - 20) -gt 1 -or
        [Math]::Abs($redY[0] - 3) -gt 1 -or [Math]::Abs($redY[-1] - 14) -gt 1) { throw 'Framing exceeds one pixel error' }
  } finally { $frame.Dispose() }
} finally {
  foreach ($file in @($source, $output, $planFile)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
  [IO.Directory]::Delete($dir)
}
