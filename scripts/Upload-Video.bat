@echo off
rem Frames Productions - film uploader. Double-click: a window opens where you
rem choose (or drag in) the film, type the name viewers will see, and upload.
rem The film is converted, encrypted and uploaded; a bar shows the progress.
setlocal
set "SELF=%~f0"
set "VIDEO=%~1"
powershell -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -Command "try { $s=[IO.File]::ReadAllText($env:SELF); Invoke-Expression $s.Substring($s.IndexOf('#PS'+'-START')) } catch { Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.MessageBox]::Show('The uploader could not start. Please send a screenshot of this message.' + [Environment]::NewLine + [Environment]::NewLine + $_.ToString(), 'Frames Productions uploader') | Out-Null }"
exit /b
#PS-START
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
[System.Windows.Forms.Application]::EnableVisualStyles()

$Site = '__SITE_URL__'
$AppDir = Join-Path $env:LOCALAPPDATA 'VideoVault'
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
$PwFile = Join-Path $AppDir 'admin.pw'
$ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession

# Keeps the computer awake while converting/uploading.
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class VVPower {
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint f);
  public static void StayAwake() { SetThreadExecutionState(0x80000001u); }  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
  public static void Normal() { SetThreadExecutionState(0x80000000u); }     // ES_CONTINUOUS
}
'@

# All changing state lives in one table (event handlers can then update it safely).
$S = @{ Phase = 'idle'; File = $null; Existing = @() }

# ------------------------------------------------------------------ look
$cBg = [Drawing.Color]::FromArgb(15, 17, 21)
$cPanel = [Drawing.Color]::FromArgb(32, 36, 45)
$cText = [Drawing.Color]::FromArgb(232, 234, 239)
$cMuted = [Drawing.Color]::FromArgb(154, 161, 174)
$cAccent = [Drawing.Color]::FromArgb(21, 151, 214)
$cOk = [Drawing.Color]::FromArgb(62, 207, 142)
$cErr = [Drawing.Color]::FromArgb(239, 91, 91)
$fNormal = New-Object Drawing.Font('Segoe UI', 10)
$fBig = New-Object Drawing.Font('Segoe UI', 14, [Drawing.FontStyle]::Bold)
$fPct = New-Object Drawing.Font('Segoe UI', 20, [Drawing.FontStyle]::Bold)
$W = 560

function New-Ctl($type, $y, $h, $text) {
  $c = New-Object "System.Windows.Forms.$type"
  $c.Location = New-Object Drawing.Point(20, $y)
  $c.Size = New-Object Drawing.Size(($W - 40), $h)
  if ($text) { $c.Text = $text }
  $c.Font = $fNormal
  $c.ForeColor = $cText
  return $c
}

$form = New-Object Windows.Forms.Form
$form.Text = 'Frames Productions - העלאת סרט'
$form.ClientSize = New-Object Drawing.Size($W, 650)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
$form.BackColor = $cBg
$form.RightToLeft = 'Yes'
$form.RightToLeftLayout = $true
$form.AllowDrop = $true
$form.TopMost = $true

$logo = New-Ctl 'PictureBox' 8 72
$logo.SizeMode = 'Zoom'
try {
  $wc = New-Object Net.WebClient
  $logo.Image = [Drawing.Image]::FromStream((New-Object IO.MemoryStream(, $wc.DownloadData("$Site/logo.png"))))
} catch {}

$title = New-Ctl 'Label' 82 30 'העלאת סרט לאתר'
$title.Font = $fBig
$title.TextAlign = 'MiddleCenter'

$drop = New-Ctl 'Label' 118 90 "גררו לכאן את קובץ הסרט`nאו לחצו כאן כדי לבחור אותו"
$drop.TextAlign = 'MiddleCenter'
$drop.BackColor = $cPanel
$drop.Cursor = 'Hand'
$drop.AllowDrop = $true
$drop.Add_Paint({
  param($sender, $e)
  $pen = New-Object Drawing.Pen($cMuted, 2)
  $pen.DashStyle = 'Dash'
  $e.Graphics.DrawRectangle($pen, 1, 1, $sender.Width - 3, $sender.Height - 3)
  $pen.Dispose()
})

