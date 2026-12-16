// Acceptance checks for scripts/update-host.ps1 (TEXT2SPEAK-17).
//
// - Static contract pins: one-command upgrade reads the installed
//   launcher.cmd (READALOUD_PY/MODEL/VOICES), runs host/install.ps1, kills
//   only ReadAloudLite host python processes (Win32_Process + CommandLine
//   filter), runs host/_smoke.py, supports -WhatIf and -NoKill, needs no
//   admin/RunAs, no hardcoded absolute drive path and ships no secrets.
// - Syntax parse through the real PowerShell parser, skipped cleanly when
//   PowerShell is not available.
// - Dry-run execution (`-WhatIf`) in a temp directory with a dummy non-empty
//   python.exe: all three steps are previewed, nothing is written/copied (run
//   twice to prove idempotence) and -NoKill reports the skipped kill step.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'update-host.ps1');

function findPowerShell() {
  if (process.platform !== 'win32') return null;
  for (const candidate of ['powershell.exe', 'pwsh']) {
    const probe = spawnSync(
      candidate,
      ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
      { encoding: 'utf8', timeout: 20_000 },
    );
    if (probe.status === 0 && String(probe.stdout || '').trim()) return candidate;
  }
  return null;
}

const POWERSHELL = findPowerShell();
const SKIP = POWERSHELL ? false : 'PowerShell is not available on this machine';

const runPowerShell = (args, timeout = 60_000) =>
  spawnSync(POWERSHELL, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    env: { ...process.env },
  });

const describeResult = (result) =>
  `status=${result.status} signal=${result.signal} error=${result.error?.message || ''}\n` +
  `--- stdout ---\n${result.stdout || ''}\n--- stderr ---\n${result.stderr || ''}`;

// ---------------------------------------------------------------------------
// Static pins
// ---------------------------------------------------------------------------

test('scripts/update-host.ps1: exists, non-empty and declares the documented parameters + SupportsShouldProcess', () => {
  assert.ok(existsSync(SCRIPT), 'scripts/update-host.ps1 must exist');
  assert.ok(statSync(SCRIPT).size > 0, 'scripts/update-host.ps1 must not be empty');
  const source = readFileSync(SCRIPT, 'utf8');

  assert.match(source, /^#requires\s+-Version\s+5\.1\b/mu, 'script must target Windows PowerShell 5.1');
  const binding = source.match(/\[CmdletBinding\(([^)]*)\)\]/u);
  assert.ok(binding, 'script must declare [CmdletBinding(...)]');
  assert.match(binding[1], /SupportsShouldProcess\s*=\s*\$true/u, 'script must support -WhatIf via SupportsShouldProcess');

  const paramBlock = source.match(/^param\s*\(([\s\S]*?)^\)/mu);
  assert.ok(paramBlock, 'script must declare a param(...) block');
  for (const name of ['PythonPath', 'ModelDir', 'VoicesFile', 'InstallDir']) {
    assert.match(paramBlock[1], new RegExp(`\\$${name}\\b`, 'u'), `param block must declare $${name}`);
  }
  assert.match(paramBlock[1], /\[switch\]\s*\$NoKill\b/u, 'param block must declare [switch]$NoKill');
});

test('scripts/update-host.ps1: reads launcher.cmd, runs host/install.ps1, kills only the host python, runs _smoke.py', () => {
  const source = readFileSync(SCRIPT, 'utf8');

  // Step 1: reads READALOUD_* from the existing launcher and runs install.ps1.
  assert.match(source, /host\\install\.ps1/u, 'script must reference host\\install.ps1');
  assert.match(source, /&\s*\$installScript\s+@installArgs\b/u, 'script must invoke host\\install.ps1');
  assert.match(source, /launcher\.cmd/u, 'script must read the existing launcher.cmd');
  for (const name of ['READALOUD_PY', 'READALOUD_MODEL', 'READALOUD_VOICES']) {
    assert.ok(source.includes(name), `script must read ${name} from launcher.cmd/env`);
  }

  // Step 2: only python.exe/pythonw.exe whose command line contains the host path.
  assert.match(source, /Win32_Process/u, 'script must inspect Win32_Process');
  assert.match(source, /CommandLine/u, 'script must filter by process CommandLine');
  assert.match(source, /Stop-Process/u, 'script must stop the matched host process');
  assert.match(source, /host\.py/u, 'script must match the host.py command line');
  assert.match(source, /\$NoKill\b/u, 'script must honour -NoKill');
  const noKillBranch = [...source.matchAll(/if\s*\(\s*\$NoKill\s*\)\s*\{([^}]*)\}/gu)];
  assert.ok(
    noKillBranch.some((match) => /Skipped\s*\(-NoKill\)/u.test(match[1])),
    'the -NoKill kill-step branch must state the kill was skipped',
  );

  // Step 3: runs the installed host smoke test.
  assert.match(source, /_smoke\.py/u, 'script must run host\\_smoke.py');
  assert.match(source, /&\s*\$smokePython\b/u, 'script must run _smoke.py with the resolved interpreter');

  // -WhatIf is honoured throughout and nothing is copied in preview mode.
  assert.match(source, /\$WhatIfPreference/u, 'script must branch on $WhatIfPreference');
  assert.ok(source.includes('nothing was copied'), 'the -WhatIf summary must say nothing was copied');
});

