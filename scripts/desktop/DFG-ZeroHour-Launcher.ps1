param(
    [switch]$LoginOnly,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$GameArgs
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ConfigDir = Join-Path $env:APPDATA 'DFGZeroHour'
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

$SessionFile  = Join-Path $ConfigDir 'generalsonline_session.txt'
$GamePathFile = Join-Path $ConfigDir 'game_path.txt'
$DeviceIdFile = Join-Path $ConfigDir 'device_id.txt'
$SkipMarker   = Join-Path $ConfigDir 'offline_skip'

$env:DFG_ONLINE_SESSION_FILE = $SessionFile

function Get-DeviceIdentity {
    if (Test-Path $DeviceIdFile) {
        $map = @{}
        Get-Content $DeviceIdFile | ForEach-Object {
            if ($_ -match '^([^=]+)=(.*)$') { $map[$matches[1]] = $matches[2] }
        }
        if ($map.ContainsKey('machine_guid') -and $map['machine_guid']) { return $map }
    }
    $seed = "$($env:COMPUTERNAME)-$($env:USERNAME)-DFGZH"
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($seed))
    $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    $map = @{
        machine_guid = "$($hex.Substring(0,8))-$($hex.Substring(8,4))-$($hex.Substring(12,4))-$($hex.Substring(16,4))-$($hex.Substring(20,12))"
        mac_addr     = (($hex.Substring(32,12) -replace '(..)','$1:').TrimEnd(':'))
        vol_serial   = $hex.Substring(44,8).ToUpperInvariant()
    }
    @(
        "machine_guid=$($map.machine_guid)"
        "mac_addr=$($map.mac_addr)"
        "vol_serial=$($map.vol_serial)"
    ) | Set-Content -Encoding UTF8 $DeviceIdFile
    return $map
}

