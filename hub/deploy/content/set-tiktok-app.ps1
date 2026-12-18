# Videos for TikTok: puts your TikTok developer app's client key and secret on the Oracle server, so approved videos can be
# sent to your TikTok drafts. The secret goes straight to the server over SSH; it is not shown, logged or saved on this PC.
# Where to find them: developers.tiktok.com > Manage apps > your app > Credentials (Client key, Client secret).
$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
$key = Join-Path $HOME '.ssh\ipfx_hub'
$ck = (Read-Host 'TikTok Client key').Trim()
if ($ck -notmatch '^[A-Za-z0-9_-]{8,64}$') { throw 'That does not look like a TikTok client key.' }
$sec = Read-Host 'TikTok Client secret' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try { $cs = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ($cs.Length -lt 16) { throw 'That does not look like a TikTok client secret.' }
"TIKTOK_CLIENT_KEY=$ck`nTIKTOK_CLIENT_SECRET=$cs`n" | ssh -i $key ubuntu@130.162.185.68 'sudo /usr/local/bin/ipfx-tiktok-set'
$cs = $null
Write-Host 'Done. In about a minute, open https://ipfxcapital.com/workspace/videos.html and tap Connect TikTok.'
