# Copies each new portrait video Codex renders (Documents\Codex\...\outputs\<batch>\out\NN-Title-Portrait-Upload.mp4, older batches
# NN-Title-vertical.mp4), with its caption from the batch's POSTING-CAPTIONS.txt, to the Oracle server's video queue. One file per
# numbered video: Portrait-Upload, else vertical, else Portrait-4K. Only finished batches are sent: Codex writes
# DELIVERY-COMPLETE.json (status complete) once every revision and check is done. Each file carries its film key and the batch's
# completion time, so the server shows only the newest finished version of each film. Runs every 5 minutes as the scheduled task
# "IPFX content sync". It only copies: nothing is posted until the owner approves the video on the team Videos page.
# Installed copy: C:\Users\paula\IPFX-tools\content-sync.ps1 (outside AppData so the task can run it).
param([switch]$DryRun)
$ErrorActionPreference = 'Stop'
$root  = Join-Path $HOME 'Documents\Codex'
$tools = Join-Path $HOME 'IPFX-tools'
$sent  = Join-Path $tools 'content-sync-sent.txt'
$logf  = Join-Path $tools 'content-sync.log'
$tmp   = Join-Path $tools 'content-sync-tmp'
$key   = Join-Path $HOME '.ssh\ipfx_hub'
$dest  = 'ubuntu@130.162.185.68:/var/lib/ipfx-content/incoming/'
New-Item -ItemType Directory -Force -Path $tools, $tmp | Out-Null
function Write-Log($m) { Add-Content -Path $logf -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding utf8 }
$done = @{}; if (Test-Path $sent) { Get-Content $sent -Encoding utf8 | ForEach-Object { $done[$_] = 1 } }
$since = (Get-Date).AddDays(-30); $settled = (Get-Date).AddMinutes(-3)
$rank = @{ 'Portrait-Upload' = 1; 'vertical' = 2; 'Portrait-4K' = 3 }
$all = @(Get-ChildItem -Path (Join-Path $root '*\*\outputs\*\out\*.mp4') -File -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -gt $since -and $_.LastWriteTime -lt $settled -and $_.BaseName -match '^(\d{1,3})-.+-(Portrait-Upload|vertical|Portrait-4K)$' } |
  ForEach-Object { [pscustomobject]@{ File = $_; Group = $_.Directory.FullName + '|' + [int]$Matches[1]; Rank = $rank[$Matches[2]] } })
