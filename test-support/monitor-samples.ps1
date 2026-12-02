param([ValidateSet('history','failure')][string]$Scenario)
$ErrorActionPreference = 'Stop'

# Exercise the shipping dispatcher, snapshot and batch guard. Only the native
# boundary is replaced, including both write methods.
$tokens = $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $PSScriptRoot '..\core\wallpaper.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$native = $ast.Find({ param($node)
  $node -is [Management.Automation.Language.StringConstantExpressionAst] -and $node.Value.StartsWith('using System;')
}, $true).Value
$fixture = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'MonitorFixture.cs')
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition "namespace Sample { $native`n$fixture`n}"
function Read-ComRecords($records, $wallpapers) {
  $device = [Sample.MonitorFixture]::new()
  $device.Ids = $records.Id
  $device.Results = $records.RectResult
  return ,([Sample.DesktopMonitors]::Read($device, $wallpapers))
}
foreach ($name in 'Get-ActivePaths','Get-Monitors','Get-Desktop','Invoke-Action') {
  $fn = $ast.Find({ param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
  }, $true)
  . ([scriptblock]::Create($fn.Extent.Text))
}

class DesktopMonitors {
  static [object[]] $Records
  static [int] $Writes
  static [bool] $BadOptions
  static [int[]] ReadOptions() {
    if ([DesktopMonitors]::BadOptions) { throw 'GetPosition(desktop): HRESULT 0x80004005' }
    return @(4,0,1)
  }
  static [object[]] Read([bool]$wallpapers) { return (Read-ComRecords ([DesktopMonitors]::Records) $wallpapers) }
  static [void] Write([string]$id, [string]$previous, [string]$path) { [DesktopMonitors]::Writes++ }
  static [void] SetPosition([int]$position) { [DesktopMonitors]::Writes++ }
}
class WspNative {
  static [string] $Fault
  static [int] $Samples
  static [string[]] ActivePaths() {
    $sample = [WspNative]::Samples++
    if ([WspNative]::Fault -eq 'error' -or ([WspNative]::Fault -eq 'lateError' -and $sample % 2)) {
      throw 'QueryDisplayConfig: HRESULT 0x80070005'
    }
    if ([WspNative]::Fault -eq 'active' -or ([WspNative]::Fault -eq 'hotplug' -and $sample % 2)) {
      return @('first','second','old')
    }
    return @('SECOND','FIRST')
  }
}
function Get-Status($count) { return @{ monitors = $count } }
function Row($id, $hr) { return @{ Id=$id; RectResult=[int]$hr } }
$first = Row first 0
$second = Row second 0
[DesktopMonitors]::Records = @($first,$second)
$before = (Invoke-Action desktop).desktop
function Read-Plan { return @{ before=$before; changes=@(@{id='first';wallpaper=''}); position=2 } }

if ($Scenario -eq 'history') {
  foreach ($hr in 1,-2147467259) {
    $old = Row old $hr
    foreach ($oldFirst in $true,$false) {
      [DesktopMonitors]::Records = if ($oldFirst) { $old,$first,$second } else { $first,$second,$old }
      foreach ($action in 'status','desktop') {
        $receipt = Invoke-Action $action
        if (-not $receipt.ok) { throw $receipt.error }
        $rowsOut = if ($action -eq 'desktop') { $receipt.desktop.monitors } else { $receipt.monitors }
        if (($rowsOut.id -join ',') -ne 'first,second' -or ($rowsOut.width -join ',') -ne '100,100') {
          throw ($receipt | ConvertTo-Json -Depth 5)
        }
        if ($action -eq 'desktop' -and ($rowsOut.wallpaper -join ',') -ne 'first.png,second.png') {
          throw 'Lost an active wallpaper'
        }
      }
    }
  }
} else {
  foreach ($fault in 'active','error','lateError','hotplug','unexpected','options') {
    $hr = if ($fault -eq 'unexpected') { -2147024891 } else { -2147467259 }
    [DesktopMonitors]::Records = @($first,(Row old $hr),$second)
    [WspNative]::Fault = $fault
    [DesktopMonitors]::BadOptions = $fault -eq 'options'
    foreach ($action in 'status','desktop','batch') {
      [WspNative]::Samples = 0
      $receipt = Invoke-Action $action
      $method = if ($fault -eq 'options') { 'GetPosition\(desktop\)' } else { 'GetMonitorRECT\(old\)' }
      $expected = $method + (': HRESULT 0x{0:X8}' -f $hr)
      if ($receipt.ok -or $receipt.error -notmatch $expected -or [DesktopMonitors]::Writes) {
        throw "$fault $action : $($receipt | ConvertTo-Json)"
      }
      if ($action -eq 'batch' -and $receipt.code -ne 'DESKTOP_UNAVAILABLE') { throw 'Lost snapshot failure code' }
      if ($fault -in 'error','lateError' -and $receipt.error -notmatch 'QueryDisplayConfig: HRESULT 0x80070005') {
        throw "Missing independent sampling error: $($receipt.error)"
      }
      if ($fault -eq 'hotplug' -and $receipt.error -notmatch 'active paths changed') {
        throw "Missing topology change: $($receipt.error)"
      }
    }
  }
}
