// Acceptance checks for scripts/bootstrap.ps1 (TEXT2SPEAK-23).
//
// - Static contract pins: one-command bootstrap on a blank Windows machine:
//   PowerShell 5.1, no admin, per-user paths (%LOCALAPPDATA%/%APPDATA%/HKCU),
//   -Mode auto|install|update, -WhatIf/-Offline/-SkipModel/-NoKill,
//   Python 3.11 64-bit discovery + winget/python.org per-user install, real
//   python.exe only (no .cmd/.bat shim, no 0-byte Store alias), package
//   import probe, venv + pip install, snapshot_download of the two Hugging
//   Face repos with allow_patterns=['onnx_update/*'] for the backbone,
//   voices.json generated from vieneu but never overwriting an existing file,
//   host\install.ps1 with fully resolved paths, host\_smoke.py failure is a
//   hard failure, update flow reuses scripts\update-host.ps1 and repairs bad
//   launcher.cmd paths.
// - Syntax parse through the real PowerShell parser (skipped cleanly when
//   PowerShell is not available).
// - Real dry-run executions in temp directories: install preview writes
//   nothing and is repeatable, model-complete skip makes no network call,
//   -Offline fails clearly when the model is missing, existing voices.json
//   is kept, auto mode picks install vs update from launcher.cmd presence and
//   update mode delegates to update-host.ps1 without touching the machine.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'bootstrap.ps1');
const UPDATE_SCRIPT = path.join(ROOT, 'scripts', 'update-host.ps1');
const INSTALL_SCRIPT = path.join(ROOT, 'host', 'install.ps1');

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
// Prefer the full Windows PowerShell 5.1 path so tests that scrub PATH still work.
const POWERSHELL_FULL = (() => {
  if (process.platform !== 'win32') return POWERSHELL;
  const candidate = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(candidate) ? candidate : POWERSHELL;
})();

const runPowerShell = (args, timeout = 90_000, env = process.env) =>
  spawnSync(POWERSHELL_FULL, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    env,
  });

// Environment without READALOUD_* / HF_HOME overrides, to simulate a fresh machine.
const freshMachineEnv = (overrides = {}) => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^readaloud_/iu.test(key) || /^hf_home$/iu.test(key)) delete env[key];
  }
  for (const [name, value] of Object.entries(overrides)) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === name.toLowerCase()) delete env[key];
    }
    env[name] = value;
  }
  return env;
};

const describeResult = (result) =>
  `status=${result.status} signal=${result.signal} error=${result.error?.message || ''}\n` +
  `--- stdout ---\n${result.stdout || ''}\n--- stderr ---\n${result.stderr || ''}`;

// ---------------------------------------------------------------------------
// Static pins
// ---------------------------------------------------------------------------

