#!/usr/bin/env bash
# Purpose: Install or update Context & Speed for Antigravity App and/or Antigravity IDE (.vsix).
# Usage:   curl -fsSL https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.sh | bash
#          ./install.sh --target auto|app|ide|all
# Target:  App -> ~/.gemini/config/plugins/context-telemetry
#          IDE -> Antigravity IDE (~/.antigravity-ide/extensions + CLI), or other VS Code compatible CLI
# Safety:  No sudo required. Preserves ~/.gemini/antigravity/sidecar_data/context-telemetry. Requires Node.js >= 22.

set -euo pipefail

TARGET="${AGY_INSTALL_TARGET:-auto}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    -t|--target)
      TARGET="${2:-}"
      shift 2
      ;;
    --target=*)
      TARGET="${1#*=}"
      shift
      ;;
    *)
      echo "[Error] Unknown argument: $1 (expected --target auto|app|ide|all)" >&2
      exit 1
      ;;
  esac
done

TARGET="$(printf '%s' "${TARGET}" | tr '[:upper:]' '[:lower:]')"
case "${TARGET}" in
  auto|app|ide|all) ;;
  *)
    echo "[Error] Invalid target '${TARGET}'. Use auto, app, ide, or all." >&2
    exit 1
    ;;
esac

REPO="abosstt/antigravity-context-telemetry"
PLUGINS_ROOT="${HOME}/.gemini/config/plugins"
TARGET_DIR="${PLUGINS_ROOT}/context-telemetry"
RUNTIME_ITEMS=("plugin.json" "hooks.json" "hooks" "assets" "sidecars" "README.md" "LICENSE")

if ! command -v node >/dev/null 2>&1; then
  echo "[Error] Node.js not found. Please install Node.js >= 22 first." >&2
  exit 1
fi

NODE_MAJOR="$(node -e "console.log(process.versions.node.split('.')[0])")"
if (( NODE_MAJOR < 22 )); then
  echo "[Error] Node.js v${NODE_MAJOR} detected, but Node.js >= 22 is required (for built-in node:sqlite)." >&2
  exit 1
fi

LOCAL_REPO_ROOT=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  CAND="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -f "${CAND}/plugin.json" ]]; then
    LOCAL_REPO_ROOT="${CAND}"
  fi
fi

TEMP_DIR=""
cleanup() {
  if [[ -n "${TEMP_DIR}" && -d "${TEMP_DIR}" ]]; then
    rm -rf "${TEMP_DIR}"
  fi
}
trap cleanup EXIT

RELEASE_JSON=""
fetch_release_json() {
  if [[ -z "${RELEASE_JSON}" ]] && command -v curl >/dev/null 2>&1; then
    RELEASE_JSON="$(curl -fsSL --connect-timeout 10 --max-time 15 "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null || true)"
  fi
}

EXTRACTED_REPO_ROOT=""
ensure_remote_repo() {
  if [[ -n "${EXTRACTED_REPO_ROOT}" ]]; then
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
    echo "[Error] curl and tar are required for remote installation." >&2
    exit 1
  fi
  TEMP_DIR="${TEMP_DIR:-$(mktemp -d)}"
  local tarball="${TEMP_DIR}/repo.tar.gz"
  local extract_dir="${TEMP_DIR}/extracted"
  mkdir -p "${extract_dir}"

  fetch_release_json
  local latest_tag
  latest_tag="$(printf '%s' "${RELEASE_JSON}" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);if(j.tag_name)console.log(j.tag_name);}catch{}});" || true)"
  local tar_url="https://codeload.github.com/${REPO}/tar.gz/refs/heads/main"
  if [[ -n "${latest_tag}" ]]; then
    tar_url="https://codeload.github.com/${REPO}/tar.gz/refs/tags/${latest_tag}"
  fi

  echo "[Context & Speed] Downloading: ${tar_url}"
  curl -fsSL --connect-timeout 10 --max-time 30 "${tar_url}" -o "${tarball}"
  tar -xzf "${tarball}" -C "${extract_dir}"

  local found_manifest
  found_manifest="$(find "${extract_dir}" -maxdepth 3 -name plugin.json | head -n 1 || true)"
  if [[ -z "${found_manifest}" ]]; then
    echo "[Error] Downloaded archive does not contain plugin.json." >&2
    exit 1
  fi
  EXTRACTED_REPO_ROOT="$(dirname "${found_manifest}")"
}

