@echo off
rem Video Vault - one-click tool: pick a video, it converts, encrypts and uploads it.
rem Double-click this file, or drag a video file onto it.
setlocal
set "SELF=%~f0"
set "VIDEO=%~1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText($env:SELF); Invoke-Expression $s.Substring($s.IndexOf('#PS'+'-START'))"
echo.
pause
exit /b
#PS-START
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Site = '__SITE_URL__'
$AppDir = Join-Path $env:LOCALAPPDATA 'VideoVault'
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
$PwFile = Join-Path $AppDir 'admin.pw'

function Fail($msg) {
  Write-Host ''
  Write-Host "ERROR: $msg" -ForegroundColor Red
  exit 1
}

function Unprotect($sec) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

$ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession

function Try-Login($pw) {
  $body = @{ password = $pw } | ConvertTo-Json -Compress
  try {
    Invoke-RestMethod -Uri "$Site/api/admin/login" -Method Post -Body $body -ContentType 'application/json' -WebSession $ws | Out-Null
    return $true
  } catch {
    if ($_.Exception.Response -and ([int]$_.Exception.Response.StatusCode -eq 401)) { return $false }
    Fail "Could not reach the site ($Site): $($_.Exception.Message)"
  }
}

Write-Host '=== Video Vault uploader ===' -ForegroundColor Cyan

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Fail 'ffmpeg is not installed. In PowerShell run:  winget install Gyan.FFmpeg   then close this window and open the tool again.'
}

# ---- 1. which video
$InFile = $env:VIDEO
if (-not $InFile) {
  Write-Host 'A window opens to choose the video. If you do not see it, look for it in the taskbar.'
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  # An invisible always-on-top owner window forces the picker to appear in front of this console.
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $owner.ShowInTaskbar = $false
  $owner.StartPosition = 'Manual'
  $owner.Location = New-Object System.Drawing.Point(-3000, -3000)
  $owner.Size = New-Object System.Drawing.Size(1, 1)
  $owner.Show()
  $owner.Activate()
  $dlg = New-Object System.Windows.Forms.OpenFileDialog
  $dlg.Title = 'Choose the video to upload'
  $dlg.Filter = 'Video files|*.mp4;*.mov;*.mkv;*.avi;*.m4v;*.wmv;*.webm;*.mts;*.m2ts|Already converted folder (index.m3u8)|index.m3u8|All files|*.*'
  $res = $dlg.ShowDialog($owner)
  $owner.Dispose()
  if ($res -ne [System.Windows.Forms.DialogResult]::OK) { exit 0 }
  $InFile = $dlg.FileName
}
if (-not (Test-Path -LiteralPath $InFile)) { Fail "File not found: $InFile" }
$fi = Get-Item -LiteralPath $InFile
Write-Host ("Video: {0}  ({1:N2} GB)" -f $fi.Name, ($fi.Length / 1GB))

# ---- 2. log in (password is asked once, then stored encrypted for this Windows user)
$ok = $false
if (Test-Path $PwFile) {
  try {
    $saved = ConvertTo-SecureString ((Get-Content -Raw $PwFile).Trim())
    $ok = Try-Login (Unprotect $saved)
  } catch { $ok = $false }
}
while (-not $ok) {
  $sec = Read-Host 'Admin password (nothing shows while you type or paste; asked only once)' -AsSecureString
  $pw = Unprotect $sec
  if (-not $pw) { continue }
  $ok = Try-Login $pw
  if ($ok) {
    ($sec | ConvertFrom-SecureString) | Set-Content -Path $PwFile -Encoding ASCII
    Write-Host 'Password saved on this computer.' -ForegroundColor Green
  } else {
    Write-Host 'Wrong password, try again.' -ForegroundColor Yellow
  }
}

# ---- 3. work folder (a finished conversion of the same file is reused after an interrupted upload)
$existing = @((Invoke-RestMethod -Uri "$Site/api/admin/videos" -WebSession $ws).videos | ForEach-Object { $_.name })
# An already-converted folder (index.m3u8 + enc.key next to it) is uploaded as-is.
$Prepared = ($fi.Name -ieq 'index.m3u8') -and (Test-Path -LiteralPath (Join-Path $fi.DirectoryName 'enc.key'))
if ($Prepared) {
  $Work = $fi.DirectoryName
  $base = $fi.Directory.Name.ToLower() -replace '[^a-z0-9_-]+', '-' -replace '^[-_]+|[-_]+$', ''
  if ($base.Length -gt 30) { $base = $base.Substring(0, 30).TrimEnd('-', '_') }
  if (-not $base) { $base = 'video' }
  $Name = $base
  $i = 2
  while ($existing -contains $Name) { $Name = "$base-$i"; $i++ }
  Write-Host "Already converted folder: uploading it as '$Name' without converting again." -ForegroundColor Green
} else {
$sha = [Security.Cryptography.SHA1]::Create()
$hashBytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("$($fi.FullName)|$($fi.Length)|$($fi.LastWriteTimeUtc.Ticks)"))
$hash = (([BitConverter]::ToString($hashBytes) -replace '-', '').Substring(0, 10)).ToLower()
$Work = Join-Path $AppDir "work\$hash"
$Marker = Join-Path $Work 'converted.txt'