$nameLbl = New-Ctl 'Label' 216 22 'שם הסרט, כפי שהצופים יראו אותו'
$nameLbl.ForeColor = $cMuted
$nameBox = New-Ctl 'TextBox' 238 30
$nameBox.Font = New-Object Drawing.Font('Segoe UI', 11)
$nameBox.BackColor = $cPanel
$nameBox.BorderStyle = 'FixedSingle'

$descLbl = New-Ctl 'Label' 276 22 'תקציר או טקסט לצופים (לא חובה)'
$descLbl.ForeColor = $cMuted
$descBox = New-Ctl 'TextBox' 298 66
$descBox.Multiline = $true
$descBox.ScrollBars = 'Vertical'
$descBox.BackColor = $cPanel
$descBox.BorderStyle = 'FixedSingle'

$posterBtn = New-Object Windows.Forms.Button
$posterBtn.Location = New-Object Drawing.Point(20, 372)
$posterBtn.Size = New-Object Drawing.Size(190, 32)
$posterBtn.Text = 'בחירת פוסטר (לא חובה)'
$posterBtn.Font = $fNormal
$posterBtn.ForeColor = $cText
$posterBtn.FlatStyle = 'Flat'
$posterBtn.FlatAppearance.BorderColor = $cMuted
$posterBtn.Cursor = 'Hand'
$posterLbl = New-Object Windows.Forms.Label
$posterLbl.Location = New-Object Drawing.Point(218, 372)
$posterLbl.Size = New-Object Drawing.Size(($W - 238), 32)
$posterLbl.TextAlign = 'MiddleLeft'
$posterLbl.Font = $fNormal
$posterLbl.ForeColor = $cMuted
$posterLbl.Text = 'לא נבחרה תמונה'
$posterBtn.Add_Click({
  $dlg = New-Object Windows.Forms.OpenFileDialog
  $dlg.Title = 'בחירת פוסטר או תמונה לסרט'
  $dlg.Filter = 'תמונות|*.jpg;*.jpeg;*.png;*.webp;*.bmp|כל הקבצים|*.*'
  if ($dlg.ShowDialog($form) -eq 'OK') {
    $S.Poster = $dlg.FileName
    $posterLbl.Text = [IO.Path]::GetFileName($dlg.FileName)
    $posterLbl.ForeColor = $cText
  }
})

$go = New-Ctl 'Button' 416 44 'העלאה'
$go.Font = New-Object Drawing.Font('Segoe UI', 11, [Drawing.FontStyle]::Bold)
$go.FlatStyle = 'Flat'
$go.FlatAppearance.BorderSize = 0
$go.BackColor = $cAccent
$go.ForeColor = [Drawing.Color]::White
$go.Cursor = 'Hand'
$go.Enabled = $false

$bar = New-Ctl 'ProgressBar' 472 22
$bar.Style = 'Continuous'
$bar.Maximum = 1000
$bar.RightToLeftLayout = $true
$bar.Visible = $false

$pct = New-Ctl 'Label' 498 40 ''
$pct.Font = $fPct
$pct.TextAlign = 'MiddleCenter'

$status = New-Ctl 'Label' 540 50 'מתחבר לאתר...'
$status.ForeColor = $cMuted
$status.TextAlign = 'TopCenter'

$openAdmin = New-Ctl 'Button' 596 40 'פתיחת דף הניהול ליצירת קודים'
$openAdmin.FlatStyle = 'Flat'
$openAdmin.FlatAppearance.BorderColor = $cMuted
$openAdmin.Visible = $false
$openAdmin.Add_Click({ Start-Process "$Site/admin" })

$form.Controls.AddRange(@($logo, $title, $drop, $nameLbl, $nameBox, $descLbl, $descBox, $posterBtn, $posterLbl, $go, $bar, $pct, $status, $openAdmin))

