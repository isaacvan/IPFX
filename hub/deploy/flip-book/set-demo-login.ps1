# Flipped book paper test: puts your TradeLocker Demo login on the Oracle server, so the flipped trades are also placed on
# that demo account. The password goes straight to the server over SSH; it is not shown, logged or saved on this PC.
# Use the "TradeLocker Demo" account only, never the E8 one. The hub refuses E8 and any account IPFX already uses.
$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
$key = Join-Path $HOME '.ssh\ipfx_hub'
$email = Read-Host 'TradeLocker email'
$sec = Read-Host 'TradeLocker password' -AsSecureString
$server = Read-Host 'Server of the TradeLocker Demo account (as shown on the TradeLocker sign-in screen)'
$server = $server.Trim()
if (-not $server) { throw 'The server name is needed. Find it in the Server box on the TradeLocker sign-in screen, then run this again.' }
if ($server -match 'e8') { throw 'That looks like the E8 server. Use the server of the TradeLocker Demo account.' }
$acct = Read-Host 'Demo account number (digits; a D# in front is fine). Never the E8 or the price feed account'
if ($acct -match '^\s*(?:[A-Za-z]{0,2}\s*#)?\s*(\d+)\s*$') { $acct = $Matches[1] } else { throw 'The account number should be digits only.' }
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try { $pw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
"FLIP_TL_EMAIL=$email`nFLIP_TL_PASSWORD=$pw`nFLIP_TL_SERVER=$server`nFLIP_TL_ACCOUNT_ID=$acct`n" | ssh -i $key ubuntu@130.162.185.68 'sudo /usr/local/bin/ipfx-flip-set'
$pw = $null
Write-Host 'Checking the connection in 75 seconds...'
Start-Sleep -Seconds 75
$h = (ssh -i $key ubuntu@130.162.185.68 'curl -s localhost:8080/health') | ConvertFrom-Json
Write-Host ('Demo account: ' + $h.flipBook.demo)
if ($h.flipBook.lastError) { Write-Host ('Last message: ' + $h.flipBook.lastError) }
