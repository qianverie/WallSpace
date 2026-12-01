param([string]$Action, [string]$Directory)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
if ($Action -eq 'generate') {
  $bitmap = [Drawing.Bitmap]::new(384, 240)
  try {
    $g = [Drawing.Graphics]::FromImage($bitmap)
    try {
      $g.FillRectangle([Drawing.Brushes]::Red, 0, 0, 192, 120)
      $g.FillRectangle([Drawing.Brushes]::Lime, 192, 0, 192, 120)
      $g.FillRectangle([Drawing.Brushes]::Blue, 0, 120, 192, 120)
      $g.FillRectangle([Drawing.Brushes]::Yellow, 192, 120, 192, 120)
    } finally { $g.Dispose() }
    $bitmap.Save((Join-Path $Directory 'quadrants.jpg'), [Drawing.Imaging.ImageFormat]::Jpeg)
    $thumb = [Drawing.Bitmap]::new($bitmap, 32, 20)
    try { $thumb.Save((Join-Path $Directory 'thumb.jpg'), [Drawing.Imaging.ImageFormat]::Jpeg) }
    finally { $thumb.Dispose() }
  } finally { $bitmap.Dispose() }
} elseif ($Action -eq 'sample') {
  $samples = foreach ($job in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
    $frame = [Drawing.Bitmap]::new((Join-Path $Directory $job.name))
    try {
      $pixels = foreach ($point in $job.points) {
        $pixel = $frame.GetPixel($point[0], $point[1])
        ,@($pixel.R, $pixel.G, $pixel.B)
      }
      @{ name = $job.name; width = $frame.Width; height = $frame.Height; pixels = $pixels }
    } finally { $frame.Dispose() }
  }
  ConvertTo-Json -InputObject @($samples) -Compress -Depth 4
}
