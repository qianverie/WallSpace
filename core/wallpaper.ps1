param(
  [ValidateSet('desktop', 'measure', 'compose', 'batch', 'status', 'monitors', 'lock', 'probe', 'worker')]
  [string]$Action = 'status',
  [string]$Image = '',
  [string]$PlanFile = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Node exchanges UTF-8 JSON receipts over stdin/stdout. Keep monitor wallpaper
# paths intact even when the Windows console uses a different code page.
$utf8NoBom = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

function Emit($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

try {
  if (-not ('WspNative' -as [type])) {
    Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class WspNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  // QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS) returns explicit Win32 errors,
  // including insufficient buffer if the topology changes between calls.
  [StructLayout(LayoutKind.Sequential)]
  struct Luid { public uint Low; public int High; }
  [StructLayout(LayoutKind.Explicit, Size=72)]
  struct DisplayPath {
    // DISPLAYCONFIG_PATH_INFO starts with a 20-byte source followed by the target.
    [FieldOffset(20)] public Luid Adapter;
    [FieldOffset(28)] public uint Target;
  }
  [StructLayout(LayoutKind.Sequential, Size=64)]
  struct DisplayMode { public uint Type; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct TargetName {
    public uint Type, Size;
    public Luid Adapter;
    public uint Target, Flags, Technology;
    public ushort Manufacturer, Product;
    public uint Connector;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string FriendlyName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string DevicePath;
  }
  [DllImport("user32.dll")]
  static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
  [DllImport("user32.dll")]
  static extern int QueryDisplayConfig(uint flags, ref uint paths, [Out] DisplayPath[] pathInfo,
    ref uint modes, [Out] DisplayMode[] modeInfo, IntPtr topology);
  [DllImport("user32.dll")]
  static extern int DisplayConfigGetDeviceInfo(ref TargetName request);

  public static void Check(string method, string device, int hr) {
    if (hr != 0) throw new InvalidOperationException(
      String.Format("{0}({1}): HRESULT 0x{2:X8}", method, device, hr));
  }
  static void CheckWin32(string method, int error) {
    if (error != 0) Check(method, "active desktop", unchecked((int)0x80070000) | error);
  }
  public static string[] ActivePaths() {
    const uint activeOnly = 2;
    uint paths, modes;
    CheckWin32("GetDisplayConfigBufferSizes", GetDisplayConfigBufferSizes(activeOnly, out paths, out modes));
    var pathInfo = new DisplayPath[paths];
    var modeInfo = new DisplayMode[modes];
    CheckWin32("QueryDisplayConfig", QueryDisplayConfig(activeOnly, ref paths, pathInfo, ref modes, modeInfo, IntPtr.Zero));
    var ids = new string[paths];
    for (int i = 0; i < paths; ++i) {
      var name = new TargetName { Type = 2, Size = (uint)Marshal.SizeOf(typeof(TargetName)),
        Adapter = pathInfo[i].Adapter, Target = pathInfo[i].Target };
      CheckWin32("DisplayConfigGetDeviceInfo", DisplayConfigGetDeviceInfo(ref name));
      if (String.IsNullOrWhiteSpace(name.DevicePath)) throw new InvalidOperationException("Missing active monitor interface path.");
      ids[i] = name.DevicePath;
    }
    return ids;
  }

}

[ComImport, Guid("B92B56A9-8B55-4E14-9A89-0199BBB6F93B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDesktopWallpaper {
  [PreserveSig] int SetWallpaper([MarshalAs(UnmanagedType.LPWStr)] string monitorID, [MarshalAs(UnmanagedType.LPWStr)] string wallpaper);
  [PreserveSig] int GetWallpaper([MarshalAs(UnmanagedType.LPWStr)] string monitorID, out IntPtr wallpaper);
  [PreserveSig] int GetMonitorDevicePathAt(uint monitorIndex, out IntPtr monitorID);
  [PreserveSig] int GetMonitorDevicePathCount(out uint count);
  [PreserveSig] int GetMonitorRECT([MarshalAs(UnmanagedType.LPWStr)] string monitorID, out WspNative.RECT displayRect);
  [PreserveSig] int SetBackgroundColor(uint color);
  [PreserveSig] int GetBackgroundColor(out uint color);
  [PreserveSig] int SetPosition(int position);
  [PreserveSig] int GetPosition(out int position);
  [PreserveSig] int SetSlideshow(IntPtr items);
  [PreserveSig] int GetSlideshow(out IntPtr items);
  [PreserveSig] int SetSlideshowOptions(uint options, uint tick);
  [PreserveSig] int GetSlideshowOptions(out uint options, out uint tick);
  [PreserveSig] int AdvanceSlideshow([MarshalAs(UnmanagedType.LPWStr)] string monitorID, int direction);
  [PreserveSig] int GetStatus(out uint status);
  [PreserveSig] int Enable([MarshalAs(UnmanagedType.Bool)] bool enabled);
}

[ComImport, Guid("C2CF3110-460E-4FC1-B9D0-8A1C0C9CC4BD")]
public class DesktopWallpaperClass { }

public static class DesktopMonitors {
  public class Monitor {
    public uint Index;
    public string Id;
    public WspNative.RECT Bounds;
    public int RectResult;
    public string Wallpaper;
  }

  public static Monitor[] Read(bool wallpapers) {
    var dw = (IDesktopWallpaper)new DesktopWallpaperClass();
    try { return Read(dw, wallpapers); }
    finally { Marshal.ReleaseComObject(dw); }
  }

  public static Monitor[] Read(IDesktopWallpaper dw, bool wallpapers) {
    uint count;
    WspNative.Check("GetMonitorDevicePathCount", "desktop", dw.GetMonitorDevicePathCount(out count));
    var monitors = new System.Collections.Generic.List<Monitor>();
    for (uint index = 0; index < count; index++) {
      IntPtr pointer;
      WspNative.Check("GetMonitorDevicePathAt", index.ToString(), dw.GetMonitorDevicePathAt(index, out pointer));
      string id;
      try { id = Marshal.PtrToStringUni(pointer); }
      finally { Marshal.FreeCoTaskMem(pointer); }
      if (String.IsNullOrWhiteSpace(id)) throw new InvalidOperationException("Missing monitor ID.");
      WspNative.RECT bounds;
      int result = dw.GetMonitorRECT(id, out bounds);
      var monitor = new Monitor {
        Index = index, Id = id, Bounds = bounds,
        RectResult = result
      };
      if (wallpapers && result == 0 && bounds.Right > bounds.Left && bounds.Bottom > bounds.Top) monitor.Wallpaper = ReadPath(dw, id);
      monitors.Add(monitor);
    }
    return monitors.ToArray();
  }

  private static string ReadPath(IDesktopWallpaper dw, string id) {
    IntPtr pointer;
    WspNative.Check("GetWallpaper", id, dw.GetWallpaper(id, out pointer));
    try { return Marshal.PtrToStringUni(pointer) ?? ""; }
    finally { Marshal.FreeCoTaskMem(pointer); }
  }

  public static int[] ReadOptions() {
    var dw = (IDesktopWallpaper)new DesktopWallpaperClass();
    try {
      int position;
      uint color, status;
      WspNative.Check("GetPosition", "desktop", dw.GetPosition(out position));
      WspNative.Check("GetBackgroundColor", "desktop", dw.GetBackgroundColor(out color));
      WspNative.Check("GetStatus", "desktop", dw.GetStatus(out status));
      return new[] { position, (int)color, (int)status };
    } finally { Marshal.ReleaseComObject(dw); }
  }

  public static void Write(string id, string previous, string path) {
    var dw = (IDesktopWallpaper)new DesktopWallpaperClass();
    try {
      WspNative.RECT rect;
      WspNative.Check("GetMonitorRECT", id, dw.GetMonitorRECT(id, out rect));
      if (rect.Right <= rect.Left || rect.Bottom <= rect.Top)
        throw new InvalidOperationException("Selected display is disconnected.");
      if (!String.Equals(ReadPath(dw, id), previous, StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException("Wallpaper changed before write.");
      WspNative.Check("SetWallpaper", id, dw.SetWallpaper(id, path));
      if (!String.Equals(ReadPath(dw, id), path, StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException("Windows wallpaper read-back did not match the requested file.");
    } finally { Marshal.ReleaseComObject(dw); }
  }

  public static void SetPosition(int position) {
    var dw = (IDesktopWallpaper)new DesktopWallpaperClass();
    try { WspNative.Check("SetPosition", "desktop", dw.SetPosition(position)); }
    finally { Marshal.ReleaseComObject(dw); }
  }

  private static int ExifOrientation(Image image) {
    const int tag = 0x0112;
    if (Array.IndexOf(image.PropertyIdList, tag) < 0) return 1;
    var property = image.GetPropertyItem(tag);
    if (property.Type != 3 || property.Len != 2) return 1;
    int orientation = BitConverter.ToUInt16(property.Value, 0);
    return orientation >= 1 && orientation <= 8 ? orientation : 1;
  }

  private static RotateFlipType DisplayTransform(int orientation) {
    switch (orientation) {
      case 2: return RotateFlipType.RotateNoneFlipX;
      case 3: return RotateFlipType.Rotate180FlipNone;
      case 4: return RotateFlipType.RotateNoneFlipY;
      case 5: return RotateFlipType.Rotate90FlipX;
      case 6: return RotateFlipType.Rotate90FlipNone;
      case 7: return RotateFlipType.Rotate270FlipX;
      case 8: return RotateFlipType.Rotate270FlipNone;
      default: return RotateFlipType.RotateNoneFlipNone;
    }
  }

  public static int[] Measure(string source) {
    using (var image = Image.FromFile(source)) {
      var format = image.RawFormat.Guid;
      if (format != ImageFormat.Jpeg.Guid && format != ImageFormat.Png.Guid && format != ImageFormat.Bmp.Guid)
        throw new ArgumentException("Image requires conversion to PNG.");
      // Quarter turns (including the mirrored variants) exchange the axes.
      return ExifOrientation(image) >= 5 ? new[] { image.Height, image.Width } : new[] { image.Width, image.Height };
    }
  }

  public static void Compose(string source, string output, int width, int height,
      float x, float y, float imageWidth, float imageHeight, bool tile, int color) {
    using (var bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb))
    using (var graphics = Graphics.FromImage(bitmap)) {
      graphics.Clear(Color.FromArgb(color & 255, (color >> 8) & 255, (color >> 16) & 255));
      if (!String.IsNullOrEmpty(source)) {
        using (var image = Image.FromFile(source)) {
          var transform = DisplayTransform(ExifOrientation(image));
          if (transform != RotateFlipType.RotateNoneFlipNone) image.RotateFlip(transform);
          graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
          using (var edges = new ImageAttributes()) {
            edges.SetWrapMode(WrapMode.TileFlipXY);
            if (tile) {
              using (var brush = new TextureBrush(image, WrapMode.Tile)) {
                brush.ScaleTransform(imageWidth / image.Width, imageHeight / image.Height);
                brush.TranslateTransform(x, y, MatrixOrder.Append);
                graphics.FillRectangle(brush, 0, 0, width, height);
              }
            } else {
              var destination = new[] { new PointF(x, y), new PointF(x + imageWidth, y), new PointF(x, y + imageHeight) };
              graphics.DrawImage(image, destination, new RectangleF(0, 0, image.Width, image.Height), GraphicsUnit.Pixel, edges);
            }
          }
        }
      }
      bitmap.Save(output, ImageFormat.Png);
    }
  }
}
'@
  }

  $desktopKey = 'HKCU:\Control Panel\Desktop'

  function Get-Status($monitorCount) {
    $p = Get-ItemProperty -Path $desktopKey -ErrorAction SilentlyContinue
    $transcoded = Join-Path $env:APPDATA 'Microsoft\Windows\Themes\TranscodedWallpaper'
    $tc = $null
    if (Test-Path $transcoded) {
      $f = Get-Item $transcoded
      $tc = @{ bytes = $f.Length; modified = $f.LastWriteTime.ToString('o') }
    }
    return @{
      wallpaperStyle = "$($p.WallpaperStyle)"
      tileWallpaper  = "$($p.TileWallpaper)"
      wallpaper      = "$($p.WallPaper)"
      monitors       = $monitorCount
      transcoded     = $tc
    }
  }

  function Get-ActivePaths {
    $paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($id in [WspNative]::ActivePaths()) {
      if (-not $paths.Add($id)) { throw "Duplicate active monitor path: $id" }
    }
    if (-not $paths.Count) { throw 'Empty active desktop path set' }
    return ,$paths
  }

  function Get-Monitors([switch]$WithWallpaper) {
    # Bracket the COM walk. Retain a first-sample failure so the receipt can
    # identify the historical device whose E_FAIL could not be classified.
    $sampleError = $null
    try { $before = Get-ActivePaths } catch { $sampleError = $_.Exception.Message }
    $records = [DesktopMonitors]::Read([bool]$WithWallpaper)
    try { $after = Get-ActivePaths } catch { $sampleError = $_.Exception.Message }
    $ids = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $list = @()
    $failed = @()
    foreach ($monitor in $records) {
      $hr = $monitor.RectResult
      $id = $monitor.Id
      if ($hr -eq 1) { continue } # S_FALSE: disconnected
      if ($hr -eq -2147467259) { $failed += $id; continue } # E_FAIL: confirm below
      if ($hr -ne 0) { throw ('GetMonitorRECT({0}): HRESULT 0x{1:X8}' -f $id, $hr) }
      $r = $monitor.Bounds
      if ($r.Right -le $r.Left -or $r.Bottom -le $r.Top) { continue }
      if (-not $ids.Add($id)) { throw "Duplicate wallpaper display: $id" }
      $list += @{
        index = $monitor.Index; id = $id; active = $true
        x = $r.Left; y = $r.Top; width = ($r.Right - $r.Left); height = ($r.Bottom - $r.Top)
      }
      if ($WithWallpaper) { $list[-1].wallpaper = $monitor.Wallpaper }
    }
    $issue = if ($sampleError) {
      "Active desktop enumeration failed: $sampleError"
    } elseif (-not $before.SetEquals($after)) {
      "QueryDisplayConfig active paths changed: [$($before -join ', ')] -> [$($after -join ', ')]"
    } else {
      foreach ($id in $failed) {
        if ($after.Contains($id)) { throw "GetMonitorRECT($id): HRESULT 0x80004005 on active display" }
      }
      if (-not $ids.SetEquals($after)) {
        "QueryDisplayConfig active paths [$($after -join ', ')] disagree with wallpaper rectangles"
      }
    }
    if ($issue) {
      $observed = ($records | ForEach-Object { 'GetMonitorRECT({0}): HRESULT 0x{1:X8}' -f $_.Id, $_.RectResult }) -join '; '
      throw "$issue. $observed"
    }
    return ,$list
  }

  function Get-Desktop {
    $options = [DesktopMonitors]::ReadOptions()
    $monitors = Get-Monitors -WithWallpaper
    if ($monitors.Count -eq 0) { throw 'No active wallpaper displays' }
    return @{ position = $options[0]; color = $options[1]; flags = $options[2]; monitors = $monitors }
  }

  function Read-Plan([string]$file) {
    return ([IO.File]::ReadAllText($file) | ConvertFrom-Json)
  }

  function Wait-WinRt($operation, [type]$resultType) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    if (-not $script:winRtTaskMethods) {
      $script:winRtTaskMethods = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1
      })
    }
    if ($resultType) {
      $method = $script:winRtTaskMethods | Where-Object { $_.IsGenericMethodDefinition } | Select-Object -First 1
      $task = $method.MakeGenericMethod($resultType).Invoke($null, @($operation))
    } else {
      $method = $script:winRtTaskMethods | Where-Object { -not $_.IsGenericMethodDefinition } | Select-Object -First 1
      $task = $method.Invoke($null, @($operation))
    }
    if (-not $task.Wait(12000)) { throw 'The Windows lock screen API timed out' }
    if ($resultType) { return $task.Result }
  }

  function Invoke-Action([string]$Act, [string]$Img, [string]$Plan) {
    try {
      switch ($Act) {
        'writerIdentity' {
          $self = [Diagnostics.Process]::GetCurrentProcess()
          try { return @{ ok = $true; writerPid = $self.Id; writerCreated = [string]$self.StartTime.ToFileTimeUtc() } }
          finally { $self.Dispose() }
        }
        'desktop' {
          return @{ ok = $true; desktop = (Get-Desktop) }
        }
        'measure' {
          $size = [DesktopMonitors]::Measure($Img)
          return @{ ok = $true; width = $size[0]; height = $size[1] }
        }
        'compose' {
          $planData = Read-Plan $Plan
          foreach ($job in $planData.jobs) {
            [DesktopMonitors]::Compose($job.source, $job.output, $job.width, $job.height,
              $job.x, $job.y, $job.imageWidth, $job.imageHeight, $job.tile, $job.color)
          }
          return @{ ok = $true }
        }
        'batch' {
          $planData = Read-Plan $Plan
          $expected = $planData.before
          function Assert-Desktop {
            try { $actual = Get-Desktop }
            catch { $_.Exception.Data['snapshotFailed'] = $true; throw }
            if (($actual.flags -band 6) -ne 0 -or $actual.position -ne $expected.position -or
                $actual.color -ne $expected.color -or $actual.monitors.Count -ne $expected.monitors.Count) {
              throw 'Desktop settings or display layout changed'
            }
            foreach ($monitor in $expected.monitors) {
              $matchesById = @($actual.monitors | Where-Object { $_.id -ceq $monitor.id })
              if (-not $monitor.id -or $matchesById.Count -ne 1) { throw 'Display identity changed' }
              $m = $matchesById[0]
              if ($m.wallpaper -ne $monitor.wallpaper -or $m.x -ne $monitor.x -or $m.y -ne $monitor.y -or
                  $m.width -ne $monitor.width -or $m.height -ne $monitor.height) { throw 'Desktop changed' }
            }
            return $actual
          }
          try {
            foreach ($change in $planData.changes) {
              $target = @($expected.monitors | Where-Object { $_.id -ceq $change.id })
              if ($target.Count -ne 1 -or -not $change.id) { throw 'Invalid target display' }
              if ($change.wallpaper -and -not (Test-Path -LiteralPath $change.wallpaper -PathType Leaf)) {
                throw 'Wallpaper file is no longer available'
              }
              $null = Assert-Desktop
              [DesktopMonitors]::Write($target[0].id, $target[0].wallpaper, $change.wallpaper)
              $target[0].wallpaper = $change.wallpaper
            }
            if ($expected.position -ne $planData.position) {
              $null = Assert-Desktop
              [DesktopMonitors]::SetPosition($planData.position)
              $expected.position = $planData.position
            }
            return @{ ok = $true; desktop = (Assert-Desktop) }
          } catch {
            # The caller owns recovery, including when this process exits without a receipt.
            $code = if ($_.Exception.Data['snapshotFailed']) { 'DESKTOP_UNAVAILABLE' } else { 'DESKTOP_CHANGED' }
            return @{ ok = $false; code = $code; error = $_.Exception.Message }
          }
        }
        'status' {
          $monitors = (Get-Desktop).monitors
          foreach ($m in $monitors) { $m.Remove('wallpaper') }
          return @{ ok = $true; action = 'status'; engine = 'powershell'; status = (Get-Status $monitors.Count); monitors = $monitors }
        }
        'monitors' {
          return @{ ok = $true; action = 'monitors'; monitors = (Get-Monitors) }
        }
        'probe' {
          $res = @{ ok = $false; action = 'probe'; engine = 'winrt'; winrt = $false; error = $null }
          try {
            [void][Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
            [void][Windows.System.UserProfile.LockScreen,Windows.System.UserProfile,ContentType=WindowsRuntime]
            $personalization = [Windows.System.UserProfile.UserProfilePersonalizationSettings,Windows.System.UserProfile,ContentType=WindowsRuntime]
            $res.winrt = $true
            $res.ok = $personalization::IsSupported()
            if (-not $res.ok) { $res.error = 'Windows personalization is unavailable' }
          } catch {
            $res.error = "$($_.Exception.Message)"
          }
          return $res
        }
        'lock' {
          if (-not $Img -or -not (Test-Path -LiteralPath $Img)) {
            return @{ ok = $false; action = 'lock'; error = "file not found: $Img" }
          }
          $full = (Resolve-Path -LiteralPath $Img).Path
          try {
            $storage = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
            [void][Windows.System.UserProfile.LockScreen,Windows.System.UserProfile,ContentType=WindowsRuntime]
            $sf = Wait-WinRt ($storage::GetFileFromPathAsync($full)) $storage
            $setOp = [Windows.System.UserProfile.LockScreen]::SetImageFileAsync($sf)
            Wait-WinRt $setOp
            return @{ ok = $true; action = 'lock'; engine = 'winrt'; image = $full; error = $null }
          } catch {
            return @{
              ok = $false; action = 'lock'; engine = 'winrt'; image = $full
              error = "$($_.Exception.GetBaseException().Message)"
              hint = '锁屏个性化可能被组策略禁用，或当前会话不支持 WinRT'
            }
          }
        }
        default {
          return @{ ok = $false; action = $Act; error = "unknown action: $Act"; engine = 'powershell' }
        }
      }
    } catch {
      return @{ ok = $false; action = $Act; error = "$($_.Exception.Message)"; engine = 'powershell' }
    }
  }

  if ($Action -eq 'worker') {
    Emit @{ ready = $true }
    while ($null -ne ($line = [Console]::In.ReadLine())) {
      if ([string]::IsNullOrWhiteSpace($line)) { continue }
      $reqId = $null
      try {
        $req = $line | ConvertFrom-Json
        $reqId = $req.id
        if ($req.action -eq 'quit') {
          Emit @{ id = $reqId; ok = $true; action = 'quit' }
          break
        }
        $imgArg = if ($null -ne $req.image) { [string]$req.image } else { '' }
        $planArg = if ($null -ne $req.planFile) { [string]$req.planFile } else { '' }
        $res = Invoke-Action ([string]$req.action) $imgArg $planArg
        $res['id'] = $reqId
        Emit $res
      } catch {
        Emit @{ id = $reqId; ok = $false; error = "$($_.Exception.Message)"; engine = 'powershell' }
      }
    }
  } else {
    Emit (Invoke-Action $Action $Image $PlanFile)
  }
} catch {
  Emit @{ ok = $false; action = $Action; error = "$($_.Exception.Message)"; engine = 'powershell' }
}