find_antigravity_ide_clis() {
  local cands=(
    "$(command -v antigravity-ide 2>/dev/null || true)"
    "${HOME}/.local/bin/antigravity-ide"
    "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide"
    "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity"
    "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity"
  )
  for c in "${cands[@]}"; do
    if [[ -n "${c}" && -x "${c}" ]]; then
      printf '%s\n' "${c}"
    fi
  done
}

find_fallback_editor_clis() {
  for bin in code cursor codium; do
    local p
    p="$(command -v "${bin}" 2>/dev/null || true)"
    if [[ -n "${p}" && -x "${p}" ]]; then
      printf '%s\n' "${p}"
    fi
  done
  for app_bin in \
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
    "/Applications/Cursor.app/Contents/Resources/app/bin/cursor"; do
    if [[ -x "${app_bin}" ]]; then
      printf '%s\n' "${app_bin}"
    fi
  done
}

install_vsix_to_antigravity_dir() {
  local vsix_path="$1"
  local ext_root="$2"
  local stage_temp
  stage_temp="$(mktemp -d)"
  local unpack_dir="${stage_temp}/unpacked"
  mkdir -p "${unpack_dir}"

  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "${vsix_path}" -d "${unpack_dir}"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "${vsix_path}" "${unpack_dir}" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    zf.extractall(sys.argv[2])
PY
  else
    node - "${vsix_path}" "${unpack_dir}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const zipBuf = fs.readFileSync(process.argv[2]);
const outRoot = path.resolve(process.argv[3]);
let eocdOffset = -1;
for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65558); i--) {
  if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
}
if (eocdOffset < 0) throw new Error('Invalid VSIX zip');
const count = zipBuf.readUInt16LE(eocdOffset + 10);
let off = zipBuf.readUInt32LE(eocdOffset + 16);
for (let i = 0; i < count; i++) {
  if (zipBuf.readUInt32LE(off) !== 0x02014b50) throw new Error('Invalid central header');
  const method = zipBuf.readUInt16LE(off + 10);
  const compSize = zipBuf.readUInt32LE(off + 20);
  const nameLen = zipBuf.readUInt16LE(off + 28);
  const extraLen = zipBuf.readUInt16LE(off + 30);
  const cmtLen = zipBuf.readUInt16LE(off + 32);
  const localOff = zipBuf.readUInt32LE(off + 42);
  const name = zipBuf.slice(off + 46, off + 46 + nameLen).toString('utf8');
  off += 46 + nameLen + extraLen + cmtLen;
  if (name.endsWith('/')) continue;
  const lNameLen = zipBuf.readUInt16LE(localOff + 26);
  const lExtraLen = zipBuf.readUInt16LE(localOff + 28);
  const dataStart = localOff + 30 + lNameLen + lExtraLen;
  const comp = zipBuf.slice(dataStart, dataStart + compSize);
  const raw = method === 0 ? comp : zlib.inflateRawSync(comp);
  const target = path.resolve(outRoot, name);
  if (!target.startsWith(outRoot + path.sep)) throw new Error('Unsafe path in zip');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, raw);
}
NODE
  fi

  node - "${unpack_dir}" "${ext_root}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const unpackDir = process.argv[2];
