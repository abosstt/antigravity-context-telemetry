# Purpose: Install or update Context & Speed for Antigravity App and/or Antigravity IDE (.vsix).
# Usage:   irm https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.ps1 | iex
#          .\install.ps1 -Target auto|app|ide|all
#          $env:AGY_INSTALL_TARGET='ide'; irm https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.ps1 | iex
# Target:  App -> $env:USERPROFILE\.gemini\config\plugins\context-telemetry
#          IDE -> Antigravity IDE (~/.antigravity-ide/extensions + CLI), or other VS Code compatible CLI
# Safety:  No admin rights required. Preserves sidecar_data (update preferences and backups). Requires Node.js >= 22.

param(
  [ValidateSet('auto', 'app', 'ide', 'all')]
  [string]$Target = $env:AGY_INSTALL_TARGET
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($Target)) {
  $Target = 'auto'
} else {
  $Target = $Target.Trim().ToLowerInvariant()
}
if ($Target -notin @('auto', 'app', 'ide', 'all')) {
  throw "Unsupported -Target '$Target'. Use auto, app, ide, or all."
}

$Repo = 'abosstt/antigravity-context-telemetry'
$TargetDir = Join-Path $HOME '.gemini\config\plugins\context-telemetry'
$PluginsRoot = Split-Path -Parent $TargetDir
$RuntimeItems = @('plugin.json', 'hooks.json', 'hooks', 'assets', 'sidecars', 'README.md', 'LICENSE')

function Test-Node22 {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw 'Node.js was not found. Please install Node.js 22 or newer first.'
  }
  $nodeMajor = [int]((& node -e "console.log(process.versions.node.split('.')[0])").Trim())
  if ($nodeMajor -lt 22) {
    throw "Node.js v$nodeMajor detected, but Node.js >= 22 is required (for built-in node:sqlite)."
  }
}

function Get-LocalRepoRoot {
  foreach ($cand in @($PSScriptRoot, (Get-Location).Path)) {
    if ($cand -and (Test-Path (Join-Path $cand 'plugin.json'))) {
      try {
        $manifest = Get-Content (Join-Path $cand 'plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($manifest.name -eq 'context-telemetry') { return $cand }
      } catch {}
    }
  }
  return $null
}

function Get-AntigravityIdeClis {
  $found = [System.Collections.Generic.List[string]]::new()
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $addIfValid = {
    param([string]$p)
    if ($p -and (Test-Path $p -PathType Leaf)) {
      $dir = Split-Path -Parent $p
      $stem = [System.IO.Path]::GetFileNameWithoutExtension($p)
      $cmdSibling = Join-Path $dir ($stem + '.cmd')
      if (($p -notmatch '\.(cmd|bat|exe)$') -and (Test-Path $cmdSibling -PathType Leaf)) {
        $p = $cmdSibling
      }
      $key = Join-Path $dir $stem
      if ($seen.Add($key)) { $found.Add($p) }
    }
  }

  foreach ($name in @('antigravity-ide.cmd', 'antigravity-ide')) {
    $all = Get-Command $name -All -ErrorAction SilentlyContinue
    foreach ($c in $all) { & $addIfValid $c.Source }
  }
  $agyCmd = Get-Command 'antigravity.cmd' -ErrorAction SilentlyContinue
  if ($agyCmd -and $agyCmd.Source -match '\\bin\\') { & $addIfValid $agyCmd.Source }

  # Scan fresh User & Machine PATH in case Antigravity IDE was installed after opening this shell.
  foreach ($scope in @('User', 'Machine')) {
    $rawPath = [Environment]::GetEnvironmentVariable('Path', $scope)
    if ($rawPath) {
      foreach ($dir in ($rawPath -split ';')) {
        $cleanDir = $dir.Trim().Trim('"')
        if (-not $cleanDir) { continue }
        foreach ($binName in @('antigravity-ide.cmd', 'antigravity-ide')) {
          & $addIfValid (Join-Path $cleanDir $binName)
        }
        if ($cleanDir -match '\\bin\\?$') {
          & $addIfValid (Join-Path $cleanDir 'antigravity.cmd')
        }
      }
    }
  }

  # Scan Windows uninstall registry for custom Antigravity IDE install locations.
  foreach ($regPath in @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )) {
    Get-ItemProperty $regPath -ErrorAction SilentlyContinue | Where-Object {
      $_.DisplayName -match 'Antigravity IDE'
    } | ForEach-Object {
      $loc = if ($_.InstallLocation) { $_.InstallLocation.Trim().Trim('"') } else { '' }
      if ($loc) {
        & $addIfValid (Join-Path $loc 'bin\antigravity-ide.cmd')
        & $addIfValid (Join-Path $loc 'bin\antigravity.cmd')
      }
    }
  }

  $localApp = $env:LOCALAPPDATA
  $pf = $env:ProgramFiles
  foreach ($p in @(
    (Join-Path $localApp 'Programs\Antigravity IDE\bin\antigravity-ide.cmd'),
    (Join-Path $localApp 'Programs\Antigravity IDE\bin\antigravity.cmd'),
    (Join-Path $localApp 'Programs\antigravity-ide\bin\antigravity-ide.cmd'),
    (Join-Path $localApp 'Programs\antigravity-ide\bin\antigravity.cmd'),
    (Join-Path $pf 'Antigravity IDE\bin\antigravity-ide.cmd'),
    (Join-Path $pf 'Antigravity IDE\bin\antigravity.cmd')
  )) {
    & $addIfValid $p
  }
  return $found
}