function Say($text, $color) {
  $status.Text = $text
  if ($color) { $status.ForeColor = $color } else { $status.ForeColor = $cMuted }
  [Windows.Forms.Application]::DoEvents()
}
function Show-Error($text) {
  Say $text $cErr
  [Windows.Forms.MessageBox]::Show($form, $text, 'העלאת סרט', 'OK', 'Error', 'Button1', 'RtlReading,RightAlign') | Out-Null
}
function Set-Busy($busy) {
  $drop.Enabled = -not $busy
  $nameBox.Enabled = -not $busy
  $descBox.Enabled = -not $busy
  $posterBtn.Enabled = -not $busy
  $go.Enabled = (-not $busy) -and $S.File -and $nameBox.Text.Trim()
}
function Fmt-Gb($b) { '{0:N2} GB' -f ($b / 1GB) }
function Fmt-Left($sec) {
  if ($sec -lt 60) { return 'פחות מדקה' }
  $m = [int][Math]::Round($sec / 60)
  if ($m -lt 60) { return "$m דקות" }
  return ('{0}:{1:00} שעות' -f [Math]::Floor($m / 60), ($m % 60))
}
function Set-Progress($fraction, $stage, $detail) {
  $f = [Math]::Max(0, [Math]::Min(1, $fraction))
  $bar.Visible = $true
  $bar.Value = [int]($f * 1000)
  $pct.Text = ('{0}%' -f [int][Math]::Floor($f * 100))
  Say "$stage`n$detail"
}
function Left-Text($fraction, $since) {
  $el = ((Get-Date) - $since).TotalSeconds
  if ($fraction -lt 0.01 -or $el -lt 5) { return 'מחשב כמה זמן נשאר...' }
  return 'נותרו בערך ' + (Fmt-Left ($el * (1 - $fraction) / $fraction))
}

# ------------------------------------------------------------------ password / login
function Unprotect($sec) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
function Try-Login($pw) {
  $body = [Text.Encoding]::UTF8.GetBytes((@{ password = $pw } | ConvertTo-Json -Compress))
  try {
    Invoke-RestMethod -Uri "$Site/api/admin/login" -Method Post -Body $body -ContentType 'application/json; charset=utf-8' -WebSession $ws | Out-Null
    return $true
  } catch {
    if ($_.Exception.Response -and ([int]$_.Exception.Response.StatusCode -eq 401)) { return $false }
    throw "אין חיבור לאתר ($Site). בדקו את החיבור לאינטרנט ונסו שוב."
  }
}
function Ask-Password($msg) {
  $d = New-Object Windows.Forms.Form
  $d.Text = 'סיסמת מנהל'
  $d.ClientSize = New-Object Drawing.Size(400, 170)
  $d.StartPosition = 'CenterParent'
  $d.FormBorderStyle = 'FixedDialog'
  $d.MaximizeBox = $false; $d.MinimizeBox = $false
  $d.RightToLeft = 'Yes'; $d.RightToLeftLayout = $true
  $d.BackColor = $cBg
  $l = New-Object Windows.Forms.Label
  $l.Text = $msg; $l.Font = $fNormal; $l.ForeColor = $cText
  $l.Location = New-Object Drawing.Point(20, 15); $l.Size = New-Object Drawing.Size(360, 45)
  $t = New-Object Windows.Forms.TextBox
  $t.UseSystemPasswordChar = $true; $t.Font = New-Object Drawing.Font('Segoe UI', 11)
  $t.RightToLeft = 'No'
  $t.Location = New-Object Drawing.Point(20, 65); $t.Size = New-Object Drawing.Size(360, 30)
  $ok = New-Object Windows.Forms.Button
  $ok.Text = 'אישור'; $ok.DialogResult = 'OK'; $ok.Font = $fNormal
  $ok.FlatStyle = 'Flat'; $ok.FlatAppearance.BorderSize = 0; $ok.BackColor = $cAccent; $ok.ForeColor = [Drawing.Color]::White
  $ok.Location = New-Object Drawing.Point(20, 115); $ok.Size = New-Object Drawing.Size(170, 36)
  $no = New-Object Windows.Forms.Button
  $no.Text = 'ביטול'; $no.DialogResult = 'Cancel'; $no.Font = $fNormal; $no.ForeColor = $cText; $no.FlatStyle = 'Flat'
  $no.Location = New-Object Drawing.Point(210, 115); $no.Size = New-Object Drawing.Size(170, 36)
  $d.Controls.AddRange(@($l, $t, $ok, $no))
  $d.AcceptButton = $ok; $d.CancelButton = $no
  $d.TopMost = $true
  if ($d.ShowDialog($form) -ne 'OK') { return $null }
  return $t.Text
}
function Login {
  if (Test-Path $PwFile) {
    try {
      $saved = ConvertTo-SecureString ((Get-Content -Raw $PwFile).Trim())
      if (Try-Login (Unprotect $saved)) { return $true }
    } catch { if ("$_" -like '*אין חיבור*') { throw } }
  }
  $msg = 'הקלידו את סיסמת המנהל של האתר. היא תישמר במחשב הזה ולא תתבקש שוב.'
  while ($true) {
    $pw = Ask-Password $msg
    if ($null -eq $pw) { return $false }
    if (-not $pw) { continue }
    if (Try-Login $pw) {
      $sec = ConvertTo-SecureString $pw -AsPlainText -Force
      ($sec | ConvertFrom-SecureString) | Set-Content -Path $PwFile -Encoding ASCII
      return $true
    }
    $msg = 'הסיסמה שגויה. נסו שוב.'
  }
}
function Refresh-Existing {
  $S.Existing = @((Invoke-RestMethod -Uri "$Site/api/admin/videos" -WebSession $ws).videos | ForEach-Object { $_.name })
}

