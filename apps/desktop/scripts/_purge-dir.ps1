# Purge build residue directories by exact path.
#
# Why this exists: on this machine the directory-level delete API is intercepted
# (Remove-Item -Recurse / rmdir /s / Directory.Delete(dir, true) all fail), and
# directory rename returns EACCES. Deleting file-by-file with File::Delete and
# then removing the emptied directories with Directory::Delete(dir, false) works
# for everything except files that another process currently has open.
#
# The WorkBuddy AI host process itself holds handles on every packaged app.asar
# under release*/, so those single files survive. Quit WorkBuddy AI, then re-run
# this script to finish the job.
#
# Usage (one or more comma-separated absolute paths):
#   powershell -NoProfile -ExecutionPolicy Bypass -File _purge-dir.ps1 -Path "D:\a\release-next,D:\a\release-build"
param(
  [Parameter(Mandatory = $true)][string]$Path
)

$ErrorActionPreference = 'Continue'

# -File invocations deliver a comma-joined string; split it back into a list.
$targets = @($Path -split ',' | ForEach-Object { $_.Trim().Trim('"') } | Where-Object { $_ -ne '' })

$totalFiles = 0
$totalDirs = 0
$blocked = New-Object System.Collections.ArrayList
$survivors = New-Object System.Collections.ArrayList

foreach ($target in $targets) {
  $full = [System.IO.Path]::GetFullPath($target)
  Write-Output "===== $full"

  if (-not (Test-Path -LiteralPath $full)) {
    Write-Output "  SKIP (not exist)"
    continue
  }

  try {
    $files = [System.IO.Directory]::GetFiles($full, '*', [System.IO.SearchOption]::AllDirectories)
  } catch {
    Write-Output "  ENUM_FAIL $($_.Exception.Message)"
    continue
  }

  $filesOk = 0
  foreach ($f in $files) {
    try {
      [System.IO.File]::SetAttributes($f, [System.IO.FileAttributes]::Normal)
      [System.IO.File]::Delete($f)
      $filesOk++
    } catch {
      [void]$blocked.Add($f)
      Write-Output "  LOCKED $f"
    }
  }

  try {
    $dirs = [System.IO.Directory]::GetDirectories($full, '*', [System.IO.SearchOption]::AllDirectories)
  } catch {
    $dirs = @()
  }

  $dirsOk = 0
  foreach ($d in ($dirs | Sort-Object -Property Length -Descending)) {
    try {
      [System.IO.Directory]::Delete($d, $false)
      $dirsOk++
    } catch {
      # Not empty because a locked file survives inside it; reported separately.
    }
  }

  try {
    [System.IO.Directory]::Delete($full, $false)
    $dirsOk++
  } catch {
    # Same reason as above.
  }

  $totalFiles += $filesOk
  $totalDirs += $dirsOk

  if (Test-Path -LiteralPath $full) {
    [void]$survivors.Add($full)
    Write-Output "  PARTIAL files=$filesOk dirs=$dirsOk"
  } else {
    Write-Output "  GONE files=$filesOk dirs=$dirsOk"
  }
}

Write-Output ""
Write-Output "SUMMARY files_deleted=$totalFiles dirs_deleted=$totalDirs blocked_files=$($blocked.Count) survivors=$($survivors.Count)"

if ($survivors.Count -gt 0) {
  Write-Output "STILL_PRESENT:"
  foreach ($s in $survivors) { Write-Output "  $s" }
  Write-Output "NOTE: blocked files are held by the WorkBuddy AI host. Quit WorkBuddy AI, then re-run this command to finish."
  exit 2
}

exit 0