function Show-LoginDialog {
    $defaultUrl = 'https://zh.dfgaming.net'
    $defaultNick = $env:USERNAME
    if (Test-Path $SessionFile) {
        Get-Content $SessionFile | ForEach-Object {
            if ($_ -match '^api_base=(.+)$') { $defaultUrl = $matches[1] }
            elseif ($_ -match '^display_name=(.+)$') { $defaultNick = $matches[1] }
        }
    }

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'DFG Zero Hour — Online Server Sign In'
    $form.Size = New-Object System.Drawing.Size(440, 290)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.BackColor = [System.Drawing.Color]::FromArgb(14, 22, 34)
    $form.ForeColor = [System.Drawing.Color]::FromArgb(240, 232, 210)
    $form.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)

    $lblTitle = New-Object System.Windows.Forms.Label
    $lblTitle.Text = 'Sign in to DFG Online Server (no browser required)'
    $lblTitle.Location = New-Object System.Drawing.Point(18, 14)
    $lblTitle.Size = New-Object System.Drawing.Size(390, 24)
    $lblTitle.ForeColor = [System.Drawing.Color]::FromArgb(232, 185, 65)
    $lblTitle.Font = New-Object System.Drawing.Font('Segoe UI', 10.5, [System.Drawing.FontStyle]::Bold)
    $form.Controls.Add($lblTitle)

    function Add-Field($label, $top, $value, $isPassword) {
        $lbl = New-Object System.Windows.Forms.Label
        $lbl.Text = $label
        $lbl.Location = New-Object System.Drawing.Point(18, $top)
        $lbl.Size = New-Object System.Drawing.Size(120, 24)
        $form.Controls.Add($lbl)

        $tb = New-Object System.Windows.Forms.TextBox
        $tb.Location = New-Object System.Drawing.Point(145, ($top - 2))
        $tb.Size = New-Object System.Drawing.Size(262, 26)
        $tb.Text = $value
        $tb.BackColor = [System.Drawing.Color]::FromArgb(24, 36, 52)
        $tb.ForeColor = [System.Drawing.Color]::White
        if ($isPassword) { $tb.UseSystemPasswordChar = $true }
        $form.Controls.Add($tb)
        return $tb
    }

    $tbUrl  = Add-Field 'Server URL:' 54 $defaultUrl $false
    $tbNick = Add-Field 'Nickname:' 94 $defaultNick $false
    $tbPass = Add-Field 'Passcode:' 134 '' $true

    $lblStatus = New-Object System.Windows.Forms.Label
    $lblStatus.Location = New-Object System.Drawing.Point(18, 172)
    $lblStatus.Size = New-Object System.Drawing.Size(390, 28)
    $lblStatus.ForeColor = [System.Drawing.Color]::FromArgb(255, 160, 120)
    $form.Controls.Add($lblStatus)

    $btnSignIn = New-Object System.Windows.Forms.Button
    $btnSignIn.Text = 'Sign In'
    $btnSignIn.Location = New-Object System.Drawing.Point(145, 206)
    $btnSignIn.Size = New-Object System.Drawing.Size(125, 34)
    $btnSignIn.BackColor = [System.Drawing.Color]::FromArgb(212, 162, 48)
    $btnSignIn.ForeColor = [System.Drawing.Color]::FromArgb(14, 22, 34)
    $btnSignIn.FlatStyle = 'Flat'
    $form.Controls.Add($btnSignIn)

    $btnOffline = New-Object System.Windows.Forms.Button
    $btnOffline.Text = if ($LoginOnly) { 'Cancel' } else { 'Play Offline / LAN' }
    $btnOffline.Location = New-Object System.Drawing.Point(280, 206)
    $btnOffline.Size = New-Object System.Drawing.Size(128, 34)
    $btnOffline.BackColor = [System.Drawing.Color]::FromArgb(36, 52, 72)
    $btnOffline.ForeColor = [System.Drawing.Color]::White
    $btnOffline.FlatStyle = 'Flat'
    $form.Controls.Add($btnOffline)

    $btnOffline.Add_Click({
        if (-not $LoginOnly) { Set-Content -Path $SkipMarker -Value '1' }
        $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
        $form.Close()
    })

    $btnSignIn.Add_Click({
        $url = $tbUrl.Text.Trim().TrimEnd('/')
        $nick = $tbNick.Text.Trim()
        $pass = $tbPass.Text
        if (-not $url -or -not $nick) {
            $lblStatus.Text = 'Please enter both Server URL and Nickname.'
            return
        }
        $lblStatus.ForeColor = [System.Drawing.Color]::FromArgb(232, 185, 65)
        $lblStatus.Text = 'Connecting...'
        $form.Refresh()

        try {
            $id = Get-DeviceIdentity
            $body = @{
                nickname     = $nick
                passcode     = $pass
                machine_guid = $id.machine_guid
                mac_addr     = $id.mac_addr
                vol_serial   = $id.vol_serial
            } | ConvertTo-Json -Compress

            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $resp = Invoke-RestMethod -Uri "$url/env/prod/contract/1/DirectLogin" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 15
            if ($resp.result -ne 1 -or -not $resp.session_token -or -not $resp.ws_uri) {
                $errMsg = if ($resp.error) { $resp.error } else { 'Server rejected login.' }
                throw $errMsg
            }

            $refresh = if ($resp.refresh_token) { $resp.refresh_token } else { $resp.session_token }
            $disp = if ($resp.display_name) { $resp.display_name } else { $nick }
            @(
                "session_token=$($resp.session_token)"
                "user_id=$($resp.user_id)"
                "display_name=$disp"
                "ws_uri=$($resp.ws_uri)"
                "machine_guid=$($id.machine_guid)"
                "mac_addr=$($id.mac_addr)"
                "vol_serial=$($id.vol_serial)"
                "refresh_token=$refresh"
                "api_base=$url"
            ) | Set-Content -Encoding UTF8 $SessionFile
            if (Test-Path $SkipMarker) { Remove-Item -Force $SkipMarker }

            [System.Windows.Forms.MessageBox]::Show(
                "Signed in as $disp on $url.`n`nInside the game, open Multiplayer -> Online to join lobbies.",
                'DFG Zero Hour Online', 'OK', 'Information'
            ) | Out-Null
            $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
            $form.Close()
        } catch {
            $lblStatus.ForeColor = [System.Drawing.Color]::FromArgb(255, 130, 120)
            $lblStatus.Text = $_.Exception.Message
        }
    })

    $form.AcceptButton = $btnSignIn
    [void]$form.ShowDialog()
}