# ------------------------------------------------------------------ choosing the file
$VideoExt = @('.mp4', '.mov', '.mkv', '.avi', '.m4v', '.wmv', '.webm', '.mts', '.m2ts', '.mpg', '.mpeg', '.ts', '.mxf', '.3gp', '.flv')
$ImageExt = @('.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.heic', '.tif', '.tiff')
function Pick-File($path) {
  if (-not $path -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
  $fi = Get-Item -LiteralPath $path
  $ext = $fi.Extension.ToLower()
  if ($ImageExt -contains $ext) {
    Show-Error "זה קובץ תמונה ולא סרט.`nאת קובץ הסרט גוררים לריבוע המקווקו. פוסטר בוחרים בכפתור ""בחירת פוסטר""."
    return
  }
  if (($VideoExt -notcontains $ext) -and ($fi.Name -ine 'index.m3u8')) {
    $a = [Windows.Forms.MessageBox]::Show($form, "הקובץ $($fi.Name) לא נראה כמו קובץ וידאו.`nלהשתמש בו בכל זאת?", 'העלאת סרט', 'YesNo', 'Question', 'Button2', 'RtlReading,RightAlign')
    if ($a -ne 'Yes') { return }
  }
  $S.File = $fi
  $S.Prepared = ($fi.Name -ieq 'index.m3u8') -and (Test-Path -LiteralPath (Join-Path $fi.DirectoryName 'enc.key'))
  if ($S.Prepared) {
    $drop.Text = "תיקייה מוכנה: $($fi.Directory.Name)`n(לחצו כדי להחליף)"
    if (-not $nameBox.Text.Trim()) { $nameBox.Text = $fi.Directory.Name }
  } else {
    $drop.Text = "$($fi.Name)`n$(Fmt-Gb $fi.Length)   ·   לחצו כדי להחליף"
    $nameBox.Text = [IO.Path]::GetFileNameWithoutExtension($fi.Name)
  }
  $drop.ForeColor = $cText
  $pct.Text = ''; $bar.Visible = $false; $openAdmin.Visible = $false
  Say 'בדקו את שם הסרט ולחצו "העלאה".'
  Set-Busy $false
  $nameBox.Focus() | Out-Null
  $nameBox.SelectAll()
}
$drop.Add_Click({
  $dlg = New-Object Windows.Forms.OpenFileDialog
  $dlg.Title = 'בחירת הסרט להעלאה'
  $dlg.Filter = 'קובצי וידאו|*.mp4;*.mov;*.mkv;*.avi;*.m4v;*.wmv;*.webm;*.mts;*.m2ts;index.m3u8|כל הקבצים|*.*'
  if ($dlg.ShowDialog($form) -eq 'OK') { Pick-File $dlg.FileName }
})
$onDragEnter = {
  param($sender, $e)
  if ($S.Phase -eq 'idle' -and $e.Data.GetDataPresent([Windows.Forms.DataFormats]::FileDrop)) {
    $e.Effect = 'Copy'; $drop.BackColor = [Drawing.Color]::FromArgb(20, 60, 85)
  } else { $e.Effect = 'None' }
}
$onDragLeave = { $drop.BackColor = $cPanel }
$onDragDrop = {
  param($sender, $e)
  $drop.BackColor = $cPanel
  $files = $e.Data.GetData([Windows.Forms.DataFormats]::FileDrop)
  if ($files -and $files.Count) { Pick-File $files[0] }
}
foreach ($c in @($form, $drop)) { $c.Add_DragEnter($onDragEnter); $c.Add_DragLeave($onDragLeave); $c.Add_DragDrop($onDragDrop) }
$nameBox.Add_TextChanged({ Set-Busy ($S.Phase -ne 'idle') })

# ------------------------------------------------------------------ the work
function Slug($text) {
  $b = $text.ToLower() -replace '[^a-z0-9_-]+', '-' -replace '^[-_]+|[-_]+$', ''
  if ($b.Length -gt 30) { $b = $b.Substring(0, 30).TrimEnd('-', '_') }
  if (-not $b) { $b = 'film-' + (Get-Date -Format 'yyyyMMdd') }
  $n = $b; $i = 2
  while ($S.Existing -contains $n) { $n = "$b-$i"; $i++ }
  return $n
}
function Q([string]$a) {
  if ($a -notmatch '[\s"]') { return $a }
  return '"' + ($a -replace '"', '\"') + '"'
}

function Start-Work {
  $fi = $S.File
  $S.Title = $nameBox.Text.Trim()
  $S.Desc = $descBox.Text.Trim()
  Set-Busy $true
  $openAdmin.Visible = $false
  try { Refresh-Existing } catch { Show-Error 'אין חיבור לאתר. בדקו את החיבור לאינטרנט ונסו שוב.'; Set-Busy $false; return }
  [VVPower]::StayAwake()

  if ($S.Prepared) {
    $S.Work = $fi.DirectoryName
    $S.Name = Slug $fi.Directory.Name
    Start-Upload
    return
  }
  $sha = [Security.Cryptography.SHA1]::Create()
  $hb = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("$($fi.FullName)|$($fi.Length)|$($fi.LastWriteTimeUtc.Ticks)"))
  $S.Work = Join-Path $AppDir ('work\' + (([BitConverter]::ToString($hb) -replace '-', '').Substring(0, 10)).ToLower())
  $S.Marker = Join-Path $S.Work 'converted.txt'
  if (Test-Path $S.Marker) {
    # converted earlier (the upload was interrupted): go straight to uploading
    $S.Name = (Get-Content -Raw $S.Marker).Trim()
    Start-Upload
    return
  }
  $ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
  $fp = Get-Command ffprobe -ErrorAction SilentlyContinue
  if (-not $ff -or -not $fp) {
    Show-Error "התוכנה ffmpeg לא מותקנת במחשב, והיא נדרשת להכנת הסרט.`nפתחו PowerShell והריצו:  winget install Gyan.FFmpeg`nואז פתחו את הכלי מחדש."
    Stop-Work; return
  }
  $S.Name = Slug ([IO.Path]::GetFileNameWithoutExtension($fi.Name))
  if (Test-Path $S.Work) { Remove-Item -Recurse -Force $S.Work }
  New-Item -ItemType Directory -Force -Path $S.Work | Out-Null

  $ErrorActionPreference = 'Continue'
  $dur = & $fp.Source -v error -show_entries format=duration -of 'default=nw=1:nk=1' $fi.FullName 2>$null | Select-Object -First 1
  $ErrorActionPreference = 'Stop'
  $d = 0.0
  [void][double]::TryParse("$dur", [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d)
  $S.Dur = $d
  if ($S.Dur -le 0) { Show-Error 'לא הצלחתי לקרוא את הקובץ. ודאו שזה קובץ וידאו תקין.'; Stop-Work; return }

  $keyBytes = New-Object byte[] 16
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($keyBytes)
  $keyFile = Join-Path $S.Work 'enc.key'
  [IO.File]::WriteAllBytes($keyFile, $keyBytes)
  [IO.File]::WriteAllText((Join-Path $S.Work 'keyinfo.txt'), "key`n$keyFile`n", (New-Object Text.UTF8Encoding($false)))

  $ffArgs = @(
    '-hide_banner', '-nostats', '-y', '-i', $fi.FullName,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-maxrate', '6M', '-bufsize', '12M', '-pix_fmt', 'yuv420p',
    '-vf', "scale=-2:'min(1080,ih)'",
    '-force_key_frames', 'expr:gte(t,n_forced*6)',
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
    '-hls_key_info_file', 'keyinfo.txt',
    '-hls_segment_filename', 'seg_%05d.ts',
    '-progress', 'progress.txt',
    'index.m3u8'
  )
  $psi = New-Object Diagnostics.ProcessStartInfo($ff.Source)
  $psi.Arguments = ($ffArgs | ForEach-Object { Q $_ }) -join ' '
  $psi.WorkingDirectory = $S.Work
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['FFREPORT'] = 'file=ffmpeg-log.txt:level=16'
  $S.Proc = [Diagnostics.Process]::Start($psi)
  $S.Since = Get-Date
  $S.Phase = 'convert'
  Set-Progress 0 'שלב 1 מתוך 2: הכנת הסרט (המרה והצפנה)' 'זה השלב הארוך. אפשר להמשיך לעבוד במחשב, רק לא לסגור את החלון.'
}

function Read-Tail($path, $n) {
  try {
    $fs = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
    try {
      $start = [Math]::Max(0, $fs.Length - $n)
      [void]$fs.Seek($start, 'Begin')
      $buf = New-Object byte[] ([int]($fs.Length - $start))
      [void]$fs.Read($buf, 0, $buf.Length)
      return [Text.Encoding]::UTF8.GetString($buf)
    } finally { $fs.Dispose() }
  } catch { return '' }
}

function Tick-Convert {
  $t = Read-Tail (Join-Path $S.Work 'progress.txt') 4000
  $m = [regex]::Matches($t, 'out_time_(?:us|ms)=(\d+)')   # both are microseconds
  $f = 0.0
  if ($m.Count) { $f = ([double]$m[$m.Count - 1].Groups[1].Value) / 1e6 / $S.Dur }
  if (-not $S.Proc.HasExited) {
    Set-Progress $f 'שלב 1 מתוך 2: הכנת הסרט (המרה והצפנה)' (Left-Text $f $S.Since)
    return
  }
  if ($S.Proc.ExitCode -ne 0) {
    $log = Read-Tail (Join-Path $S.Work 'ffmpeg-log.txt') 600
    Stop-Work
    Show-Error "הכנת הסרט נכשלה.`n$log"
    return
  }
  Remove-Item -Force (Join-Path $S.Work 'keyinfo.txt') -ErrorAction SilentlyContinue
  Set-Content -Path $S.Marker -Value $S.Name -Encoding ASCII
  Start-Upload
}

$handler = New-Object Net.Http.HttpClientHandler
$handler.CookieContainer = $ws.Cookies
$http = New-Object Net.Http.HttpClient($handler)
$http.Timeout = [TimeSpan]::FromMinutes(10)

function Start-Upload {
  $segs = @(Get-ChildItem -LiteralPath $S.Work -File | Where-Object { $_.Name -like '*.ts' } | Sort-Object Name)
  $S.Queue = New-Object Collections.ArrayList
  foreach ($x in $segs) { [void]$S.Queue.Add(@{ Path = $x.FullName; Size = $x.Length; Try = 1 }) }
  $k = Get-Item -LiteralPath (Join-Path $S.Work 'enc.key')
  [void]$S.Queue.Add(@{ Path = $k.FullName; Size = $k.Length; Try = 1 })
  $p = Get-Item -LiteralPath (Join-Path $S.Work 'index.m3u8')
  $S.Last = @{ Path = $p.FullName; Size = $p.Length; Try = 1 }   # the playlist goes last
  $S.Total = $p.Length
  foreach ($x in $S.Queue) { $S.Total += $x.Size }
  $S.Sent = 0
  $S.Active = New-Object Collections.ArrayList
  $S.Since = Get-Date
  $S.Phase = 'upload'
  Set-Progress 0 'שלב 2 מתוך 2: העלאה לאתר' ('0 מתוך ' + (Fmt-Gb $S.Total))
}

function Start-Put($item) {
  $bytes = [IO.File]::ReadAllBytes($item.Path)
  $content = [Net.Http.ByteArrayContent]::new($bytes)
  $uri = "$Site/api/admin/upload/$($S.Name)/" + [IO.Path]::GetFileName($item.Path)
  $item.Task = $http.PutAsync($uri, $content)
  [void]$S.Active.Add($item)
}

function Tick-Upload {
  foreach ($item in @($S.Active)) {
    if (-not $item.Task.IsCompleted) { continue }
    $S.Active.Remove($item)
    $good = ($item.Task.Status -eq 'RanToCompletion') -and $item.Task.Result.IsSuccessStatusCode
    if ($good) { $S.Sent += $item.Size; continue }
    if ($item.Task.Status -eq 'RanToCompletion' -and [int]$item.Task.Result.StatusCode -eq 401) {
      try { if (Login) { $item.Try++; [void]$S.Queue.Insert(0, $item); continue } } catch {}
    }
    if ($item.Try -ge 5) {
      Stop-Work
      Show-Error "ההעלאה נעצרה בגלל בעיית חיבור.`nלחצו שוב על ""העלאה"" עם אותו קובץ: הכלי ימשיך בלי להכין את הסרט מחדש."
      return
    }
    $item.Try++
    [void]$S.Queue.Add($item)
  }
  while ($S.Active.Count -lt 3 -and $S.Queue.Count -gt 0) {
    $next = $S.Queue[0]; $S.Queue.RemoveAt(0)
    Start-Put $next
  }
  $f = $S.Sent / [double]$S.Total
  Set-Progress $f 'שלב 2 מתוך 2: העלאה לאתר' ((Fmt-Gb $S.Sent) + ' מתוך ' + (Fmt-Gb $S.Total) + '   ·   ' + (Left-Text $f $S.Since))
  if ($S.Active.Count -eq 0 -and $S.Queue.Count -eq 0) {
    if ($S.Last) { [void]$S.Queue.Add($S.Last); $S.Last = $null; return }
    Finish-Work
  }
}

# Shrinks the chosen image to at most $max pixels and returns it as JPEG bytes.
function Poster-Bytes($path, $max) {
  $img = [Drawing.Image]::FromFile($path)
  try {
    $scale = [Math]::Min(1.0, [double]$max / [Math]::Max($img.Width, $img.Height))
    $w = [int]([Math]::Round($img.Width * $scale)); $h = [int]([Math]::Round($img.Height * $scale))
    $bmp = New-Object Drawing.Bitmap($w, $h)
    $g = [Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = 'HighQualityBicubic'
    $g.DrawImage($img, 0, 0, $w, $h)
    $g.Dispose()
    $jpeg = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, [long]86)
    $ms = New-Object IO.MemoryStream
    $bmp.Save($ms, $jpeg, $ep)
    $bmp.Dispose()
    return , $ms.ToArray()
  } finally { $img.Dispose() }
}

function Finish-Work {
  $S.Phase = 'idle'
  $timer.Stop()
  [VVPower]::Normal()
  $titleOk = $true
  try {
    $body = [Text.Encoding]::UTF8.GetBytes((@{ title = $S.Title; description = $S.Desc } | ConvertTo-Json -Compress))
    Invoke-RestMethod -Uri "$Site/api/admin/videos/$($S.Name)" -Method Patch -Body $body -ContentType 'application/json; charset=utf-8' -WebSession $ws | Out-Null
  } catch { $titleOk = $false }
  $posterOk = $true
  if ($S.Poster) {
    try {
      $pb = Poster-Bytes $S.Poster 1400
      Invoke-RestMethod -Uri "$Site/api/admin/videos/$($S.Name)/poster" -Method Put -Body $pb -ContentType 'image/jpeg' -WebSession $ws | Out-Null
      $pb = Poster-Bytes $S.Poster 630   # small copy for the WhatsApp link preview
      Invoke-RestMethod -Uri "$Site/api/admin/videos/$($S.Name)/poster?size=og" -Method Put -Body $pb -ContentType 'image/jpeg' -WebSession $ws | Out-Null
    } catch { $posterOk = $false }
  }
  if (-not $S.Prepared) { Remove-Item -Recurse -Force $S.Work -ErrorAction SilentlyContinue }
  Set-Progress 1 '' ''
  $msg = "הסרט ""$($S.Title)"" עלה לאתר ומוכן לצפייה."
  if (-not $titleOk) { $msg += "`nאת שם הסרט והתקציר לא הצלחתי לשמור: אפשר לקבוע אותם בדף הניהול (פרטי הסרט)." }
  if (-not $posterOk) { $msg += "`nאת הפוסטר לא הצלחתי להעלות: אפשר להוסיף אותו בדף הניהול (פרטי הסרט)." }
  Say $msg $cOk
  $openAdmin.Visible = $true
  $S.File = $null
  $S.Poster = $null
  $posterLbl.Text = 'לא נבחרה תמונה'; $posterLbl.ForeColor = $cMuted
  $descBox.Text = ''
  $drop.Text = "גררו לכאן את קובץ הסרט`nאו לחצו כאן כדי לבחור אותו"
  $drop.ForeColor = $cText
  Set-Busy $false
}

function Stop-Work {
  $S.Phase = 'idle'
  $timer.Stop()
  [VVPower]::Normal()
  if ($S.Proc -and -not $S.Proc.HasExited) { try { $S.Proc.Kill() } catch {} }
  $S.Proc = $null
  $pct.Text = ''; $bar.Visible = $false
  Set-Busy $false
}

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 400
$timer.Add_Tick({
  if ($S.InTick) { return }   # a message box is open inside a tick: don't run another one
  $S.InTick = $true
  try {
    if ($S.Phase -eq 'convert') { Tick-Convert }
    elseif ($S.Phase -eq 'upload') { Tick-Upload }
  } catch {
    Stop-Work
    Show-Error ("שגיאה: " + $_.Exception.Message)
  } finally { $S.InTick = $false }
})
$go.Add_Click({
  if (-not $S.File -or -not $nameBox.Text.Trim()) { return }
  try { Start-Work } catch { Show-Error ("שגיאה: " + $_.Exception.Message); Stop-Work; return }
  if ($S.Phase -ne 'idle') { $timer.Start() }
})

$form.Add_FormClosing({
  param($sender, $e)
  if ($S.Phase -ne 'idle') {
    $a = [Windows.Forms.MessageBox]::Show($form, "לעצור את ההעלאה?`nאם תעצרו, אפשר להמשיך אחר כך: פותחים שוב את הכלי ובוחרים את אותו קובץ.", 'העלאת סרט', 'YesNo', 'Warning', 'Button2', 'RtlReading,RightAlign')
    if ($a -ne 'Yes') { $e.Cancel = $true; return }
    Stop-Work
  }
})

$form.Add_Shown({
  $form.Activate()
  $form.TopMost = $false
  try {
    if (-not (Login)) { $form.Close(); return }
    Say 'מחובר. בחרו את הסרט להעלאה.'
    if ($env:VIDEO) { Pick-File $env:VIDEO }
  } catch {
    Show-Error ("$($_.Exception.Message)")
    $form.Close()
  }
})

try {
  [Windows.Forms.Application]::Run($form)
} catch {
  [Windows.Forms.MessageBox]::Show("שגיאה לא צפויה: $($_.Exception.Message)", 'העלאת סרט') | Out-Null
}
