<#
.SYNOPSIS
  Verifies Windows OpenSSH ProxyJump with space-containing config paths
  (HubSSH.spawnConfig() relative `-F ssh_config` + `cwd`, commit cb4b5e5e)
  and `ssh_missing` detection when `PATH` has no `ssh.exe`.

.DESCRIPTION
  Runs entirely in an isolated temporary directory under $env:TEMP (with a
  space-containing subdirectory `Jane Doe\.veldr`), never mutates system state
  or the user's ~/.ssh files, and removes all temporary artifacts in `finally`.

.PARAMETER RepoRoot
  Optional path to the repository root on Windows. When provided (with `bun`
  installed), also runs Bun-level verification of `HubSSH.spawnConfig()`,
  `findSSH()` / `requireSSH()` (`ssh_missing`) under a stripped PATH without
  `ssh.exe`, and optionally `knownhosts.test.ts`.

.PARAMETER RunKnownHostsTest
  When set alongside `-RepoRoot`, runs `bun test kernel/machines/transport/knownhosts.test.ts`
  on real Windows.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = '',
  [switch]$RunKnownHostsTest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:Failures = [System.Collections.Generic.List[string]]::new()

function Quote-WinArg([string]$Arg) {
  if ($Arg -eq '') { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($ch in $Arg.ToCharArray()) {
    if ($ch -eq '\') {
      $bs++
    } elseif ($ch -eq '"') {
      [void]$sb.Append('\', $bs * 2 + 1)
      [void]$sb.Append('"')
      $bs = 0
    } else {
      if ($bs -gt 0) {
        [void]$sb.Append('\', $bs)
        $bs = 0
      }
      [void]$sb.Append($ch)
    }
  }
  if ($bs -gt 0) { [void]$sb.Append('\', $bs * 2) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# File-backed process runner: avoids Win32-OpenSSH's hang on .NET anonymous
# redirected stdin pipes when calling ssh.exe directly from PowerShell, while
# supporting custom Environment overrides via ProcessStartInfo for Bun/pwsh.
function Invoke-Proc {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [string[]]$ArgList = @(),
    [string]$WorkingDirectory = '',
    [hashtable]$EnvOverride = $null,
    [int]$TimeoutMs = 15000,
    [string]$ScratchDir = $env:TEMP
  )
  $argStr = (($ArgList | ForEach-Object { Quote-WinArg $_ }) -join ' ')

  if ($null -eq $EnvOverride) {
    $tag = [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $inFile = Join-Path $ScratchDir "proc-$tag.in"
    $outFile = Join-Path $ScratchDir "proc-$tag.out"
    $errFile = Join-Path $ScratchDir "proc-$tag.err"
    [System.IO.File]::WriteAllBytes($inFile, [byte[]]@())
    try {
      $spParams = @{
        FilePath               = $FilePath
        RedirectStandardInput  = $inFile
        RedirectStandardOutput = $outFile
        RedirectStandardError  = $errFile
        NoNewWindow            = $true
        PassThru               = $true
      }
      if ($argStr) { $spParams['ArgumentList'] = $argStr }
      if ($WorkingDirectory) { $spParams['WorkingDirectory'] = $WorkingDirectory }
      $p = Start-Process @spParams
      $exited = $p.WaitForExit($TimeoutMs)
      if (-not $exited) {
        try { $p.Kill($true) } catch { try { $p.Kill() } catch {} }
        $p.WaitForExit(3000) | Out-Null
      }
      $rc = if ($exited) { $p.ExitCode } else { 124 }
      $p.Dispose()
      $stdout = if (Test-Path $outFile) { [System.IO.File]::ReadAllText($outFile) } else { '' }
      $stderr = if (Test-Path $errFile) { [System.IO.File]::ReadAllText($errFile) } else { '' }
      return [pscustomobject]@{
        ExitCode = $rc
        TimedOut = (-not $exited)
        StdOut   = $stdout
        StdErr   = $stderr
      }
    } finally {
      Remove-Item -Force -ErrorAction SilentlyContinue $inFile, $outFile, $errFile
    }
  }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  $psi.Arguments = $argStr
  foreach ($k in $EnvOverride.Keys) {
    # Remove any case-variant existing key first (e.g. Path vs PATH).
    $existing = @($psi.Environment.Keys | Where-Object { $_ -ieq $k })
    foreach ($ek in $existing) { [void]$psi.Environment.Remove($ek) }
    if ($null -ne $EnvOverride[$k]) {
      $psi.Environment[$k] = [string]$EnvOverride[$k]
    }
  }
  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  [void]$p.Start()
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  $exited = $p.WaitForExit($TimeoutMs)
  if (-not $exited) {
    try { $p.Kill($true) } catch { try { $p.Kill() } catch {} }
    $p.WaitForExit(3000) | Out-Null
  }
  $stdout = if ($outTask.Wait(2000)) { $outTask.Result } else { '' }
  $stderr = if ($errTask.Wait(2000)) { $errTask.Result } else { '' }
  $rc = if ($exited) { $p.ExitCode } else { 124 }
  $p.Dispose()
  return [pscustomobject]@{
    ExitCode = $rc
    TimedOut = (-not $exited)
    StdOut   = $stdout
    StdErr   = $stderr
  }
}

function Get-FreeLoopbackPort {
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
  $listener.Stop()
  return $port
}

function Check-True([bool]$Cond, [string]$Message) {
  if ($Cond) {
    Write-Host "PASS: $Message"
  } else {
    Write-Host "FAIL: $Message"
    $script:Failures.Add($Message)
  }
}

$Root = Join-Path $env:TEMP ("veldr-winssh-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Root | Out-Null
$SshdProc = $null

try {
  Write-Host "=== WINDOWS SSH COMPATIBILITY ENVIRONMENT ==="
  Write-Host ("os=" + [System.Environment]::OSVersion.VersionString)
  Write-Host ("ps_version=" + $PSVersionTable.PSVersion.ToString())
  Write-Host ("user=" + $env:USERNAME)

  $sshCmd = Get-Command ssh -ErrorAction Stop
  $sshExe = $sshCmd.Source
  $sshKeygenCmd = Get-Command ssh-keygen -ErrorAction SilentlyContinue
  $sshKeyscanCmd = Get-Command ssh-keyscan -ErrorAction SilentlyContinue
  $bunCmd = Get-Command bun -ErrorAction SilentlyContinue

  $sshVer = Invoke-Proc -FilePath $sshExe -ArgList @('-V') -ScratchDir $Root
  Write-Host ("ssh_exe=" + $sshExe)
  Write-Host ("ssh_version=" + ($sshVer.StdErr + $sshVer.StdOut).Trim())
  if ($bunCmd) {
    $bunVer = Invoke-Proc -FilePath $bunCmd.Source -ArgList @('--version') -ScratchDir $Root
    Write-Host ("bun_exe=" + $bunCmd.Source + " version=" + $bunVer.StdOut.Trim())
  } else {
    Write-Host "bun_exe=MISSING"
  }

  # Create space-containing hub state directory matching Windows %USERPROFILE%\.veldr
  # when the username has spaces (e.g. C:\Users\Jane Doe\.veldr).
  $SpaceDir = Join-Path $Root "Jane Doe\.veldr"
  $UserSshDir = Join-Path $Root "Jane Doe\.ssh"
  New-Item -ItemType Directory -Force -Path $SpaceDir, $UserSshDir | Out-Null

  $KnownHosts = Join-Path $SpaceDir "known_hosts"
  $UserSshConfig = Join-Path $UserSshDir "config"
  $HubSshConfig = Join-Path $SpaceDir "ssh_config"

  # Read local port 22 host key (read-only) if Windows OpenSSH Server is running.
  $port22Key = ''
  if ($sshKeyscanCmd) {
    $scan = Invoke-Proc -FilePath $sshKeyscanCmd.Source -ArgList @('-T', '3', '-p', '22', '127.0.0.1') -ScratchDir $Root
    $lines = ($scan.StdOut -split "`r?`n") | Where-Object { $_ -and -not $_.StartsWith('#') }
    if ($lines.Count -gt 0) {
      $port22Key = ($lines -join "`n") + "`n"
    }
  }
  [System.IO.File]::WriteAllText($KnownHosts, $port22Key, [System.Text.UTF8Encoding]::new($false))
  Write-Host ("port22_keyscan_lines=" + (($port22Key -split "`n" | Where-Object { $_ }).Count))

  # Write user ssh config with ProxyJump alias (matching user ~/.ssh/config), LF endings.
  $userCfgText = @(
    "Host jump-hop"
    "  HostName 127.0.0.1"
    "  Port 22"
    "  User $($env:USERNAME)"
    "  IdentitiesOnly yes"
    ""
    "Host target-via-jump"
    "  HostName 127.0.0.1"
    "  Port 22"
    "  User $($env:USERNAME)"
    "  ProxyJump jump-hop"
    "  IdentitiesOnly yes"
    ""
  ) -join "`n"
  [System.IO.File]::WriteAllText($UserSshConfig, $userCfgText, [System.Text.UTF8Encoding]::new($false))

  # Write exact hub ssh_config layout produced by sshConfigText() on win32, LF endings.
  $khSlash = $KnownHosts.Replace('\', '/')
  $ucSlash = $UserSshConfig.Replace('\', '/')
  $hubCfgText = @(
    "Host *"
    "  UserKnownHostsFile `"$khSlash`""
    "  GlobalKnownHostsFile none"
    "  StrictHostKeyChecking ask"
    "Include `"$ucSlash`""
    "Include __PROGRAMDATA__/ssh/ssh_config"
    ""
  ) -join "`n"
  [System.IO.File]::WriteAllText($HubSshConfig, $hubCfgText, [System.Text.UTF8Encoding]::new($false))

  Write-Host ""
  Write-Host "=== TEST A: ProxyJump with space-containing config path ==="
  Write-Host ("space_dir=" + $SpaceDir)

  # A1: ssh -F ssh_config -G target-via-jump with cwd = $SpaceDir
  $a1 = Invoke-Proc -FilePath $sshExe -ArgList @('-F', 'ssh_config', '-G', 'target-via-jump') -WorkingDirectory $SpaceDir -ScratchDir $Root
  Write-Host ("A1_ssh_G rc=" + $a1.ExitCode + " timedOut=" + $a1.TimedOut)
  $a1Lines = $a1.StdOut -split "`r?`n"
  $a1Interesting = $a1Lines | Where-Object { $_ -match '^(hostname|port|proxyjump|userknownhostsfile|globalknownhostsfile|stricthostkeychecking) ' }
  foreach ($l in $a1Interesting) { Write-Host ("  A1: " + $l) }
  Check-True ($a1.ExitCode -eq 0) "A1 ssh -F ssh_config -G exits 0 from space-path cwd"
  Check-True ($a1.StdOut -match '(?m)^proxyjump jump-hop\r?$') "A1 resolves ProxyJump jump-hop through Included space-path config"
  Check-True ($a1.StdOut -match [regex]::Escape($khSlash)) "A1 resolves UserKnownHostsFile with space path"

  # A2: Control — OLD absolute `-F "<space path>\ssh_config"` behavior on real Windows OpenSSH
  $a2 = Invoke-Proc -FilePath $sshExe -ArgList @(
    '-vv', '-F', $HubSshConfig,
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'NumberOfPasswordPrompts=0',
    'target-via-jump', 'exit'
  ) -WorkingDirectory $env:TEMP -ScratchDir $Root
  $a2Combined = $a2.StdErr + "`n" + $a2.StdOut
  $a2ProxyCmd = (($a2Combined -split "`r?`n") | Where-Object { $_ -match 'Executing proxy command:' } | Select-Object -First 1)
  Write-Host ("A2_abs_path_control rc=" + $a2.ExitCode + " timedOut=" + $a2.TimedOut)
  Write-Host ("  A2_proxy_cmd=" + $a2ProxyCmd)
  Check-True ([bool]($a2ProxyCmd -and ($a2ProxyCmd -match '-F .*Jane Doe'))) "A2 control confirms Windows OpenSSH emits unquoted space-containing -F path into ProxyJump command"

  # A3: Fix (cb4b5e5e) — relative `-F ssh_config` with `cwd = $SpaceDir` against loopback :22
  $a3 = Invoke-Proc -FilePath $sshExe -ArgList @(
    '-vv', '-F', 'ssh_config',
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'NumberOfPasswordPrompts=0',
    'target-via-jump', 'exit'
  ) -WorkingDirectory $SpaceDir -ScratchDir $Root
  $a3Combined = $a3.StdErr + "`n" + $a3.StdOut
  $a3CantOpen = (($a3Combined -split "`r?`n") | Where-Object { $_ -match "Can't open user config file" } | Select-Object -First 1)
  $a3ReadCfgCount = @(($a3Combined -split "`r?`n") | Where-Object { $_ -match 'Reading configuration data ssh_config' }).Count
  $a3FoundKh = (($a3Combined -split "`r?`n") | Where-Object { $_ -match 'Found key in ' } | Select-Object -First 1)
  Write-Host ("A3_relative_cwd_fix rc=" + $a3.ExitCode + " timedOut=" + $a3.TimedOut)
  Write-Host ("  A3_cant_open=" + $(if ($a3CantOpen) { $a3CantOpen } else { '<none>' }))
  Write-Host ("  A3_read_ssh_config_count=" + $a3ReadCfgCount)
  Write-Host ("  A3_found_known_host=" + $(if ($a3FoundKh) { $a3FoundKh } else { '<none>' }))
  Check-True ([string]::IsNullOrEmpty($a3CantOpen)) "A3 ProxyJump hop opens relative ssh_config cleanly (no Can't open user config file)"
  Check-True ($a3ReadCfgCount -ge 1) "A3 ProxyJump child ssh reads relative ssh_config"
  if ($port22Key) {
    Check-True ([bool]($a3FoundKh -and ($a3FoundKh -match 'Jane Doe/\.veldr/known_hosts'))) "A3 ProxyJump hop verified host key from space-path known_hosts"
  }

  # A4: Live end-to-end 2-hop ProxyJump via ephemeral loopback sshd.exe (zero mutation of system sshd).
  $livePort = 0
  $sshdExe = Join-Path $env:SystemRoot "System32\OpenSSH\sshd.exe"
  if ((Test-Path $sshdExe) -and $sshKeygenCmd) {
    Write-Host "--- A4: Ephemeral loopback sshd.exe live ProxyJump check ---"
    $livePort = Get-FreeLoopbackPort
    $hostKey = Join-Path $Root "host_ed25519"
    $clientKey = Join-Path $Root "id_ed25519"
    $authKeys = Join-Path $Root "authorized_keys"
    $sshdCfg = Join-Path $Root "sshd_config"
    $sshdLog = Join-Path $Root "sshd.log"
    [void](Invoke-Proc -FilePath $sshKeygenCmd.Source -ArgList @('-q', '-t', 'ed25519', '-N', '', '-f', $hostKey) -ScratchDir $Root)
    [void](Invoke-Proc -FilePath $sshKeygenCmd.Source -ArgList @('-q', '-t', 'ed25519', '-N', '', '-f', $clientKey) -ScratchDir $Root)
    Copy-Item -Force "$clientKey.pub" $authKeys
    $hostPubParts = (Get-Content -Raw "$hostKey.pub").Trim() -split '\s+'
    $liveKh = Join-Path $SpaceDir "known_hosts_live"
    $liveKhLine = "[127.0.0.1]:$livePort $($hostPubParts[0]) $($hostPubParts[1])`n"
    [System.IO.File]::WriteAllText($liveKh, $liveKhLine, [System.Text.UTF8Encoding]::new($false))
    # Also append to $KnownHosts so HubSSH (which points at $SpaceDir\known_hosts) can complete live jump in Test B!
    [System.IO.File]::AppendAllText($KnownHosts, $liveKhLine, [System.Text.UTF8Encoding]::new($false))

    $sshdCfgText = @(
      "Port $livePort"
      "ListenAddress 127.0.0.1"
      "HostKey $($hostKey.Replace('\', '/'))"
      "AuthorizedKeysFile $($authKeys.Replace('\', '/'))"
      "StrictModes no"
      "PubkeyAuthentication yes"
      "PasswordAuthentication no"
      "AllowTcpForwarding yes"
      "PidFile $((Join-Path $Root 'sshd.pid').Replace('\', '/'))"
      "LogLevel DEBUG"
      ""
    ) -join "`n"
    [System.IO.File]::WriteAllText($sshdCfg, $sshdCfgText, [System.Text.UTF8Encoding]::new($false))

    $spsi = New-Object System.Diagnostics.ProcessStartInfo
    $spsi.FileName = $sshdExe
    $spsi.Arguments = "-D -f `"$sshdCfg`" -E `"$sshdLog`""
    $spsi.UseShellExecute = $false
    $spsi.CreateNoWindow = $true
    $SshdProc = [System.Diagnostics.Process]::Start($spsi)

    $listening = $false
    for ($i = 0; $i -lt 40; $i++) {
      if ($SshdProc.HasExited) { break }
      try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $tcp.Connect('127.0.0.1', $livePort)
        $tcp.Close()
        $listening = $true
        break
      } catch {
        Start-Sleep -Milliseconds 100
      }
    }

    if ($listening) {
      $clientKeySlash = $clientKey.Replace('\', '/')
      $liveHostsBlock = @(
        ""
        "Host live-jump"
        "  HostName 127.0.0.1"
        "  Port $livePort"
        "  User $($env:USERNAME)"
        "  IdentityFile `"$clientKeySlash`""
        "  IdentitiesOnly yes"
        ""
        "Host live-target"
        "  HostName 127.0.0.1"
        "  Port $livePort"
        "  User $($env:USERNAME)"
        "  ProxyJump live-jump"
        "  IdentityFile `"$clientKeySlash`""
        "  IdentitiesOnly yes"
        ""
      ) -join "`n"
      # Add live-jump/live-target to $UserSshConfig so both PowerShell (A4) and Bun HubSSH (B1) use it!
      [System.IO.File]::AppendAllText($UserSshConfig, $liveHostsBlock, [System.Text.UTF8Encoding]::new($false))

      # A4-control: OLD absolute space path `-F $HubSshConfig` fails live ProxyJump!
      $a4Abs = Invoke-Proc -FilePath $sshExe -ArgList @(
        '-F', $HubSshConfig,
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
        'live-target', 'echo WIN_PROXYJUMP_ABS_SHOULD_FAIL'
      ) -WorkingDirectory $env:TEMP -TimeoutMs 15000 -ScratchDir $Root
      Write-Host ("A4_abs_path_live rc=" + $a4Abs.ExitCode + " stderr=" + ($a4Abs.StdErr.Trim() -replace "`r?`n", ' | '))
      Check-True ($a4Abs.ExitCode -ne 0) "A4 control: absolute space-containing -F path fails live ProxyJump on Windows OpenSSH"

      # A4-fix: cb4b5e5e relative `-F ssh_config` + `cwd = $SpaceDir` succeeds end-to-end!
      $a4Fix = Invoke-Proc -FilePath $sshExe -ArgList @(
        '-F', 'ssh_config',
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
        'live-target', 'echo WIN_PROXYJUMP_LIVE_OK'
      ) -WorkingDirectory $SpaceDir -TimeoutMs 20000 -ScratchDir $Root
      Write-Host ("A4_relative_cwd_live rc=" + $a4Fix.ExitCode + " stdout=" + $a4Fix.StdOut.Trim())
      Check-True ($a4Fix.ExitCode -eq 0 -and $a4Fix.StdOut -match 'WIN_PROXYJUMP_LIVE_OK') "A4 fix (cb4b5e5e): live end-to-end Windows ProxyJump succeeded with space-path cwd and relative -F ssh_config"
    } else {
      $livePort = 0
      $slog = if (Test-Path $sshdLog) { (Get-Content $sshdLog -Tail 5) -join ' | ' } else { '<no log>' }
      Write-Host ("NOTE: A4 ephemeral non-SYSTEM sshd.exe did not listen (exited=" + $SshdProc.HasExited + "): " + $slog)
    }
  }

  Write-Host ""
  Write-Host "=== TEST B: ssh_missing detection when PATH has no ssh.exe ==="
  $emptyDir = Join-Path $Root "empty-path"
  New-Item -ItemType Directory -Force -Path $emptyDir | Out-Null

  if ($RepoRoot -and $bunCmd) {
    $bunDir = Split-Path -Parent $bunCmd.Source
    $strippedPath = "$bunDir;$emptyDir"
    $probeInStripped = Join-Path $bunDir "ssh.exe"
    Check-True (-not (Test-Path $probeInStripped)) "bun directory ($bunDir) does not contain ssh.exe"

    $backendDir = Join-Path $RepoRoot "backend"
    $runnerPath = Join-Path $Root "check_win_ssh.ts"
    $origPath = $env:Path
    $origPathext = $env:PATHEXT

    $runnerCode = @'
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const backendDir = process.env.WIN_BACKEND_DIR!;
const { execa } = await import(pathToFileURL(join(backendDir, 'node_modules', 'execa', 'index.js')).href);
const { deployCode } = await import(pathToFileURL(join(backendDir, 'kernel', 'machines', 'transport', 'errors.ts')).href);
const { findSSH, HubSSH, requireSSH } = await import(pathToFileURL(join(backendDir, 'kernel', 'machines', 'transport', 'hubssh.ts')).href);

if (process.platform !== 'win32') throw new Error(`expected win32, got ${process.platform}`);

// 1. Under stripped PATH (no ssh.exe anywhere): findSSH() === undefined, requireSSH() throws ssh_missing.
const foundStripped = findSSH();
console.log(`BUN_STRIPPED_FIND_SSH=${String(foundStripped)}`);
if (foundStripped !== undefined) throw new Error(`expected undefined under stripped PATH, got ${foundStripped}`);

let caughtCode = '';
let caughtMsg = '';
try {
  requireSSH();
  throw new Error('requireSSH() unexpectedly succeeded without ssh.exe on PATH');
} catch (e) {
  caughtCode = deployCode(e) ?? '';
  caughtMsg = (e as Error).message;
}
console.log(`BUN_STRIPPED_CODE=${caughtCode}`);
console.log(`BUN_STRIPPED_MSG=${caughtMsg}`);
if (caughtCode !== 'ssh_missing') throw new Error(`expected deployCode ssh_missing, got ${caughtCode}`);

// 2. Under original Windows PATH: findSSH() locates real ssh.exe and requireSSH() passes.
const origEnv = { PATH: process.env.ORIG_WIN_PATH ?? '', PATHEXT: process.env.ORIG_WIN_PATHEXT ?? '.EXE;.CMD;.BAT;.COM' };
const foundReal = findSSH(origEnv);
console.log(`BUN_REAL_FIND_SSH=${String(foundReal)}`);
if (!foundReal || !existsSync(foundReal)) throw new Error(`expected real ssh.exe, got ${foundReal}`);
requireSSH(origEnv);

// 3. Real HubSSH.spawnConfig() with space-containing directory on Windows + execa ssh -G.
const spaceDir = process.env.WIN_SPACE_DIR!;
const hub = new HubSSH(join(spaceDir, 'settings.json'), '', () => {});
const cfg = hub.spawnConfig();
console.log(`BUN_HUBSSH_SPAWN_CONFIG=${JSON.stringify(cfg)}`);
if (cfg.args.join(' ') !== '-F ssh_config' || cfg.cwd !== spaceDir) {
  throw new Error(`unexpected spawnConfig: ${JSON.stringify(cfg)}`);
}
const cfgText = readFileSync(hub.config, 'utf8');
if (!cfgText.includes('Include __PROGRAMDATA__/ssh/ssh_config')) {
  throw new Error(`missing Windows system Include in ${hub.config}`);
}
const g = await execa(foundReal, [...cfg.args, '-G', 'target-via-jump'], {
  cwd: cfg.cwd,
  stdin: 'ignore',
  windowsHide: true,
  reject: false,
  timeout: 10_000,
});
console.log(`BUN_HUBSSH_SSH_G_RC=${g.exitCode}`);
if (g.exitCode !== 0) throw new Error(`ssh -G with HubSSH.spawnConfig() failed: ${g.stderr}`);
if (!g.stdout.includes('userknownhostsfile') || !g.stdout.includes('Jane Doe/.veldr/known_hosts')) {
  throw new Error(`unexpected ssh -G output:\n${g.stdout}`);
}
console.log('BUN_WIN_SSH_CHECKS=OK');
'@
    [System.IO.File]::WriteAllText($runnerPath, $runnerCode, [System.Text.UTF8Encoding]::new($false))

    # Point USERPROFILE to "$Root\Jane Doe" so HubSSH's Include uses our isolated space-path user ssh config!
    $fakeProfile = Join-Path $Root "Jane Doe"
    $b1 = Invoke-Proc -FilePath $bunCmd.Source -ArgList @('run', $runnerPath) -WorkingDirectory $backendDir -EnvOverride @{
      PATH             = $strippedPath
      USERPROFILE      = $fakeProfile
      ORIG_WIN_PATH    = $origPath
      ORIG_WIN_PATHEXT = $origPathext
      WIN_SPACE_DIR    = $SpaceDir
      WIN_BACKEND_DIR  = $backendDir
    } -TimeoutMs 30000 -ScratchDir $Root
    Write-Host $b1.StdOut.Trim()
    if ($b1.StdErr.Trim()) { Write-Host ("BUN_STDERR: " + $b1.StdErr.Trim()) }
    Check-True ($b1.ExitCode -eq 0 -and $b1.StdOut -match 'BUN_WIN_SSH_CHECKS=OK') "B1 Bun findSSH/requireSSH (ssh_missing) + HubSSH.spawnConfig() passed on real Windows"

    if ($RunKnownHostsTest) {
      Write-Host ""
      Write-Host "=== TEST C: backend knownhosts.test.ts on real Windows ==="
      $c1 = Invoke-Proc -FilePath $bunCmd.Source -ArgList @('test', 'kernel/machines/transport/knownhosts.test.ts') -WorkingDirectory $backendDir -TimeoutMs 60000 -ScratchDir $Root
      Write-Host $c1.StdOut.Trim()
      if ($c1.StdErr.Trim()) { Write-Host $c1.StdErr.Trim() }
      Check-True ($c1.ExitCode -eq 0) "C1 knownhosts.test.ts passed on real Windows"
    }
  } else {
    $sysDir = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0"
    $bStandalone = Invoke-Proc -FilePath (Join-Path $sysDir "powershell.exe") -ArgList @(
      '-NoProfile', '-NonInteractive', '-Command',
      'if (Get-Command ssh -ErrorAction SilentlyContinue) { exit 1 } else { Write-Output "SSH_MISSING_CONFIRMED"; exit 0 }'
    ) -EnvOverride @{ PATH = $emptyDir } -ScratchDir $Root
    Write-Host $bStandalone.StdOut.Trim()
    Check-True ($bStandalone.ExitCode -eq 0 -and $bStandalone.StdOut -match 'SSH_MISSING_CONFIRMED') "B1 standalone stripped PATH confirms ssh is missing"
  }

  Write-Host ""
  if ($script:Failures.Count -gt 0) {
    Write-Host ("=== FAILED (" + $script:Failures.Count + " failures) ===")
    foreach ($f in $script:Failures) { Write-Host ("  - " + $f) }
    exit 1
  }
  Write-Host "=== ALL WINDOWS SSH CHECKS PASSED ==="
  exit 0
} finally {
  if ($null -ne $SshdProc -and -not $SshdProc.HasExited) {
    try { $SshdProc.Kill() } catch {}
    try { $SshdProc.WaitForExit(3000) | Out-Null } catch {}
  }
  if (Test-Path $Root) {
    Remove-Item -Recurse -Force -Path $Root -ErrorAction SilentlyContinue
  }
}
