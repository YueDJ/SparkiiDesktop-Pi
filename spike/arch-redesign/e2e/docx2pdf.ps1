param([string]$docx, [string]$pdf)
if (Test-Path -LiteralPath $pdf) { Remove-Item -LiteralPath $pdf -Force }
$ok = $false
for ($i = 1; $i -le 3 -and -not $ok; $i++) {
  try {
    $app = New-Object -ComObject KWPS.Application
    $app.Visible = $false
    $app.DisplayAlerts = 0
    $doc = $app.Documents.Open($docx)
    if ($null -eq $doc) { Write-Output ("attempt " + $i + ": doc null"); Start-Sleep -Seconds 2; continue }
    $doc.ExportAsFixedFormat($pdf, 17)
    $doc.Close(0)
    $ok = Test-Path -LiteralPath $pdf
  } catch {
    Write-Output ("attempt " + $i + " failed: " + $_.Exception.Message)
    Start-Sleep -Seconds 2
  } finally {
    if ($app) { try { $app.Quit() } catch {} }
  }
}
if ($ok) { Write-Output ("pdf-bytes: " + (Get-Item -LiteralPath $pdf).Length) } else { Write-Output "PDF MISSING" }