function Test-HasBigFiles($dir) {
    return ($dir -and (Test-Path $dir) -and ((Get-ChildItem -Path $dir -Filter '*.big' -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0))
}

function Resolve-GameDir {
    $candidates = @()
    if (Test-Path $GamePathFile) { $candidates += (Get-Content $GamePathFile -First 1).Trim() }
    $candidates += $ScriptDir
    $candidates += 'C:\DFG_ZeroHour'
    $candidates += (Join-Path $env:USERPROFILE 'DFG_ZeroHour')
    $candidates += 'C:\Program Files (x86)\Steam\steamapps\common\Command & Conquer Generals - Zero Hour'
    $candidates += 'C:\Program Files\EA Games\Command and Conquer Generals Zero Hour'
    $candidates += 'C:\Program Files (x86)\EA Games\Command and Conquer Generals Zero Hour'

    foreach ($regPath in @(
        'HKLM:\SOFTWARE\WOW6432Node\Electronic Arts\EA Games\Command and Conquer Generals Zero Hour',
        'HKLM:\SOFTWARE\Electronic Arts\EA Games\Command and Conquer Generals Zero Hour',
        'HKLM:\SOFTWARE\WOW6432Node\Electronic Arts\EA Games\Command and Conquer The First Decade'
    )) {
        try {
            $p = Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue
            if ($p.InstallPath) { $candidates += $p.InstallPath }
            if ($p.zh_folder) { $candidates += $p.zh_folder }
        } catch {}
    }

    foreach ($c in $candidates) {
        if (Test-HasBigFiles $c) { return $c }
    }

    $fbd = New-Object System.Windows.Forms.FolderBrowserDialog
    $fbd.Description = 'Select your Zero Hour retail game folder (contains MapsZH.big, mss32.dll, binkw32.dll)'
    if ($fbd.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        if (Test-HasBigFiles $fbd.SelectedPath) {
            Set-Content -Path $GamePathFile -Value $fbd.SelectedPath
            return $fbd.SelectedPath
        }
        [System.Windows.Forms.MessageBox]::Show(
            "No .big retail game files found in:`n$($fbd.SelectedPath)",
            'DFG Zero Hour', 'OK', 'Error'
        ) | Out-Null
    }
    return $null
}

if ($LoginOnly) {
    Show-LoginDialog
    exit 0
}

$hasSession = (Test-Path $SessionFile) -and ((Get-Content $SessionFile -Raw) -match 'session_token=\S+')
if (-not $hasSession -and -not (Test-Path $SkipMarker)) {
    Show-LoginDialog
}

$gameDir = Resolve-GameDir
if (-not $gameDir) { exit 1 }

# Sync DFG Zero Hour side-menu layout (includes synchronized Pause button)
$bundledWnd = Join-Path $ScriptDir 'Window\GroupPanel.wnd'
if (Test-Path $bundledWnd) {
    $targetWndDir = Join-Path $gameDir 'Window'
    New-Item -ItemType Directory -Force -Path $targetWndDir | Out-Null
    Copy-Item -Force $bundledWnd (Join-Path $targetWndDir 'GroupPanel.wnd')
}

$exe = Join-Path $ScriptDir 'generalszh.exe'
if (-not (Test-Path $exe)) {
    [System.Windows.Forms.MessageBox]::Show("Missing generalszh.exe in $ScriptDir", 'DFG Zero Hour', 'OK', 'Error') | Out-Null
    exit 1
}

$env:PATH = "$ScriptDir;$env:PATH"
if (-not $GameArgs -or $GameArgs.Count -eq 0) {
    $GameArgs = @('-quickstart')
}
Start-Process -FilePath $exe -ArgumentList $GameArgs -WorkingDirectory $gameDir