# the best version of each numbered video in each batch
$files = @($all | Group-Object Group | ForEach-Object { ($_.Group | Sort-Object Rank | Select-Object -First 1).File } | Sort-Object LastWriteTime)
$captionCache = @{}; $doneCache = @{}
# when the batch was finished, or $null while Codex is still working on it
function Get-Delivered($dir) {
  if ($doneCache.ContainsKey($dir)) { return $doneCache[$dir] }
  $at = $null; $f = Join-Path $dir 'DELIVERY-COMPLETE.json'
  if (Test-Path $f) {
    try { $j = Get-Content $f -Raw -Encoding utf8 | ConvertFrom-Json } catch { $j = $null }
    if ($j -and (-not $j.status -or $j.status -eq 'complete')) {
      $at = (Get-Item $f).LastWriteTimeUtc
      if ($j.completed_utc) { try { $at = ([datetimeoffset]::Parse([string]$j.completed_utc)).UtcDateTime } catch { } }
    }
  }
  $doneCache[$dir] = $at; return $at
}
function Get-Captions($dir) {
  if ($captionCache.ContainsKey($dir)) { return $captionCache[$dir] }
  $map = @{}
  $f = Get-ChildItem -Path $dir -Filter 'POSTING-CAPTIONS.txt' -File -Recurse -Depth 1 -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($f) {
    $text = (Get-Content $f.FullName -Raw -Encoding utf8) -replace "`r", ''
    foreach ($block in ($text -split "\n\s*\n")) {
      $lines = @($block -split "\n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
      if ($lines.Count -gt 1 -and $lines[0] -match '^(\d{1,3})[.)]\s*(.+)$') { $map[[int]$Matches[1]] = @{ title = $Matches[2]; caption = ($lines[1..($lines.Count - 1)] -join "`n") } }
    }
  }
  $captionCache[$dir] = $map; return $map
}
$n = 0
foreach ($f in $files) {
  $batchDir = $f.Directory.Parent; $batch = $batchDir.Name; $k = "$batch/$($f.Name)"
  if ($done.ContainsKey($k)) { continue }
  $title = ($f.BaseName -replace '-(vertical|Portrait-Upload|Portrait-4K)$', '' -replace '^\d+-', '' -replace '-', ' '); $caption = ''
  if ($f.Name -match '^(\d{1,3})-') { $c = (Get-Captions $batchDir.FullName)[[int]$Matches[1]]; if ($c) { $title = $c.title; $caption = $c.caption } }
  # batch still being made: wait until Codex marks it finished
  $doneAt = Get-Delivered $batchDir.FullName; if (-not $doneAt) { continue }
  # an adaptation made by content-adapt.ps1: the server puts it in the original's place
  $adaptOf = ''; $ar = Join-Path $batchDir.FullName 'ADAPT-REQUEST.json'
  if (Test-Path $ar) { try { $adaptOf = [string](Get-Content $ar -Raw -Encoding utf8 | ConvertFrom-Json).req } catch { } }
  $slug = (($f.BaseName -replace '^\d{1,3}-', '' -replace '-(vertical|Portrait-Upload|Portrait-4K)$', '').ToLower() -replace '[^a-z0-9]+', '-').Trim('-')
  if ($DryRun) { Write-Host "would send $k  [$slug, finished $($doneAt.ToString('o'))]  caption: $($caption.Length) chars"; continue }
  $base = (($batch + '__' + $f.BaseName) -replace '[^A-Za-z0-9_.-]', '_')
  $meta = Join-Path $tmp ($base + '.json')
  [IO.File]::WriteAllText($meta, (@{ key = $k; title = $title; caption = $caption; batch = $batch; file = $f.Name; slug = $slug; completedAt = $doneAt.ToString('o'); adaptOf = $adaptOf } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
  $vid = Join-Path $tmp ($base + '.mp4'); Copy-Item $f.FullName $vid -Force
  try {
    & scp -q -i $key -o BatchMode=yes -o ConnectTimeout=20 $vid $dest; if ($LASTEXITCODE) { throw "video copy failed ($LASTEXITCODE)" }
    & scp -q -i $key -o BatchMode=yes -o ConnectTimeout=20 $meta $dest; if ($LASTEXITCODE) { throw "caption copy failed ($LASTEXITCODE)" }
    Add-Content -Path $sent -Value $k -Encoding utf8; $n++
    Write-Log "sent $k"
  } catch { Write-Log "FAILED $k : $_" } finally { Remove-Item $vid, $meta -Force -ErrorAction SilentlyContinue }
}
if ($n) { Write-Log "$n new video(s) sent" }

# Adapt requests from the Videos page (the ... menu > Adapt with Codex): copy new ones into the local queue and start the
# on-demand task "IPFX Codex adapt" (content-adapt.ps1), which runs them one at a time.
if (-not $DryRun) {
  $aq = Join-Path $tools 'adapt-queue'; $handled = Join-Path $tools 'adapt-handled.txt'
  New-Item -ItemType Directory -Force -Path $aq | Out-Null
  $seen = @{}; if (Test-Path $handled) { Get-Content $handled -Encoding utf8 | ForEach-Object { $seen[$_] = 1 } }
  $ErrorActionPreference = 'Continue'
  $raw = @(& ssh -n -i $key -o BatchMode=yes -o ConnectTimeout=20 ubuntu@130.162.185.68 'for f in /var/lib/ipfx-content/adapt/*.json; do test -f $f && cat $f && echo; done' 2>$null)
  $ErrorActionPreference = 'Stop'
  foreach ($line in $raw) {
    if (-not "$line".Trim()) { continue }
    try { $r = $line | ConvertFrom-Json } catch { continue }
    if ($r.req -notmatch '^[a-f0-9]{12}$' -or $seen.ContainsKey($r.req)) { continue }
    [IO.File]::WriteAllText((Join-Path $aq "$($r.req).json"), $line, (New-Object Text.UTF8Encoding $false))
    Add-Content -Path $handled -Value $r.req -Encoding utf8; $seen[$r.req] = 1
    Write-Log "adapt request $($r.req) queued for $($r.batch)/$($r.file)"
  }
  if (@(Get-ChildItem $aq -Filter '*.json' -ErrorAction SilentlyContinue).Count) {
    $t = Get-ScheduledTask -TaskName 'IPFX Codex adapt' -ErrorAction SilentlyContinue
    if ($t -and $t.State -ne 'Running') { Start-ScheduledTask -TaskName 'IPFX Codex adapt'; Write-Log 'started IPFX Codex adapt' }
  }
}
