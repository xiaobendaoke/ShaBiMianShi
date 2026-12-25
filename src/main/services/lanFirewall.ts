/** @fileoverview Windows Defender 防火墙检测与局域网同步端口一键放行工具。 */

import { execFile } from 'node:child_process';
import type { LanFirewallStatus } from '../../shared/lanSync';

/** 局域网同步入站防火墙规则的固定显示名称。 */
export const LAN_FIREWALL_RULE_NAME = 'ShaBiMianShi-LanSync';
/** 局域网同步服务允许使用的 TCP 端口范围。 */
export const LAN_FIREWALL_PORT_RANGE = '52180-52199';

/** 防火墙状态检测与规则放行控制器接口。 */
export interface LanFirewallController {
  inspect: () => Promise<LanFirewallStatus>;
  ensure: () => Promise<{ ok: boolean; cancelled?: boolean; status: LanFirewallStatus; error?: string }>;
}

function encodePowerShell(script: string): string {
  // 通过 UTF-16LE Base64 传参，避免命令行引号与区域编码差异导致脚本解析失败。
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPowerShell(script: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const encoded = encodePowerShell(script);
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * 检测 Windows Defender 防火墙当前是否已放行局域网同步端口范围（52180-52199）或当前可执行文件。
 * 该检查无需管理员权限；在非 Windows 平台上直接返回 `not_needed`。
 * @param execPath 待检查的可执行文件路径，默认取 `process.execPath`。
 * @returns 防火墙检测状态。
 */
export async function inspectWindowsLanFirewall(execPath: string = process.execPath): Promise<LanFirewallStatus> {
  const checkedAt = Date.now();
  if (process.platform !== 'win32') {
    return {
      platform: 'other',
      state: 'not_needed',
      message: '当前系统无需配置 Windows 防火墙',
      checkedAt
    };
  }

  const safeExec = escapePsSingleQuoted(execPath || '');
  const probeScript = `
$ErrorActionPreference = 'SilentlyContinue'
$profiles = @(Get-NetFirewallProfile)
$enabledProfileNames = @($profiles | Where-Object { $_.Enabled } | ForEach-Object { [string]$_.Name } | Select-Object -Unique)
if ($enabledProfileNames.Count -eq 0) {
  @{ fwEnabled = $false; allowed = $true; reason = 'disabled' } | ConvertTo-Json -Compress
  exit 0
}

# 先查询当前已连接活动网络的 NetworkCategory，仅校验活动网络对应的已启用防火墙 Profile。
$activeProfileNames = @(Get-NetConnectionProfile | Where-Object {
  $_.IPv4Connectivity -ne 'Disconnected' -or $_.IPv6Connectivity -ne 'Disconnected'
} | ForEach-Object {
  switch ([string]$_.NetworkCategory) {
    'DomainAuthenticated' { 'Domain' }
    'Private' { 'Private' }
    'Public' { 'Public' }
    default { $null }
  }
} | Where-Object { $_ } | Select-Object -Unique)

if ($activeProfileNames.Count -gt 0) {
  $requiredProfiles = @($activeProfileNames | Where-Object { $enabledProfileNames -contains $_ })
  if ($requiredProfiles.Count -eq 0) {
    @{ fwEnabled = $false; allowed = $true; reason = 'active_profile_disabled' } | ConvertTo-Json -Compress
    exit 0
  }
} else {
  $requiredProfiles = $enabledProfileNames
}

function Test-ProfileCovers($rule, [string[]]$required) {
  $profTokens = @(([string]$rule.Profile -split ',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($profTokens -contains 'Any') { return $true }
  foreach ($reqProf in $required) {
    if (-not ($profTokens -contains $reqProf)) { return $false }
  }
  return $true
}

function Test-TcpPortFilter($rule, [int]$minPort, [int]$maxPort) {
  $pfs = @($rule | Get-NetFirewallPortFilter)
  foreach ($pf in $pfs) {
    if ($pf.Protocol -ne 'TCP') { continue }
    $ports = @($pf.LocalPort)
    foreach ($lp in $ports) {
      $s = [string]$lp
      if ($s -eq 'Any') { return $true }
      if ($s -match '^(\\d+)-(\\d+)$') {
        if ([int]$Matches[1] -le $minPort -and [int]$Matches[2] -ge $maxPort) { return $true }
      } elseif ($s -match '^(\\d+)$') {
        $val = [int]$Matches[1]
        if ($val -le $minPort -and $val -ge $maxPort) { return $true }
      }
    }
  }
  return $false
}

function Test-ProgramMatches($rule, [string]$targetExec) {
  if ([string]::IsNullOrEmpty($targetExec)) { return $true }
  $afs = @($rule | Get-NetFirewallApplicationFilter)
  if ($afs.Count -eq 0) { return $true }
  foreach ($af in $afs) {
    $prog = [string]$af.Program
    if ([string]::IsNullOrEmpty($prog) -or $prog -eq 'Any') { return $true }
    $expanded = [System.Environment]::ExpandEnvironmentVariables($prog)
    if ($expanded -ieq $targetExec) { return $true }
  }
  return $false
}

$portRules = @(Get-NetFirewallRule -DisplayName '${LAN_FIREWALL_RULE_NAME}' | Where-Object {
  $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow'
})
$portOk = $false
foreach ($r in $portRules) {
  if ((Test-ProfileCovers $r $requiredProfiles) -and (Test-TcpPortFilter $r 52180 52199) -and (Test-ProgramMatches $r '${safeExec}')) {
    $portOk = $true
    break
  }
}

$appOk = $false
if (-not $portOk -and '${safeExec}' -ne '') {
  # 改用精确大小写不敏感比较替代 -Program 参数，避免路径中的 [ ] 被 PowerShell 视为通配符。
  $appRules = @(Get-NetFirewallApplicationFilter | Where-Object {
    $prog = [string]$_.Program
    -not [string]::IsNullOrEmpty($prog) -and $prog -ne 'Any' -and ([System.Environment]::ExpandEnvironmentVariables($prog) -ieq '${safeExec}')
  } | Get-NetFirewallRule | Where-Object {
    $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow'
  })
  foreach ($r in $appRules) {
    if ((Test-ProfileCovers $r $requiredProfiles) -and (Test-TcpPortFilter $r 52180 52199)) {
      $appOk = $true
      break
    }
  }
}

@{ fwEnabled = $true; allowed = ($portOk -or $appOk); portOk = $portOk; appOk = $appOk; requiredProfiles = $requiredProfiles } | ConvertTo-Json -Compress
`;

  try {
    const { stdout } = await runPowerShell(probeScript, 10_000);
    const trimmed = stdout.trim();
    const parsed = trimmed ? JSON.parse(trimmed) : null;
    if (!parsed || typeof parsed.allowed !== 'boolean') {
      return {
        platform: 'win32',
        state: 'unknown',
        message: '未能读取 Windows 防火墙状态，若手机无法访问请点击一键放行',
        checkedAt
      };
    }

    if (parsed.allowed) {
      return {
        platform: 'win32',
        state: 'allowed',
        message: parsed.fwEnabled === false ? 'Windows 防火墙未开启，手机可直接访问' : 'Windows 防火墙已放行，手机可直接访问',
        checkedAt
      };
    }

    return {
      platform: 'win32',
      state: 'blocked',
      message: `Windows 防火墙尚未放行端口 ${LAN_FIREWALL_PORT_RANGE}，手机可能无法打开页面`,
      checkedAt
    };
  } catch {
    return {
      platform: 'win32',
      state: 'unknown',
      message: '检测 Windows 防火墙状态超时，若手机无法访问可点击一键放行',
      checkedAt
    };
  }
}

/**
 * 通过标准 UAC 提权（RunAs）确保 Windows 上存在固定的局域网同步入站放行规则。
 * 具备幂等性：若检测已放行或无需配置则跳过提权弹窗。
 * @param execPath 待检查的可执行文件路径，默认取 `process.execPath`。
 * @returns 放行结果、是否被用户取消以及刷新后的防火墙状态。
 */
export async function ensureWindowsLanFirewallRule(
  execPath: string = process.execPath
): Promise<{ ok: boolean; cancelled?: boolean; status: LanFirewallStatus; error?: string }> {
  const current = await inspectWindowsLanFirewall(execPath);
  if (current.state === 'allowed' || current.state === 'not_needed') {
    return { ok: true, status: current };
  }

  // 规则参数严格使用转义后的可执行文件路径与固定常量，收窄放行范围至当前程序并覆盖 Domain/Private/Public 网络。
  const safeExec = escapePsSingleQuoted(execPath || '');
  const programSwitch = safeExec ? ` -Program '${safeExec}'` : '';
  const elevatedScript = `
$ErrorActionPreference = 'Stop'
Remove-NetFirewallRule -DisplayName '${LAN_FIREWALL_RULE_NAME}' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName '${LAN_FIREWALL_RULE_NAME}' -Direction Inbound -Protocol TCP -LocalPort ${LAN_FIREWALL_PORT_RANGE}${programSwitch} -Action Allow -Profile Domain,Private,Public -Description 'Allow mobile LAN sync for ShaBiMianShi' | Out-Null
`;
  const elevatedEncoded = encodePowerShell(elevatedScript);

  const launcherScript = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${elevatedEncoded}') -Verb RunAs -Wait -PassThru
exit $proc.ExitCode
`;

  try {
    await runPowerShell(launcherScript, 60_000);
    const verified = await inspectWindowsLanFirewall(execPath);
    if (verified.state === 'allowed') {
      return { ok: true, status: verified };
    }
    return {
      ok: false,
      status: verified,
      error: '防火墙规则写入后未立即生效，请检查系统安全软件设置'
    };
  } catch (err: any) {
    const rawMsg = String(err?.stderr || err?.message || '');
    const cancelled = /canceled by the user|已被用户取消|1223/i.test(rawMsg);
    const refreshed = await inspectWindowsLanFirewall(execPath);
    return {
      ok: false,
      cancelled,
      status: refreshed,
      error: cancelled
        ? '你取消了系统管理员授权；可随时点击“一键放行防火墙”重试'
        : '自动放行防火墙失败，可手动以管理员 PowerShell 执行放行命令'
    };
  }
}

/** 创建绑定到指定可执行文件路径的 Windows 防火墙控制器。 */
export function createWindowsFirewallController(execPath: string = process.execPath): LanFirewallController {
  return {
    inspect: () => inspectWindowsLanFirewall(execPath),
    ensure: () => ensureWindowsLanFirewallRule(execPath)
  };
}
