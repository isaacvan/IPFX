# Runs Codex on the owner's "Adapt" requests from the team Videos page, one at a time. Started by content-sync.ps1 through the
# on-demand scheduled task "IPFX Codex adapt" whenever C:\Users\paula\IPFX-tools\adapt-queue has requests.
# For each request: makes outputs\IPFX-ADAPT-<date>-<req> in the Codex video project with ADAPT-REQUEST.json, tells the server
# Codex is working, runs `codex exec` (the engine inside the Codex app, signed in as the owner) with the owner's words, then
# reports done or failed. content-sync.ps1 sends the finished video (once DELIVERY-COMPLETE.json exists) with adaptOf=<req>,
# and the server puts it in the original's place. Installed copy: C:\Users\paula\IPFX-tools\content-adapt.ps1.
$ErrorActionPreference = 'Stop'
$tools = Join-Path $HOME 'IPFX-tools'
$queue = Join-Path $tools 'adapt-queue'; $doneDir = Join-Path $tools 'adapt-done'
$logf  = Join-Path $tools 'content-adapt.log'
$key   = Join-Path $HOME '.ssh\ipfx_hub'
$proj  = Join-Path $HOME 'Documents\Codex\2026-08-27\to-t'
$utf8  = New-Object Text.UTF8Encoding $false
$OutputEncoding = $utf8
New-Item -ItemType Directory -Force -Path $queue, $doneDir | Out-Null
function Write-Log($m) { Add-Content -Path $logf -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding utf8 }
function Set-Status($req, $state, $note) {
  $f = Join-Path $tools "adapt-status-$req.json"
  [IO.File]::WriteAllText($f, (@{ req = $req; state = $state; note = [string]$note } | ConvertTo-Json -Compress), $utf8)
  try { & scp -q -i $key -o BatchMode=yes -o ConnectTimeout=20 $f "ubuntu@130.162.185.68:/var/lib/ipfx-content/adapt-status/$req.json"; if ($LASTEXITCODE) { throw "scp $LASTEXITCODE" } }
  catch { Write-Log "status $state for $req not sent: $_" } finally { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}
$pkg = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1
$exe = if ($pkg) { Join-Path $pkg.InstallLocation 'app\resources\codex.exe' } else { $null }

foreach ($qf in @(Get-ChildItem $queue -Filter '*.json' | Sort-Object LastWriteTime)) {
  $j = Get-Content $qf.FullName -Raw -Encoding utf8 | ConvertFrom-Json
  $req = [string]$j.req
  if ($req -notmatch '^[a-f0-9]{12}$') { Move-Item $qf.FullName $doneDir -Force; continue }
  if (-not $exe -or -not (Test-Path $exe)) { Write-Log "Codex app not found"; Set-Status $req 'failed' 'The Codex app was not found on the PC'; Move-Item $qf.FullName $doneDir -Force; continue }
  $origBatch = Join-Path $proj ("outputs\" + $j.batch)
  $orig = Join-Path $origBatch ("out\" + $j.file)
  if (-not (Test-Path $orig)) { Set-Status $req 'failed' 'The original video file is no longer on the PC'; Move-Item $qf.FullName $doneDir -Force; continue }
  $nn = if ($j.file -match '^(\d{1,3})-') { $Matches[1] } else { '01' }
  $name = ($j.file -replace '^\d{1,3}-', '' -replace '-(vertical|Portrait-Upload|Portrait-4K)\.mp4$', '' -replace '\.mp4$', '')
  $batch = 'IPFX-ADAPT-' + (Get-Date).ToString('yyyy-MM-dd-HHmm') + '-' + $req
  $out = Join-Path $proj ("outputs\" + $batch)
  New-Item -ItemType Directory -Force -Path (Join-Path $out 'out') | Out-Null
  [IO.File]::WriteAllText((Join-Path $out 'ADAPT-REQUEST.json'), (@{ req = $req; original = $j.batch + '/' + $j.file; changes = $j.text; requested_utc = $j.at } | ConvertTo-Json), $utf8)
  Set-Status $req 'working' ''
  Write-Log "adapt $req start: $($j.batch)/$($j.file) -> $batch"
  $prompt = @"
You are adapting one finished IPFX Capital TikTok video at the owner's request.

ORIGINAL
- Video: $orig
- Its delivery folder (captions, scripts, analysis, delivery notes): $origBatch
- The working files from when it was made are under the work folder of this project; the delivery folder's analysis files (campaign.json, delivery-report.md) point to its sources.
- Current caption: $($j.caption)

THE OWNER'S CHANGES (their own words, typed on the team Videos page):
<<<
$($j.text)
>>>

WHAT TO DELIVER
1. Make a new version of this one film with the owner's changes. Keep everything else as it was unless a change needs it, and keep the same quality bar and checks as the original delivery.
2. Work only in a new folder work\adapt-$req and in the delivery folder $out. Do not change, move or delete any other outputs or work folders.
3. Put the portrait upload file at $out\out\$nn-$name-Portrait-Upload.mp4 (1080x1920, H.264 + AAC, fast start). Keep the number $nn. A 4K master or landscape version is optional.
4. Write $out\POSTING-CAPTIONS.txt in the same format as the original ("$nn. Title" on one line, the caption on the next). Change the caption only if the owner's changes call for it; it must still end with "Trading involves risk."
5. Do not name any other prop firm, broker or trading platform, and make no promise of profit or income.
6. Last, only when the video is finished and checked, write $out\DELIVERY-COMPLETE.json containing {"status":"complete","completed_utc":"<current UTC time, ISO 8601>","adaptation_of":"$($j.file)","changes":"<one-line summary of what you changed>"}.
   If you cannot make the changes, do not write that file, and say why in one or two sentences in your final message.
"@
  $last = Join-Path $out 'CODEX-LAST-MESSAGE.txt'; $runLog = Join-Path $out 'codex-run.log'
  # Codex writes progress to stderr; in Windows PowerShell that must not count as an error
  $ErrorActionPreference = 'Continue'
  try {
    $prompt | & $exe exec -C $proj --skip-git-repo-check --approve-for-me -o $last - *> $runLog
    $code = $LASTEXITCODE
  } catch { $code = -1; Add-Content $runLog ("launcher error: " + $_) }
  $ErrorActionPreference = 'Stop'
  $dc = Join-Path $out 'DELIVERY-COMPLETE.json'
  $mp4 = Get-ChildItem (Join-Path $out 'out') -Filter '*-Portrait-Upload.mp4' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ((Test-Path $dc) -and $mp4) { Set-Status $req 'done' ''; Write-Log "adapt $req done ($code)" }
  else {
    $why = if (Test-Path $last) { ((Get-Content $last -Raw -Encoding utf8) -replace '\s+', ' ').Trim() } else { "Codex stopped (exit $code)" }
    if ($why.Length -gt 280) { $why = $why.Substring(0, 277) + '...' }
    Set-Status $req 'failed' $why; Write-Log "adapt $req failed ($code): $why"
  }
  Move-Item $qf.FullName $doneDir -Force
}
