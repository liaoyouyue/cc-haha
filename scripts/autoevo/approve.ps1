param(
  [Parameter(Mandatory = $true)][string]$RequestId,
  [Parameter(Mandatory = $true)][string]$StateDir,
  [Parameter(Mandatory = $true)][string]$Confirm
)

# Human approval tool for autoevo. Run this yourself in your own terminal.
# ConvertFrom-SecureString wraps the nonce with DPAPI in YOUR interactive
# context; the TS side can only decrypt what this user's key material produced,
# and the agent cannot run this step without a visible PowerShell window.

$ErrorActionPreference = 'Stop'

if ($Confirm -ne 'yes') {
  Write-Error 'Confirm must be "yes".'
  exit 2
}

$reqPath = Join-Path (Join-Path $StateDir 'approval-requests') ($RequestId + '.json')
if (-not (Test-Path $reqPath)) {
  Write-Error 'Approval request not found.'
  exit 3
}
$req = Get-Content $reqPath -Raw | ConvertFrom-Json

$decisionsDir = Join-Path $StateDir 'approval-decisions'
New-Item -ItemType Directory -Force -Path $decisionsDir | Out-Null
$decisionPath = Join-Path $decisionsDir ($RequestId + '.decision')
if (Test-Path $decisionPath) {
  Write-Error 'This request already has a decision.'
  exit 4
}

# DPAPI encrypt the nonce in the user's context.
$secure = ConvertTo-SecureString -String $req.nonce -AsPlainText -Force
$cipher = ConvertFrom-SecureString -SecureString $secure

# Digest binds candidate id, hash, version, target and nonce.
$digestInput = ($req.candidate_id, $req.sha256, $req.repo_version, $req.deploy_relative_path, $req.nonce) -join '|'
$sha = [System.Security.Cryptography.SHA256]::Create()
$digest = -join ([System.BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($digestInput))) -split '-' | ForEach-Object { $_.ToLower() })

$decision = [ordered]@{
  v = 1
  confirm = $Confirm
  ciphertext = $cipher
  digest = $digest
  stamped_by = 'approve.ps1'
  decided_at = (Get-Date).ToString('o')
}
$decision | ConvertTo-Json | Set-Content -Path $decisionPath -Encoding UTF8
Write-Output ('Approved: ' + $RequestId)