if (Test-Path $Marker) {
  $Name = (Get-Content -Raw $Marker).Trim()
  Write-Host "Found an earlier conversion of this file, skipping straight to upload as '$Name'." -ForegroundColor Green
} else {
  $base = [IO.Path]::GetFileNameWithoutExtension($fi.Name).ToLower() -replace '[^a-z0-9_-]+', '-' -replace '^[-_]+|[-_]+$', ''
  if ($base.Length -gt 30) { $base = $base.Substring(0, 30).TrimEnd('-', '_') }
  if (-not $base) { $base = 'video' }
  $Name = $base
  $i = 2
  while ($existing -contains $Name) { $Name = "$base-$i"; $i++ }

  # ---- 4. convert to encrypted HLS
  if (Test-Path $Work) { Remove-Item -Recurse -Force $Work }
  New-Item -ItemType Directory -Force -Path $Work | Out-Null
  $keyBytes = New-Object byte[] 16
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($keyBytes)
  $KeyFile = Join-Path $Work 'enc.key'
  [IO.File]::WriteAllBytes($KeyFile, $keyBytes)
  $Info = Join-Path $Work 'keyinfo.txt'
  [IO.File]::WriteAllText($Info, "key`n$KeyFile`n", (New-Object Text.UTF8Encoding($false)))

  Write-Host ''
  Write-Host 'Converting. This is the long part (about the length of the video). Do not close this window or let the computer sleep.' -ForegroundColor Cyan
  $ffArgs = @(
    '-hide_banner', '-y', '-i', $InFile,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-maxrate', '6M', '-bufsize', '12M', '-pix_fmt', 'yuv420p',
    '-vf', "scale=-2:'min(1080,ih)'",
    '-force_key_frames', 'expr:gte(t,n_forced*6)',
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
    '-hls_key_info_file', $Info,
    '-hls_segment_filename', (Join-Path $Work 'seg_%05d.ts'),
    (Join-Path $Work 'index.m3u8')
  )
  $ErrorActionPreference = 'Continue'
  & ffmpeg @ffArgs
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($code -ne 0) { Fail 'The conversion failed (see the messages above).' }
  Remove-Item -Force $Info
  Set-Content -Path $Marker -Value $Name -Encoding ASCII
}
}

# ---- 5. upload (segments first, the playlist last, so the video only becomes "ready" when complete)
$segs = @(Get-ChildItem -LiteralPath $Work -File | Where-Object { $_.Name -like '*.ts' } | Sort-Object Name | ForEach-Object { $_.FullName })
$all = $segs + (Join-Path $Work 'enc.key') + (Join-Path $Work 'index.m3u8')
$total = 0
foreach ($f in $all) { $total += (Get-Item -LiteralPath $f).Length }
Write-Host ''
Write-Host ("Uploading '{0}': {1} files, {2:N2} GB" -f $Name, $all.Count, ($total / 1GB)) -ForegroundColor Cyan

$sent = 0
$n = 0
foreach ($f in $all) {
  $leaf = Split-Path $f -Leaf
  $uri = "$Site/api/admin/upload/$Name/$leaf"
  for ($try = 1; ; $try++) {
    try {
      Invoke-WebRequest -Uri $uri -Method Put -InFile $f -WebSession $ws -UseBasicParsing | Out-Null
      break
    } catch {
      if ($try -ge 4) { Fail "Upload of $leaf failed: $($_.Exception.Message)`nRun the tool again and pick the same video: it will continue without converting again." }
      Start-Sleep -Seconds (2 * $try)
    }
  }
  $sent += (Get-Item -LiteralPath $f).Length
  $n++
  Write-Progress -Activity "Uploading $Name" -Status ("{0} / {1} files - {2:N2} / {3:N2} GB" -f $n, $all.Count, ($sent / 1GB), ($total / 1GB)) -PercentComplete ([int](100 * $sent / $total))
}
Write-Progress -Activity "Uploading $Name" -Completed

if (-not $Prepared) { Remove-Item -Recurse -Force $Work }  # never delete a folder the user picked
Write-Host ''
Write-Host "DONE. The video is on the site as '$Name'." -ForegroundColor Green
Write-Host 'Opening the admin page: go to the codes tab to create viewer codes.'
Start-Process "$Site/admin"