const extensionsDir = path.resolve(process.argv[3]);
const srcExtDir = path.join(unpackDir, 'extension');
const pkgPath = path.join(srcExtDir, 'package.json');
if (!fs.existsSync(pkgPath)) throw new Error('Invalid VSIX: extension/package.json missing');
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
    throw new Error(`Target extension directory is locked by running Antigravity IDE (${destDir}). Close Antigravity IDE and retry.`);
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
list.push({
  identifier: { id: extId },
  version,
  location: {
    $mid: 1,
    fsPath: destDir,
    external: pathToFileURL(destDir).href,
    path: destDir,
    scheme: 'file',
  },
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
NODE
  rm -rf "${stage_temp}"
}

if [[ "${TARGET}" == "auto" || "${TARGET}" == "app" || "${TARGET}" == "all" ]]; then
  SRC_ROOT=""
  if [[ -n "${LOCAL_REPO_ROOT}" ]]; then
    SRC_ROOT="${LOCAL_REPO_ROOT}"
    echo "[Context & Speed] Installing Antigravity App plugin from: ${SRC_ROOT}"
  else
    ensure_remote_repo
    SRC_ROOT="${EXTRACTED_REPO_ROOT}"
  fi

  mkdir -p "${PLUGINS_ROOT}"
  rm -rf "${TARGET_DIR}"
  mkdir -p "${TARGET_DIR}"
  for item in "${RUNTIME_ITEMS[@]}"; do
    if [[ -e "${SRC_ROOT}/${item}" ]]; then
      cp -R "${SRC_ROOT}/${item}" "${TARGET_DIR}/${item}"
    fi
  done
  echo "[Success] Antigravity App plugin installed to ${TARGET_DIR}"
fi

if [[ "${TARGET}" == "auto" || "${TARGET}" == "ide" || "${TARGET}" == "all" ]]; then
  mapfile -t AGY_CLIS < <(find_antigravity_ide_clis)
  AGY_HOME_DIR="${HOME}/.antigravity-ide"
  AGY_EXT_ROOT="${AGY_HOME_DIR}/extensions"
  HAS_AGY_IDE=0
  if (( ${#AGY_CLIS[@]} > 0 )) || [[ -d "${AGY_HOME_DIR}" ]]; then
    HAS_AGY_IDE=1
  fi

  if [[ "${TARGET}" == "auto" ]] && (( HAS_AGY_IDE == 0 )); then
    echo "[Info] Antigravity IDE not detected; skipped .vsix auto-install."
    echo "       Use --target ide or install dist/*.vsix via Extensions -> Install from VSIX..."
  else
    VSIX_PATH=""
    if [[ -n "${LOCAL_REPO_ROOT}" ]]; then
      if [[ -f "${LOCAL_REPO_ROOT}/ide-extension/build-vsix.mjs" ]]; then
        echo "[Context & Speed] Building IDE .vsix from local source..."
        node "${LOCAL_REPO_ROOT}/ide-extension/build-vsix.mjs" >/dev/null
      fi
      VSIX_PATH="$(find "${LOCAL_REPO_ROOT}/dist" -maxdepth 1 -name '*.vsix' 2>/dev/null | sort | tail -n 1 || true)"
    else
      TEMP_DIR="${TEMP_DIR:-$(mktemp -d)}"
      fetch_release_json
      VSIX_URL="$(printf '%s' "${RELEASE_JSON}" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);const a=(j.assets||[]).find(x=>/\.vsix$/i.test(x.name||''));if(a&&a.browser_download_url)console.log(a.browser_download_url);}catch{}});" || true)"
      if [[ -n "${VSIX_URL}" ]]; then
        VSIX_PATH="${TEMP_DIR}/context-telemetry-ide.vsix"
        echo "[Context & Speed] Downloading VSIX: ${VSIX_URL}"
        curl -fsSL --connect-timeout 10 --max-time 30 "${VSIX_URL}" -o "${VSIX_PATH}"
      else
        ensure_remote_repo
        if [[ -f "${EXTRACTED_REPO_ROOT}/ide-extension/build-vsix.mjs" ]]; then
          node "${EXTRACTED_REPO_ROOT}/ide-extension/build-vsix.mjs" >/dev/null
          VSIX_PATH="$(find "${EXTRACTED_REPO_ROOT}/dist" -maxdepth 1 -name '*.vsix' | sort | tail -n 1 || true)"
        else
          MAIN_TAR="${TEMP_DIR}/main.tar.gz"
          MAIN_DIR="${TEMP_DIR}/main-extracted"
          mkdir -p "${MAIN_DIR}"
          echo "[Context & Speed] Fetching main branch to build .vsix..."
          curl -fsSL --connect-timeout 10 --max-time 30 "https://codeload.github.com/${REPO}/tar.gz/refs/heads/main" -o "${MAIN_TAR}"
          tar -xzf "${MAIN_TAR}" -C "${MAIN_DIR}"
          BUILD_SCRIPT="$(find "${MAIN_DIR}" -maxdepth 4 -name build-vsix.mjs | head -n 1 || true)"
          if [[ -n "${BUILD_SCRIPT}" ]]; then
            node "${BUILD_SCRIPT}" >/dev/null
            VSIX_PATH="$(find "$(dirname "$(dirname "${BUILD_SCRIPT}")")/dist" -maxdepth 1 -name '*.vsix' | sort | tail -n 1 || true)"
          fi
        fi
      fi
    fi

    if [[ -z "${VSIX_PATH}" || ! -f "${VSIX_PATH}" ]]; then
      echo "[Error] Could not locate or build Context & Speed .vsix package." >&2
      exit 1
    fi

    INSTALLED_AGY=0
    if (( HAS_AGY_IDE == 1 )); then
      for cli in "${AGY_CLIS[@]}"; do
        echo "[Context & Speed] Installing VSIX via Antigravity IDE CLI: ${cli}"
        if (command -v timeout >/dev/null 2>&1 && timeout 15 "${cli}" --install-extension "${VSIX_PATH}" --force 2>/dev/null) || \
           (! command -v timeout >/dev/null 2>&1 && "${cli}" --install-extension "${VSIX_PATH}" --force 2>/dev/null); then
          INSTALLED_AGY=1
          echo "[Success] Antigravity IDE extension installed via: ${cli}"
        else
          echo "[Info] IDE CLI install did not complete; switching to direct extension install..."
        fi
      done
      if (( INSTALLED_AGY == 0 )); then
        install_vsix_to_antigravity_dir "${VSIX_PATH}" "${AGY_EXT_ROOT}"
        echo "[Success] Installed directly into Antigravity IDE extensions directory: ${AGY_EXT_ROOT}"
        echo "          Next step: Press Ctrl+Shift+P -> run 'Developer: Reload Window' (or restart Antigravity IDE)."
      fi
    else
      mapfile -t FALLBACK_CLIS < <(find_fallback_editor_clis)
      INSTALLED_ANY=0
      for cli in "${FALLBACK_CLIS[@]}"; do
        echo "[Context & Speed] Installing VSIX into IDE CLI: ${cli}"
        if "${cli}" --install-extension "${VSIX_PATH}" --force; then
          INSTALLED_ANY=1
          echo "[Success] IDE extension installed via: ${cli}"
        fi
      done
      if (( INSTALLED_ANY == 0 )); then
        FALLBACK_DIR="${HOME}/.gemini/config/ide-extensions"
        mkdir -p "${FALLBACK_DIR}"
        DEST_VSIX="${FALLBACK_DIR}/$(basename "${VSIX_PATH}")"
        cp "${VSIX_PATH}" "${DEST_VSIX}"
        echo "[Info] No compatible IDE CLI found. Saved VSIX to: ${DEST_VSIX}"
        echo "       Open Antigravity IDE -> Extensions -> '...' -> 'Install from VSIX...' and select it."
      fi
    fi
  fi
fi