test('scripts/bootstrap.ps1: exists, non-empty, ASCII/no BOM, PowerShell 5.1 + SupportsShouldProcess', () => {
  assert.ok(existsSync(SCRIPT), 'scripts/bootstrap.ps1 must exist');
  assert.ok(statSync(SCRIPT).size > 0, 'scripts/bootstrap.ps1 must not be empty');
  const bytes = readFileSync(SCRIPT);
  assert.notEqual(bytes[0], 0xef, 'script must not start with a UTF-8 BOM (PowerShell 5.1 reads it safely)');
  const source = bytes.toString('utf8');
  assert.match(source, /^#requires\s+-Version\s+5\.1\b/mu, 'script must target Windows PowerShell 5.1');

  const binding = source.match(/\[CmdletBinding\(([^)]*)\)\]/u);
  assert.ok(binding, 'script must declare [CmdletBinding(...)]');
  assert.match(binding[1], /SupportsShouldProcess\s*=\s*\$true/u, 'script must support -WhatIf via SupportsShouldProcess');

  const paramBlock = source.match(/^param\s*\(([\s\S]*?)^\)/mu);
  assert.ok(paramBlock, 'script must declare a param(...) block');
  assert.match(paramBlock[1], /\[ValidateSet\(\s*['"]auto['"]\s*,\s*['"]install['"]\s*,\s*['"]update['"]\s*\)\]/u,
    'param block must validate -Mode auto|install|update');
  assert.match(paramBlock[1], /\[string\]\s*\$Mode\b[\s\S]*?=\s*['"]auto['"]/u, '-Mode must default to auto');
  for (const name of ['InstallDir', 'PythonPath', 'ModelDir', 'VoicesFile']) {
    assert.match(paramBlock[1], new RegExp(`\\$${name}\\b`, 'u'), `param block must declare $${name}`);
  }
  for (const name of ['Offline', 'SkipModel', 'NoKill']) {
    assert.match(paramBlock[1], new RegExp(`\\[switch\\]\\s*\\$${name}\\b`, 'u'), `param block must declare [switch]$${name}`);
  }
  // -WhatIf comes from SupportsShouldProcess; -Verbose from CmdletBinding.
  assert.match(source, /\$WhatIfPreference/u, 'script must branch on $WhatIfPreference');
});

test('scripts/bootstrap.ps1: no admin requirement and no hardcoded machine/drive path', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /RunAsAdministrator|-\s*Verb\s+['"]?RunAs\b|#requires\s+-RunAsAdministrator/iu,
    'script must not require elevation');
  assert.doesNotMatch(source, /[A-Za-z]:\\/u, 'script must not hardcode an absolute drive path');
  assert.doesNotMatch(source, /F:\\source|\\Users\\Admin\b/iu, 'script must not mention a specific machine path');

  // Per-user roots only, resolved from the environment.
  assert.ok(source.includes('%LOCALAPPDATA%') || source.includes('$env:LOCALAPPDATA'), 'must use LOCALAPPDATA');
  assert.match(source, /Join-Path\s+\$env:LOCALAPPDATA\s+'ReadAloudLite'/u, 'default install dir is %LOCALAPPDATA%\\ReadAloudLite');
  assert.match(source, /Join-Path\s+\$env:APPDATA\s+'CVSS\\voices\\voices\.json'/u,
    'default voices file is %APPDATA%\\CVSS\\voices\\voices.json');
  assert.match(source, /Join-Path\s+\$InstallDir\s+'venv'/u, 'default venv is <InstallDir>\\venv');
  assert.match(source, /Join-Path\s+\$InstallDir\s+'models'/u, 'default model dir is <InstallDir>\\models');
  assert.match(source, /Join-Path\s+\$InstallDir\s+'host'/u, 'installed host dir is <InstallDir>\\host');
});

test('scripts/bootstrap.ps1: Python 3.11 64-bit resolution, real python.exe only, winget + python.org fallback', () => {
  const source = readFileSync(SCRIPT, 'utf8');

  // Rejects shims and the 0-byte Microsoft Store alias; accepts only real .exe.
  assert.match(source, /\.exe['"]\s*\)\s*\{\s*return\s+\$false\s*\}/u, 'must require the .exe extension');
  assert.match(source, /Length\s+-gt\s+0/u, 'must reject empty/0-byte exe aliases');
  assert.match(source, /Microsoft Store/iu, 'must document/skip the Microsoft Store alias trap');
  assert.match(source, /\.cmd\/\.bat|\.cmd.*\.bat/iu, 'must reject .cmd/.bat shims');

  // Priority: -PythonPath / $env:READALOUD_PY, then default venv.
  assert.ok(source.includes('$PythonPath'), 'must honour -PythonPath');
  assert.ok(source.includes('$env:READALOUD_PY'), 'must honour $env:READALOUD_PY');

  // Version + package probes.
  assert.match(source, /Test-Python31164/u);
  assert.match(source, /sys\.version_info/u, 'must verify the interpreter is Python 3.11');
  assert.match(source, /struct\.calcsize\('P'\)/u, 'must verify 64-bit');
  assert.match(source, /import vieneu, onnxruntime, soundfile, librosa/u,
    'must verify vieneu/onnxruntime/soundfile/librosa are importable');

  // Per-user install commands.
  assert.ok(
    source.includes('winget install -e --id Python.Python.3.11 --scope user --accept-package-agreements --accept-source-agreements'),
    'must install Python 3.11 via the documented winget command (user scope)',
  );
  assert.match(source, /python\.org\/ftp\/python\/3\.11\.\d+\/python-3\.11\.\d+-amd64\.exe/u,
    'fallback must point to the official 64-bit python.org installer');
  assert.match(source, /InstallAllUsers=0/u, 'fallback installer must run per-user (no admin)');
  assert.match(source, /-m\s+venv/u, 'must create the venv');
  assert.match(source, /-m\s+pip\s+install\s+-r/u, 'must pip install host\\requirements.txt');
  assert.match(source, /host\\requirements\.txt/u, 'must reference host\\requirements.txt');
  assert.match(source, /exit\s+1/u, 'cannot-install failures must exit non-zero');
  assert.match(source, /Manual fix|Re-run this script/u, 'failure must print clear manual instructions');
});

test('scripts/bootstrap.ps1: Install-Python311 returns only a scalar python.exe path; winget/installer output never enters the success stream (TEXT2SPEAK-24)', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  const fn = source.match(/function\s+Install-Python311\s*\{[\s\S]*?\n\}/u);
  assert.ok(fn, 'Install-Python311 function must exist');
  const body = fn[0];

  const wingetLine = body.match(/^.*& winget install -e --id Python\.Python\.3\.11[^\r\n]*/mu);
  assert.ok(wingetLine, 'winget install command must be present');
  assert.match(wingetLine[0], /(\|\s*Out-(?:Host|Null)\b|>\s*\$null\b)/u,
    'winget stdout must be piped/redirected so it never mixes into the Install-Python311 return value');

  const webLine = body.match(/^.*Invoke-WebRequest[^\r\n]*/mu);
  assert.ok(webLine, 'python.org fallback must use Invoke-WebRequest');
  assert.match(webLine[0], /\|\s*Out-Null\b/u, 'Invoke-WebRequest output must not leak into the return value');

  assert.match(body, /Assert-PythonPath[\s\S]*Find-BasePython311/u,
    'Install-Python311 must validate the discovered path as a single scalar python.exe');
  assert.match(source, /function\s+Assert-PythonPath\b/u, 'scalar python.exe path validation helper must exist');
  for (const receiver of ['$basePython', '$finalPython', '$resolvedPython']) {
    assert.match(source, new RegExp(`${receiver.replace('$', '\\$')}\\s*=\\s*Assert-PythonPath\\b`, 'u'),
      `${receiver} must be validated through Assert-PythonPath before use`);
  }
});

test('scripts/bootstrap.ps1: model download uses exactly the two repos + allow_patterns for backbone, skip/offline/skipmodel', () => {
  const source = readFileSync(SCRIPT, 'utf8');

  const backbone = `snapshot_download('pnnbao-ump/VieNeu-TTS-v3-Turbo', allow_patterns=['onnx_update/*'])`;
  const codec = `snapshot_download('OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX')`;
  assert.ok(source.includes(backbone), 'must download the backbone subset with allow_patterns=[\'onnx_update/*\']');
  assert.ok(source.includes(codec), 'must download the MOSS audio tokenizer repo');
  assert.equal((source.match(/snapshot_download\(/gu) || []).length, 2, 'exactly two snapshot_download calls');

  assert.match(source, /\$env:HF_HOME\s*=\s*\$ModelDirPath/u, 'must set HF_HOME to the resolved model dir');
  assert.match(source, /hub\\models--pnnbao-ump--VieNeu-TTS-v3-Turbo\\snapshots\\\*\\onnx_update/u);
  assert.match(source, /hub\\models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX\\snapshots\\\*/u);

  // Complete layout is skipped without touching the network; -Offline fails;
  // -SkipModel skips the whole step.
  assert.match(source, /if\s*\(\s*\$missing\.Count\s*-eq\s*0\s*\)[\s\S]{0,300}?return/u,
    'complete model must be skipped before any network call');
  assert.match(source, /if\s*\(\s*\$Offline\s*\)[\s\S]{0,500}?exit\s+1/u, '-Offline must fail clearly when incomplete');
  assert.match(source, /if\s*\(\s*\$SkipModel\s*\)/u, 'must honour -SkipModel');
  assert.match(source, /if\s*\(\s*\$WhatIfPreference\s*\)[\s\S]{0,400}?Would download/u,
    '-WhatIf must preview downloads without calling the network');
});

test('scripts/bootstrap.ps1: voices.json from vieneu, schema 2, UTF-8 no BOM, never overwrites existing file', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  assert.ok(source.includes('assets') && source.includes('voices_v3_turbo.json'),
    'must read vieneu assets\\voices_v3_turbo.json');
  assert.match(source, /"schema":\s*2/u, 'must write schema 2');
  assert.match(source, /len\(names\)\s*!=\s*25/u, 'must verify the generated list has 25 voices before writing');
  assert.match(source, /encoding="utf-8"/u, 'Python must write UTF-8 without BOM');
  assert.doesNotMatch(source, /ensure_ascii\s*=\s*True/u, 'voice names must be written as UTF-8, not escaped ASCII');

  // Existing file guard in PowerShell and in Python.
  assert.match(source, /if\s*\(\s*Test-Path\s+-LiteralPath\s+\$VoicesFilePath\s+-PathType\s+Leaf\s*\)[\s\S]{0,300}?return/u,
    'must return before generating when voices.json already exists');
  assert.ok(source.includes('if out.exists():'), 'Python helper must refuse to overwrite an existing voices.json');
  assert.ok(source.includes('never overwritten'), 'output must state existing voices.json is never overwritten');
  assert.match(source, /READALOUD_VOICES/u, 'must honour -VoicesFile / $env:READALOUD_VOICES');
});

test('scripts/bootstrap.ps1: host install + smoke + update delegation; install.ps1/update-host.ps1 contracts intact', () => {
  const source = readFileSync(SCRIPT, 'utf8');

  // Explicit resolved paths passed to host\install.ps1 (no auto-detect ambiguity).
  assert.match(source, /host\\install\.ps1/u, 'must reference host\\install.ps1');
  assert.match(source, /&\s*\$installScript\s+@installArgs\b/u, 'must invoke host\\install.ps1 with resolved args');
  for (const key of ['PythonPath', 'ModelDir', 'VoicesFile', 'InstallDir']) {
    assert.match(source, new RegExp(`${key}\\s*=\\s*\\$`, 'u'), `install args must include ${key}`);
  }

  // Smoke runs the installed script with the launcher interpreter/env and fails loudly.
  assert.ok(source.includes('_smoke.py'), 'must run installed host\\_smoke.py');
  assert.match(source, /&\s*\$smokePython\s+-u\s+\$smokeScript/u, 'must run _smoke.py with the launcher python');
  assert.match(source, /Smoke test failed \(exit/u, 'smoke failure must be a clear failure');

  // Update flow delegates to scripts\update-host.ps1 and keeps its CLI compatible.
  assert.match(source, /scripts\\update-host\.ps1/u, 'must reference scripts\\update-host.ps1');
  assert.match(source, /&\s*\$updateScript\s+@updateArgs\b/u, 'must invoke scripts\\update-host.ps1');
  assert.ok(source.includes('$updateArgs[\'NoKill\']'), 'must forward -NoKill to update-host.ps1');
  assert.ok(source.includes('$updateArgs[\'WhatIf\']'), 'must forward -WhatIf to update-host.ps1');
  assert.match(source, /Test-PythonPackages[\s\S]{0,600}?cannot import the TTS packages/u,
    'update flow must detect a launcher python that lacks the TTS packages');
  assert.match(source, /Test-ModelComplete/u, 'update flow must detect a launcher model dir that is missing/incomplete');
  assert.ok(source.includes('Repair:'), 'update flow must report repaired launcher paths');

  // Next steps after completion.
  assert.ok(source.includes('edge://extensions') && source.includes('chrome://extensions'),
    'must print the extension reload URL hint');
  assert.ok(source.includes('Reload the reading tab'), 'must print the tab reload hint');
  assert.ok(source.includes('idempotent'), 'must state re-running is idempotent');

  // Low-level scripts keep their existing contract markers (not broken by refactor).
  const install = readFileSync(INSTALL_SCRIPT, 'utf8');
  assert.match(install, /GENERATED by host\/install\.ps1/u);
  assert.match(install, /WriteAllText\(\s*\$launcherPath/u);
  assert.match(install, /com\.readaloudlite\.host/u);
  const updateHost = readFileSync(UPDATE_SCRIPT, 'utf8');
  assert.match(updateHost, /&\s*\$installScript\s+@installArgs\b/u);
  assert.match(updateHost, /Win32_Process/u);
  assert.match(updateHost, /_smoke\.py/u);
  assert.match(updateHost, /SupportsShouldProcess\s*=\s*\$true/u);
});

// ---------------------------------------------------------------------------
// Real PowerShell checks
// ---------------------------------------------------------------------------

test('scripts/bootstrap.ps1 parses cleanly with the PowerShell parser', { skip: SKIP }, () => {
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

test('scripts/bootstrap.ps1 Install-Python311: noisy winget stub does not leak into the returned scalar path (TEXT2SPEAK-24)', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-winget-'));
  try {
    const binDir = path.join(tmp, 'bin');
    mkdirSync(binDir, { recursive: true });
    const stubPython = path.join(tmp, 'python.exe');
    writeFileSync(stubPython, 'MZ stub python.exe for Install-Python311 test');
    const wingetStub = [
      '@echo off',
      'echo winget line 1: Found Python 3.11 [Python.Python.3.11]',
      'echo winget line 2: Successfully installed',
      'echo winget line 3: extra noise',
      'exit /b 0',
      '',
    ].join('\r\n');
    writeFileSync(path.join(binDir, 'winget.cmd'), wingetStub, 'ascii');

    const escapedScript = SCRIPT.replace(/'/gu, "''");
    const escapedStubPython = stubPython.replace(/'/gu, "''");
    const escapedBin = binDir.replace(/'/gu, "''");
    const command = [
      `$env:Path = '${escapedBin};' + $env:Path`,
      '$tokens = $null; $errors = $null',
      `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${escapedScript}', [ref]$tokens, [ref]$errors)`,
      "$wanted = @('Test-PythonExe', 'Invoke-PythonCode', 'Test-Python31164', 'Assert-PythonPath', 'Find-BasePython311', 'Install-Python311')",
      '$fns = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and ($wanted -contains $n.Name) }, $true)',
      'foreach ($fn in $fns) { . ([scriptblock]::Create($fn.Extent.Text)) }',
      `function Find-BasePython311 { return '${escapedStubPython}' }`,
      '$result = Install-Python311',
      "$kind = if ($null -eq $result) { 'null' } elseif ($result -is [string]) { 'string' } else { $result.GetType().FullName }",
      'Write-Output "RESULT_KIND=$kind"',
      'Write-Output "RESULT_COUNT=$(@($result).Count)"',
      'Write-Output "RESULT_VALUE=$result"',
      `try { $null = Assert-PythonPath -Value @('winget line 1', '${escapedStubPython}') -Label 'Resolved Python'; Write-Output 'ARRAY_CHECK=no-throw' } catch { Write-Output "ARRAY_CHECK=throw:$($_.Exception.Message)" }`,
    ].join('; ');
    const result = runPowerShell(['-NoProfile', '-NonInteractive', '-Command', command], 60_000);
    assert.equal(result.status, 0, describeResult(result));
    assert.match(result.stdout, /RESULT_KIND=string/u, describeResult(result));
    assert.match(result.stdout, /RESULT_COUNT=1/u, describeResult(result));
    assert.ok(result.stdout.includes(`RESULT_VALUE=${stubPython}`), describeResult(result));
    assert.doesNotMatch(result.stdout, /RESULT_VALUE=.*winget line/u, 'winget stdout must not be mixed into the returned path');
    assert.match(result.stdout, /ARRAY_CHECK=throw:.*instead of a single python\.exe path/u, describeResult(result));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -WhatIf: previews install on a blank machine, writes nothing, keeps existing voices.json, repeatable', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const dummyPython = path.join(tmp, 'python.exe');
    writeFileSync(dummyPython, 'MZ dummy python interpreter for bootstrap tests');
    const installDir = path.join(tmp, 'ReadAloudLite');
    const modelDir = path.join(tmp, 'missing-models');
    const voicesFile = path.join(tmp, 'voices.json');
    const sentinel = '{"schema":2,"voices":["Adam bựa"]}';
    writeFileSync(voicesFile, sentinel, 'utf8');

    const dryRun = () =>
      runPowerShell([
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
        '-WhatIf', '-SkipModel',
        '-PythonPath', dummyPython,
        '-ModelDir', modelDir,
        '-VoicesFile', voicesFile,
        '-InstallDir', installDir,
      ]);

    for (const pass of [1, 2]) {
      const result = dryRun();
      assert.equal(result.status, 0, `dry-run pass ${pass} failed: ${describeResult(result)}`);
      const output = `${result.stdout || ''}\n${result.stderr || ''}`;
      for (const marker of ['[1/5]', '[2/5]', '[3/5]', '[4/5]', '[5/5]', '-WhatIf', 'nothing was downloaded, installed, copied or written']) {
        assert.ok(output.includes(marker), `dry-run pass ${pass} must print ${marker}: ${output}`);
      }
      assert.match(output, /Mode\s*:\s*auto -> install/u, 'auto mode without launcher.cmd must select install');
      assert.match(output, /already exists at .*voices\.json - kept as-is/u, 'existing voices.json must not be overwritten');
      assert.match(output, /Would run smoke test/u, 'must preview the smoke step');
      assert.ok(output.includes(`Would run smoke test: "${dummyPython}" -u`),
        `smoke preview must use the resolved -PythonPath interpreter: ${output}`);
      assert.equal(readFileSync(voicesFile, 'utf8'), sentinel, 'existing voices.json must stay untouched');
      assert.equal(existsSync(installDir), false, `dry-run pass ${pass} must not create ${installDir}`);
      assert.equal(existsSync(modelDir), false, `dry-run pass ${pass} must not create ${modelDir}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -WhatIf: complete model layout is skipped (no network), missing layout is only previewed', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const dummyPython = path.join(tmp, 'python.exe');
    writeFileSync(dummyPython, 'MZ dummy python interpreter for bootstrap tests');
    const installDir = path.join(tmp, 'ReadAloudLite');
    const modelDir = path.join(tmp, 'models');
    const voicesFile = path.join(tmp, 'voices.json');
    mkdirSync(path.join(modelDir, 'hub', 'models--pnnbao-ump--VieNeu-TTS-v3-Turbo', 'snapshots', 'sha1', 'onnx_update'), { recursive: true });
    mkdirSync(path.join(modelDir, 'hub', 'models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX', 'snapshots', 'sha2'), { recursive: true });

    const complete = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf',
      '-PythonPath', dummyPython,
      '-ModelDir', modelDir,
      '-VoicesFile', voicesFile,
      '-InstallDir', installDir,
    ]);
    assert.equal(complete.status, 0, describeResult(complete));
    const completeOut = `${complete.stdout || ''}\n${complete.stderr || ''}`;
    assert.match(completeOut, /already present .* skipped \(no network\)/u, completeOut);
    assert.equal(existsSync(voicesFile), false, 'dry-run must not create voices.json');
    assert.equal(existsSync(installDir), false, 'dry-run must not create install dir');

    // Missing layout: preview the download, still no files written.
    const emptyModelDir = path.join(tmp, 'empty-models');
    const missing = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf',
      '-PythonPath', dummyPython,
      '-ModelDir', emptyModelDir,
      '-VoicesFile', voicesFile,
      '-InstallDir', installDir,
    ]);
    assert.equal(missing.status, 0, describeResult(missing));
    const missingOut = `${missing.stdout || ''}\n${missing.stderr || ''}`;
    assert.match(missingOut, /Would download pnnbao-ump\/VieNeu-TTS-v3-Turbo/u, missingOut);
    assert.match(missingOut, /Would download OpenMOSS-Team\/MOSS-Audio-Tokenizer-Nano-ONNX/u, missingOut);
    assert.equal(existsSync(emptyModelDir), false, 'preview must not create the model dir');
    assert.equal(existsSync(installDir), false, 'preview must not create the install dir');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -WhatIf: fresh machine preview without -PythonPath or a venv yet succeeds and writes nothing', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const installDir = path.join(tmp, 'ReadAloudLite');
    const modelDir = path.join(tmp, 'missing-models');
    const voicesFile = path.join(tmp, 'voices.json');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    // Hermetic: empty per-user/system roots and a PATH without py.exe/python
    // so Find-BasePython311 cannot see a host-installed Python 3.11. On a real
    // fresh machine (and on a host that already ran bootstrap/winget) this
    // preview must still choose to install Python 3.11 and create the venv.
    const env = freshMachineEnv({
      LOCALAPPDATA: path.join(tmp, 'localappdata'),
      APPDATA: path.join(tmp, 'appdata'),
      ProgramFiles: path.join(tmp, 'ProgramFiles'),
      'ProgramFiles(x86)': path.join(tmp, 'ProgramFiles(x86)'),
      ProgramW6432: path.join(tmp, 'ProgramFiles'),
      Path: `${systemRoot}\\System32;${systemRoot}\\System32\\WindowsPowerShell\\v1.0`,
    });

    const result = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf', '-SkipModel',
      '-ModelDir', modelDir,
      '-VoicesFile', voicesFile,
      '-InstallDir', installDir,
    ], 90_000, env);
    assert.equal(result.status, 0, `fresh-machine -WhatIf must not fail: ${describeResult(result)}`);
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    for (const marker of ['[1/5]', '[2/5]', '[3/5]', '[4/5]', '[5/5]', 'Would install Python 3.11', 'Would create venv']) {
      assert.ok(output.includes(marker), `fresh-machine preview must print ${marker}: ${output}`);
    }
    assert.match(output, /Mode\s*:\s*auto -> install/u, 'no launcher.cmd must select install');
    assert.match(output, /Would run host\\install\.ps1 -PythonPath ".*\\venv\\Scripts\\python\.exe"/u,
      `preview must show the resolved install.ps1 call: ${output}`);
    assert.match(output, /Would copy host files .*NativeMessagingHosts/u, `preview must describe install.ps1 output: ${output}`);
    assert.match(output, /Would run smoke test/u, 'preview must show the smoke step');
    assert.match(output, /Would run smoke test: ".*\\venv\\Scripts\\python\.exe" /u,
      `fresh-machine smoke preview must use the venv python that would be created: ${output}`);
    assert.match(output, /nothing was downloaded, installed, copied or written/u, output);
    assert.doesNotMatch(`${result.stderr || ''}`, /Cannot bind argument|Không thấy python\.exe/u,
      `preview must not fail on the not-yet-created venv python: ${describeResult(result)}`);
    assert.equal(existsSync(installDir), false, 'fresh-machine preview must not create the install dir');
    assert.equal(existsSync(modelDir), false, 'fresh-machine preview must not create the model dir');
    assert.equal(existsSync(voicesFile), false, 'fresh-machine preview must not create voices.json');
    // PowerShell itself may create its own cache dirs under the temp LOCALAPPDATA;
    // the bootstrap script must not write any install tree or Python there.
    assert.equal(existsSync(path.join(tmp, 'localappdata', 'ReadAloudLite')), false, 'fresh-machine preview must not create ReadAloudLite under LOCALAPPDATA');
    assert.equal(existsSync(path.join(tmp, 'localappdata', 'Programs', 'Python')), false, 'fresh-machine preview must not create a Python dir under LOCALAPPDATA');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -WhatIf: unusable python.exe at the default Python311 locations is rejected and preview still installs', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const localAppData = path.join(tmp, 'localappdata');
    const programFiles = path.join(tmp, 'ProgramFiles');
    // Non-working stubs at every fixed candidate path Find-BasePython311 probes.
    const fakeCandidates = [
      path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
      path.join(programFiles, 'Python311', 'python.exe'),
    ];
    for (const fake of fakeCandidates) {
      mkdirSync(path.dirname(fake), { recursive: true });
      writeFileSync(fake, 'MZ not a working interpreter');
    }
    const installDir = path.join(tmp, 'ReadAloudLite');
    const modelDir = path.join(tmp, 'missing-models');
    const voicesFile = path.join(tmp, 'voices.json');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const env = freshMachineEnv({
      LOCALAPPDATA: localAppData,
      APPDATA: path.join(tmp, 'appdata'),
      ProgramFiles: programFiles,
      'ProgramFiles(x86)': path.join(tmp, 'ProgramFiles(x86)'),
      ProgramW6432: programFiles,
      Path: `${systemRoot}\\System32;${systemRoot}\\System32\\WindowsPowerShell\\v1.0`,
    });

    const result = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf', '-SkipModel',
      '-ModelDir', modelDir,
      '-VoicesFile', voicesFile,
      '-InstallDir', installDir,
    ], 90_000, env);
    assert.equal(result.status, 0, `unusable Python311 candidates must not crash the preview: ${describeResult(result)}`);
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    assert.ok(output.includes('Would install Python 3.11'), `unusable candidates must not count as an installed Python 3.11: ${output}`);
    assert.ok(output.includes('Would create venv'), `preview must still plan to create the venv: ${output}`);
    assert.equal(existsSync(installDir), false, 'preview must not create the install dir');
    assert.equal(existsSync(voicesFile), false, 'preview must not create voices.json');
    assert.equal(readFileSync(fakeCandidates[0], 'utf8'), 'MZ not a working interpreter', 'preview must not touch candidate python.exe');
    assert.equal(readFileSync(fakeCandidates[1], 'utf8'), 'MZ not a working interpreter', 'preview must not touch candidate python.exe');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -WhatIf: update preview with stale launcher paths and no usable python on PATH succeeds and writes nothing', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const installDir = path.join(tmp, 'ReadAloudLite');
    const hostDir = path.join(installDir, 'host');
    mkdirSync(hostDir, { recursive: true });
    const launcher = path.join(hostDir, 'launcher.cmd');
    const originalLauncher = [
      '@echo off',
      `set "READALOUD_PY=${path.join(tmp, 'stale', 'python.exe')}"`,
      `set "READALOUD_MODEL=${path.join(tmp, 'stale-models')}"`,
      `set "READALOUD_VOICES=${path.join(tmp, 'stale-voices.json')}"`,
      '"%READALOUD_PY%" -u "%~dp0host.py"',
      '',
    ].join('\r\n');
    writeFileSync(launcher, originalLauncher, 'utf8');

    const modelDir = path.join(tmp, 'models');
    const voicesFile = path.join(tmp, 'voices.json');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const env = freshMachineEnv({ Path: `${systemRoot}\\System32;${systemRoot}` });

    const result = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf', '-NoKill', '-SkipModel',
      '-ModelDir', modelDir,
      '-VoicesFile', voicesFile,
      '-InstallDir', installDir,
    ], 90_000, env);
    assert.equal(result.status, 0, `update -WhatIf without any python must not crash: ${describeResult(result)}`);
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    assert.match(output, /Mode\s*:\s*auto -> update/u, 'existing launcher.cmd must select update');
    assert.match(output, /Python\s*:\s*\(auto-detect preview\)/u, output);
    assert.match(output, /Delegating .* scripts\\update-host\.ps1/u, output);
    for (const marker of ['[1/3]', '[2/3]', '[3/3]', 'Skipped (-NoKill)', 'nothing was copied', 'nothing was downloaded, installed, copied or written']) {
      assert.ok(output.includes(marker), `update preview must print ${marker}: ${output}`);
    }
    assert.doesNotMatch(`${result.stderr || ''}`, /Cannot bind argument|Không thấy python\.exe/u,
      `preview must not fail on missing python: ${describeResult(result)}`);
    assert.equal(readFileSync(launcher, 'utf8'), originalLauncher, 'launcher.cmd must not be modified in -WhatIf');
    assert.equal(existsSync(modelDir), false, 'update preview must not create the model dir');
    assert.equal(existsSync(voicesFile), false, 'update preview must not create voices.json');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -Offline -WhatIf: fails clearly (non-zero) when the model is missing and writes nothing', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const dummyPython = path.join(tmp, 'python.exe');
    writeFileSync(dummyPython, 'MZ dummy python interpreter for bootstrap tests');
    const installDir = path.join(tmp, 'ReadAloudLite');
    const modelDir = path.join(tmp, 'missing-models');

    const result = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf', '-Offline',
      '-PythonPath', dummyPython,
      '-ModelDir', modelDir,
      '-VoicesFile', path.join(tmp, 'voices.json'),
      '-InstallDir', installDir,
    ]);
    assert.notEqual(result.status, 0, `-Offline without model must fail: ${describeResult(result)}`);
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    assert.match(output, /-Offline was given/u, output);
    assert.match(output, /Re-run without -Offline/u, output);
    assert.equal(existsSync(installDir), false, '-Offline failure must not create the install dir');
    assert.equal(existsSync(modelDir), false, '-Offline failure must not create the model dir');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/bootstrap.ps1 -WhatIf: auto detects installed launcher.cmd -> update flow, delegates to update-host.ps1, repairs paths, writes nothing', { skip: SKIP }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'readaloud-bootstrap-'));
  try {
    const dummyPython = path.join(tmp, 'python.exe');
    writeFileSync(dummyPython, 'MZ dummy python interpreter for bootstrap tests');
    const installDir = path.join(tmp, 'ReadAloudLite');
    const hostDir = path.join(installDir, 'host');
    mkdirSync(hostDir, { recursive: true });
    const launcher = path.join(hostDir, 'launcher.cmd');
    const originalLauncher = [
      '@echo off',
      `set "READALOUD_PY=${path.join(tmp, 'stale', 'python.exe')}"`,
      `set "READALOUD_MODEL=${path.join(tmp, 'stale-models')}"`,
      `set "READALOUD_VOICES=${path.join(tmp, 'stale-voices.json')}"`,
      '"%READALOUD_PY%" -u "%~dp0host.py"',
      '',
    ].join('\r\n');
    writeFileSync(launcher, originalLauncher, 'utf8');

    const modelDir = path.join(tmp, 'models');
    const voicesFile = path.join(tmp, 'voices.json');

    const result = runPowerShell([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-WhatIf', '-NoKill', '-SkipModel',
      '-PythonPath', dummyPython,
      '-ModelDir', modelDir,
      '-VoicesFile', voicesFile,
      '-InstallDir', installDir,
    ]);
    assert.equal(result.status, 0, describeResult(result));
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    assert.match(output, /Mode\s*:\s*auto -> update/u, 'auto mode with existing launcher.cmd must select update');
    assert.match(output, /Delegating .* scripts\\update-host\.ps1/u, output);
    for (const marker of ['[1/3]', '[2/3]', '[3/3]', 'Skipped (-NoKill)', 'nothing was copied']) {
      assert.ok(output.includes(marker), `update preview must print ${marker}: ${output}`);
    }
    assert.equal(readFileSync(launcher, 'utf8'), originalLauncher, 'launcher.cmd must not be modified in -WhatIf');
    assert.equal(existsSync(modelDir), false, 'update preview must not create the model dir');
    assert.equal(existsSync(voicesFile), false, 'update preview must not create voices.json');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