function Get-FallbackEditorClis {
  $found = [System.Collections.Generic.List[string]]::new()
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $addIfValid = {
    param([string]$p)
    if ($p -and (Test-Path $p -PathType Leaf)) {
      $dir = Split-Path -Parent $p
      $stem = [System.IO.Path]::GetFileNameWithoutExtension($p)
      $cmdSibling = Join-Path $dir ($stem + '.cmd')
      if (($p -notmatch '\.(cmd|bat|exe)$') -and (Test-Path $cmdSibling -PathType Leaf)) {
        $p = $cmdSibling
      }
      $key = Join-Path $dir $stem
      if ($seen.Add($key)) { $found.Add($p) }
    }
  }

  foreach ($cmdName in @('code.cmd', 'cursor.cmd', 'codium.cmd')) {
    $all = Get-Command $cmdName -All -ErrorAction SilentlyContinue
    foreach ($c in $all) { & $addIfValid $c.Source }
  }
  foreach ($p in @(
    (Join-Path $env:ProgramFiles 'Microsoft VS Code\bin\code.cmd'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\bin\code.cmd')
  )) {
    & $addIfValid $p
  }
  return $found
}

function Invoke-IdeCliInstall {
  param(
    [string]$CliPath,
    [string]$VsixPath
  )
  try {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    if ($CliPath -match '\.(cmd|bat)$') {
      $psi.FileName = 'cmd.exe'
      $psi.Arguments = "/d /s /c `"`"$CliPath`" --install-extension `"$VsixPath`" --force`""
    } else {
      $psi.FileName = $CliPath
      $psi.Arguments = "`"--install-extension`" `"$VsixPath`" `"--force`""
    }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    if (-not $proc.Start()) {
      return $false
    }
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()

    if (-not $proc.WaitForExit(15000)) {
      Write-Host '[Info] IDE CLI timed out after 15s; switching to direct extension install...' -ForegroundColor Yellow
      try { & taskkill.exe /T /F /PID $proc.Id 2>$null | Out-Null } catch {}
      try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
      return $false
    }
    $proc.WaitForExit()
    if ($proc.ExitCode -eq 0) {
      return $true
    }
    $combined = (($stdoutTask.GetAwaiter().GetResult()) + "`n" + ($stderrTask.GetAwaiter().GetResult())).Trim()
    $firstLine = $combined.Split([char[]]"`r`n", [System.StringSplitOptions]::RemoveEmptyEntries) | Select-Object -First 1
    if ($firstLine) {
      Write-Host "[Info] IDE CLI returned exit $($proc.ExitCode) ($firstLine); switching to direct extension install..." -ForegroundColor Yellow
    }
    return $false
  } catch {
    return $false
  }
}

function Install-VsixToAntigravityDir {
  param(
    [string]$VsixPath,
    [string]$ExtensionsDir
  )
  $stageTemp = Join-Path ([System.IO.Path]::GetTempPath()) ("ct-vsix-unpack-" + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $stageTemp -Force | Out-Null
  try {
    # PowerShell Expand-Archive requires a .zip filename extension.
    $zipCopy = Join-Path $stageTemp 'extension.zip'
    $unpackDir = Join-Path $stageTemp 'unpacked'
    Copy-Item -Path $VsixPath -Destination $zipCopy -Force
    Expand-Archive -Path $zipCopy -DestinationPath $unpackDir -Force

    $nodeScript = @'
const fs = require('node:fs');
const path = require('node:path');

const unpackDir = process.argv[1];
const extensionsDir = path.resolve(process.argv[2]);
const srcExtDir = path.join(unpackDir, 'extension');
const pkgPath = path.join(srcExtDir, 'package.json');
if (!fs.existsSync(pkgPath)) {
  throw new Error('Invalid VSIX: extension/package.json missing');
}
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const publisher = String(pkg.publisher || '').trim().toLowerCase();
const name = String(pkg.name || '').trim().toLowerCase();
const version = String(pkg.version || '').trim();
if (!/^[a-z0-9][a-z0-9._-]*$/.test(publisher) || !/^[a-z0-9][a-z0-9._-]*$/.test(name) || !/^[0-9a-zA-Z._+-]+$/.test(version)) {
  throw new Error('Unsafe package metadata in VSIX');
}

const extId = `${publisher}.${name}`;
const folderName = `${extId}-${version}`;
const destDir = path.resolve(extensionsDir, folderName);
if (path.dirname(destDir) !== extensionsDir) {
  throw new Error('Resolved destination escapes extensions directory');
}

fs.mkdirSync(extensionsDir, { recursive: true });
for (const entry of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const low = entry.name.toLowerCase();
  if (low !== folderName.toLowerCase() && low.startsWith(`${extId}-`)) {
    try {
      fs.rmSync(path.join(extensionsDir, entry.name), { recursive: true, force: true });
    } catch {}
  }
}

if (fs.existsSync(destDir)) {
  try {
    fs.rmSync(destDir, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err;
  }
}

try {
  fs.cpSync(srcExtDir, destDir, { recursive: true, force: true });
} catch (err) {
  if (err?.code === 'EPERM' || err?.code === 'EBUSY') {
    throw new Error(`目标扩展目录正被运行中的 Antigravity IDE 占用 (${destDir})，请先暂时关闭 Antigravity IDE 后重试。`);
  }
  throw err;
}

const regPath = path.join(extensionsDir, 'extensions.json');
let list = [];
if (fs.existsSync(regPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    if (Array.isArray(parsed)) list = parsed;
  } catch {
    list = [];
  }
}
list = list.filter((item) => String(item?.identifier?.id || '').toLowerCase() !== extId);

let locationObj;
if (process.platform === 'win32') {
  const normFs = destDir.replace(/^([A-Z]):/, (_, d) => d.toLowerCase() + ':');
  const fwd = normFs.replace(/\\/g, '/');
  const encodedPath = encodeURI(fwd).replace(/^([a-z]):/i, (_, d) => d.toLowerCase() + '%3A');
  locationObj = {
    $mid: 1,
    fsPath: normFs,
    _sep: 1,
    external: `file:///${encodedPath}`,
    path: `/${fwd}`,
    scheme: 'file',
  };
} else {
  const encoded = encodeURI(destDir);
  locationObj = {
    $mid: 1,
    fsPath: destDir,
    external: `file://${encoded}`,
    path: destDir,
    scheme: 'file',
  };
}

list.push({
  identifier: { id: extId },
  version,
  location: locationObj,
  relativeLocation: folderName,
  metadata: {
    installedTimestamp: Date.now(),
    source: 'vsix',
    targetPlatform: 'undefined',
    updated: false,
    private: false,
    isPreReleaseVersion: false,
    hasPreReleaseVersion: false,
  },
});

const tmpReg = path.join(extensionsDir, `extensions.json.tmp-${process.pid}`);
fs.writeFileSync(tmpReg, JSON.stringify(list), 'utf8');
fs.renameSync(tmpReg, regPath);
console.log(JSON.stringify({ ok: true, id: extId, version, destDir, regPath }));
'@
    $outJson = & node -e $nodeScript $unpackDir $ExtensionsDir
    if ($LASTEXITCODE -ne 0) {
      throw 'Failed to register unpacked VSIX into extensions.json.'
    }
    return $outJson
  } finally {
    if (Test-Path $stageTemp) {
      Remove-Item -Path $stageTemp -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

function Get-LatestReleaseMeta {
  try {
    return Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{
      Accept = 'application/vnd.github+json'
      'User-Agent' = 'antigravity-context-telemetry-installer'
    } -TimeoutSec 12
  } catch {
    return $null
  }
}

Write-Host ''
Write-Host "[Context & Speed] Target=$Target installing / updating..." -ForegroundColor Cyan
Test-Node22

$localRepoRoot = Get-LocalRepoRoot
$tempRoot = $null
try {
  $repoExtractRoot = $null
  $relMeta = $null

  if (-not $localRepoRoot) {
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("ct-install-" + [System.Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
    $relMeta = Get-LatestReleaseMeta
  }

  $ensureExtractedRepo = {
    if ($repoExtractRoot) { return $repoExtractRoot }
    $zipPath = Join-Path $tempRoot 'package.zip'
    $extractDir = Join-Path $tempRoot 'extracted'
    $downloadUrl = $null
    if ($relMeta -and $relMeta.assets) {
      $asset = $relMeta.assets | Where-Object { $_.name -match '\.zip$' } | Select-Object -First 1
      if ($asset -and $asset.browser_download_url) { $downloadUrl = $asset.browser_download_url }
    }
    if (-not $downloadUrl -and $relMeta -and $relMeta.tag_name) {
      $downloadUrl = "https://codeload.github.com/$Repo/zip/refs/tags/$($relMeta.tag_name)"
    }
    if (-not $downloadUrl) {
      $downloadUrl = "https://codeload.github.com/$Repo/zip/refs/heads/main"
    }
    Write-Host "[Context & Speed] Downloading: $downloadUrl"
    Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -TimeoutSec 30 -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

    $manifestFile = Get-ChildItem -Path $extractDir -Filter 'plugin.json' -Recurse | Where-Object {
      try { (Get-Content $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json).name -eq 'context-telemetry' } catch { $false }
    } | Select-Object -First 1
    if (-not $manifestFile) {
      throw 'Downloaded archive does not contain a valid context-telemetry plugin.json.'
    }
    $script:repoExtractRoot = $manifestFile.DirectoryName
    return $script:repoExtractRoot
  }

  $srcRoot = $localRepoRoot

  if ($Target -in @('auto', 'app', 'all')) {
    if (-not $srcRoot) {
      $srcRoot = & $ensureExtractedRepo
    } else {
      Write-Host "[Context & Speed] Installing Antigravity App plugin from: $srcRoot"
    }
    New-Item -ItemType Directory -Path $PluginsRoot -Force | Out-Null
    if (Test-Path $TargetDir) {
      Remove-Item -Path $TargetDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
    foreach ($item in $RuntimeItems) {
      $srcItem = Join-Path $srcRoot $item
      if (Test-Path $srcItem) {
        Copy-Item -Path $srcItem -Destination (Join-Path $TargetDir $item) -Recurse -Force
      }
    }
    Write-Host "[Success] Antigravity App plugin installed to: $TargetDir" -ForegroundColor Green
  }

  if ($Target -in @('auto', 'ide', 'all')) {
    $agyClis = Get-AntigravityIdeClis
    $agyHomeDir = Join-Path $HOME '.antigravity-ide'
    $agyExtRoot = Join-Path $agyHomeDir 'extensions'
    $hasAgyIde = ($agyClis.Count -gt 0) -or (Test-Path $agyHomeDir)

    if ($Target -eq 'auto' -and -not $hasAgyIde) {
      Write-Host '[Info] Antigravity IDE not detected; skipped .vsix auto-install.' -ForegroundColor Yellow
      Write-Host '       Run with -Target ide or use "Extensions -> Install from VSIX..." after installing Antigravity IDE.'
    } else {
      $vsixPath = $null
      if ($localRepoRoot) {
        $buildScript = Join-Path $localRepoRoot 'ide-extension\build-vsix.mjs'
        if (Test-Path $buildScript) {
          Write-Host '[Context & Speed] Building IDE .vsix from local source...'
          & node $buildScript | Out-Null
          if ($LASTEXITCODE -ne 0) { throw 'Failed to build .vsix from ide-extension/build-vsix.mjs.' }
        }
        $built = Get-ChildItem -Path (Join-Path $localRepoRoot 'dist') -Filter '*.vsix' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($built) { $vsixPath = $built.FullName }
      } else {
        if ($relMeta -and $relMeta.assets) {
          $vsixAsset = $relMeta.assets | Where-Object { $_.name -match '\.vsix$' } | Select-Object -First 1
          if ($vsixAsset -and $vsixAsset.browser_download_url) {
            $vsixPath = Join-Path $tempRoot $vsixAsset.name
            Write-Host "[Context & Speed] Downloading VSIX: $($vsixAsset.browser_download_url)"
            Invoke-WebRequest -Uri $vsixAsset.browser_download_url -OutFile $vsixPath -TimeoutSec 30 -UseBasicParsing
          }
        }
        if (-not $vsixPath) {
          $repoRootRemote = & $ensureExtractedRepo
          $remoteBuild = Join-Path $repoRootRemote 'ide-extension\build-vsix.mjs'
          if (-not (Test-Path $remoteBuild)) {
            $branchZip = Join-Path $tempRoot 'main.zip'
            $branchExtract = Join-Path $tempRoot 'main-extracted'
            Write-Host '[Context & Speed] Fetching main branch to build .vsix...'
            Invoke-WebRequest -Uri "https://codeload.github.com/$Repo/zip/refs/heads/main" -OutFile $branchZip -TimeoutSec 30 -UseBasicParsing
            Expand-Archive -Path $branchZip -DestinationPath $branchExtract -Force
            $foundBuild = Get-ChildItem -Path $branchExtract -Filter 'build-vsix.mjs' -Recurse | Select-Object -First 1
            if (-not $foundBuild) { throw 'ide-extension/build-vsix.mjs was not found in repository.' }
            $remoteBuild = $foundBuild.FullName
          }
          Write-Host '[Context & Speed] Building IDE .vsix from downloaded source...'
          & node $remoteBuild | Out-Null
          if ($LASTEXITCODE -ne 0) { throw 'Failed to build .vsix.' }
          $remoteDist = Join-Path (Split-Path -Parent (Split-Path -Parent $remoteBuild)) 'dist'
          $built = Get-ChildItem -Path $remoteDist -Filter '*.vsix' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
          if ($built) { $vsixPath = $built.FullName }
        }
      }

      if (-not $vsixPath -or -not (Test-Path $vsixPath)) {
        throw 'Could not locate or build Context & Speed .vsix package.'
      }

      $installedAgy = $false
      if ($hasAgyIde) {
        foreach ($cli in $agyClis) {
          Write-Host "[Context & Speed] Installing VSIX via Antigravity IDE CLI: $cli"
          if (Invoke-IdeCliInstall -CliPath $cli -VsixPath $vsixPath) {
            $installedAgy = $true
            Write-Host "[Success] Antigravity IDE extension installed via: $cli" -ForegroundColor Green
          }
        }
        if (-not $installedAgy) {
          $resJson = Install-VsixToAntigravityDir -VsixPath $vsixPath -ExtensionsDir $agyExtRoot
          $installedAgy = $true
          Write-Host "[Success] Installed directly into Antigravity IDE extensions directory: $agyExtRoot" -ForegroundColor Green
          Write-Host "          $resJson"
          Write-Host '          Next step: Press Ctrl+Shift+P -> run "Developer: Reload Window" (or restart Antigravity IDE).' -ForegroundColor Cyan
        }
      } else {
        $fallbackClis = Get-FallbackEditorClis
        $installedFallback = $false
        foreach ($cli in $fallbackClis) {
          Write-Host "[Context & Speed] Installing VSIX into IDE CLI: $cli"
          if (Invoke-IdeCliInstall -CliPath $cli -VsixPath $vsixPath) {
            $installedFallback = $true
            Write-Host "[Success] IDE extension installed via: $cli" -ForegroundColor Green
          }
        }
        if (-not $installedFallback) {
          $fallbackDir = Join-Path $HOME '.gemini\config\ide-extensions'
          New-Item -ItemType Directory -Path $fallbackDir -Force | Out-Null
          $destVsix = Join-Path $fallbackDir (Split-Path -Leaf $vsixPath)
          if ($vsixPath -ne $destVsix) {
            Copy-Item -Path $vsixPath -Destination $destVsix -Force
          }
          Write-Host "[Info] No compatible IDE CLI found. Saved VSIX to: $destVsix" -ForegroundColor Yellow
          Write-Host '       Open Antigravity IDE -> Extensions -> "..." -> "Install from VSIX..." and select that file.'
        }
      }
    }
  }
} finally {
  if ($tempRoot -and (Test-Path $tempRoot)) {
    Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