test('scripts/update-host.ps1: no admin/RunAs requirement and no hardcoded absolute drive path', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /RunAsAdministrator|-\s*Verb\s+['"]?RunAs\b|Start-Process/iu, 'script must not require elevation');
  assert.doesNotMatch(source, /[A-Za-z]:\\/u, 'script must not hardcode an absolute drive path');
  assert.doesNotMatch(source, /#requires\s+-RunAsAdministrator/iu);
});

// ---------------------------------------------------------------------------
// Real PowerShell checks
// ---------------------------------------------------------------------------

test('scripts/update-host.ps1 parses cleanly with the PowerShell parser', { skip: SKIP }, () => {
  const escaped = SCRIPT.replace(/'/gu, "''");
  const command =
    `$tokens = $null; $errors = $null; ` +
    `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors); ` +
    `if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }; ` +
    `Write-Output 'PARSE_OK'`;
  const result = runPowerShell(['-NoProfile', '-NonInteractive', '-Command', command], 30_000);
  assert.equal(result.status, 0, describeResult(result));
  assert.match(result.stdout, /PARSE_OK/u, describeResult(result));
});

test('scripts/update-host.ps1 -WhatIf: previews all three steps, writes nothing, and is repeatable', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-update-host-'));
  try {
    const dummyPython = path.join(tmp, 'python.exe');
    writeFileSync(dummyPython, 'MZ dummy python interpreter for update-host tests');
    const installDir = path.join(tmp, 'ReadAloudLite');

    const dryRun = () =>
      runPowerShell([
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        SCRIPT,
        '-WhatIf',
        '-PythonPath',
        dummyPython,
        '-InstallDir',
        installDir,
      ]);

    for (const pass of [1, 2]) {
      const result = dryRun();
      assert.equal(result.status, 0, `dry-run pass ${pass} failed: ${describeResult(result)}`);
      const output = `${result.stdout || ''}\n${result.stderr || ''}`;
      for (const marker of ['[1/3]', '[2/3]', '[3/3]', '-WhatIf']) {
        assert.ok(output.includes(marker), `dry-run pass ${pass} must print ${marker}: ${output}`);
      }
      assert.match(output, /nothing was copied/iu, `dry-run pass ${pass} must state nothing was copied: ${output}`);
      assert.equal(existsSync(installDir), false, `dry-run pass ${pass} must not create ${installDir}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/update-host.ps1 -WhatIf -NoKill: skips the kill step explicitly and still writes nothing', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-update-host-'));
  try {
    const dummyDir = path.join(tmp, 'dummy');
    mkdirSync(dummyDir);
    const dummyPython = path.join(dummyDir, 'python.exe');
    writeFileSync(dummyPython, 'MZ dummy python interpreter for update-host tests');
    const installDir = path.join(tmp, 'ReadAloudLite');

    const result = runPowerShell([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      SCRIPT,
      '-WhatIf',
      '-NoKill',
      '-PythonPath',
      dummyPython,
      '-InstallDir',
      installDir,
    ]);
    assert.equal(result.status, 0, `dry-run with -NoKill failed: ${describeResult(result)}`);
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    for (const marker of ['[1/3]', '[2/3]', '[3/3]']) {
      assert.ok(output.includes(marker), `dry-run -NoKill must print ${marker}: ${output}`);
    }
    assert.ok(output.includes('Skipped (-NoKill)'), `dry-run -NoKill must report Skipped (-NoKill): ${output}`);
    assert.match(output, /nothing was copied/iu, `dry-run -NoKill must state nothing was copied: ${output}`);
    assert.equal(existsSync(installDir), false, 'dry-run -NoKill must not create the install dir');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
