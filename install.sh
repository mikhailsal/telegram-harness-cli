#!/usr/bin/env bash
set -euo pipefail

# Installs the packaged release and any missing per-user tools.
cache_root=${XDG_CACHE_HOME:-"$HOME/.cache"}/telegram-harness-cli
toolchain_root=${XDG_DATA_HOME:-"$HOME/.local/share"}/thc/toolchains
node_version=24.22.0
codex_version=0.169.0
repository=mikhailsal/telegram-harness-cli
work_dir=
tool_work_dir=
selected_harness=codex
selected_release=
source_only=false
init_args=()
release_asset=telegram-harness-cli.tar.gz

fail() { printf 'bootstrap: %s\n' "$*" >&2; exit 1; }
require() { command -v "$1" >/dev/null 2>&1 || fail "Missing required command: $1"; }
cleanup() {
  if [[ -n $work_dir && -d $work_dir ]]; then rm -rf -- "$work_dir"; fi
  if [[ -n $tool_work_dir && -d $tool_work_dir ]]; then rm -rf -- "$tool_work_dir"; fi
}
trap cleanup EXIT

check_prerequisites() {
  [[ $(uname -s) == Linux ]] || fail 'Only Linux is supported.'
  case $(uname -m) in x86_64|aarch64|arm64) ;; *) fail "Unsupported architecture: $(uname -m)" ;; esac
  for command in curl tar sha256sum flock mktemp awk; do require "$command"; done
}

show_help() {
  printf '%s\n' 'Usage: bash install.sh [--source | --release VERSION] [thc init options]' \
    'Install the latest GitHub release. Use --source to build main, or --release to select a tag.' \
    'Select --harness codex, agy, claudecode, or freehand. Use --no-start to prepare without systemd.'
}

select_options() {
  local seen=false explicit_dir=false
  while (($#)); do
    case $1 in
      --harness)
        [[ $seen == false ]] || fail 'Option --harness was specified twice.'
        [[ $# -ge 2 && $2 != --* ]] || fail '--harness requires a value.'
        selected_harness=$2
        seen=true
        init_args+=("$1" "$2")
        shift 2
        ;;
      --harness=*)
        [[ $seen == false ]] || fail 'Option --harness was specified twice.'
        selected_harness=${1#--harness=}
        [[ -n $selected_harness ]] || fail '--harness requires a value.'
        seen=true
        init_args+=("$1")
        shift
        ;;
      --source) source_only=true; shift ;;
      --help) show_help; exit 0 ;;
      --dir|--dir=*) explicit_dir=true; init_args+=("$1"); shift ;;
      --release)
        [[ -z $selected_release && $# -ge 2 && $2 =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
          fail '--release requires one version in X.Y.Z format.'
        selected_release=$2
        shift 2
        ;;
      *) init_args+=("$1"); shift ;;
    esac
  done
  case $selected_harness in
    codex|agy|claudecode|freehand) ;;
    *) fail "Unsupported harness: $selected_harness (expected codex, agy, claudecode, or freehand)." ;;
  esac
  if [[ $source_only == true && -n $selected_release ]]; then
    fail '--source and --release cannot be combined.'
  fi
  if [[ $explicit_dir == false ]]; then init_args=(--dir "$PWD" "${init_args[@]}"); fi
}

require_agy() {
  command -v agy >/dev/null 2>&1 && return
  fail 'Missing required command: agy. Install Antigravity CLI with: curl -fsSL https://antigravity.google/cli/install.sh | bash'
}

node_is_compatible() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); process.exit(a>24 || (a===24 && (b>22 || (b===22 && c>=0))) ? 0 : 1)' >/dev/null 2>&1
}

install_node() {
  local arch archive base
  case $(uname -m) in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail "Unsupported architecture: $(uname -m)" ;;
  esac
  archive=node-v${node_version}-linux-${arch}.tar.gz
  base=https://nodejs.org/dist/v${node_version}
  if [[ ! -x $toolchain_root/node-v${node_version}/bin/node ]]; then
    curl -fsSL --connect-timeout 15 --max-time 300 "$base/SHASUMS256.txt" -o "$work_dir/SHASUMS256.txt"
    curl -fsSL --connect-timeout 15 --max-time 300 "$base/$archive" -o "$work_dir/$archive"
    awk -v file="$archive" '$2 == file { print }' "$work_dir/SHASUMS256.txt" > "$work_dir/checksum"
    [[ -s $work_dir/checksum ]] || fail 'Node checksum was not found.'
    (cd "$work_dir" && sha256sum -c checksum) >&2
    mkdir "$tool_work_dir/node"
    tar -xzf "$work_dir/$archive" -C "$tool_work_dir/node" --strip-components=1
    mv "$tool_work_dir/node" "$toolchain_root/node-v${node_version}"
  fi
  PATH="$toolchain_root/node-v${node_version}/bin:$PATH"
  export PATH
}

install_codex() {
  if ! command -v codex >/dev/null 2>&1; then
    if [[ ! -x $toolchain_root/codex-${codex_version}/bin/codex ]]; then
      if ! command -v npm >/dev/null 2>&1; then install_node; fi
      mkdir "$tool_work_dir/codex"
      npm install --global --prefix "$tool_work_dir/codex" "@openai/codex@$codex_version" >&2
      mv "$tool_work_dir/codex" "$toolchain_root/codex-${codex_version}"
    fi
    PATH="$toolchain_root/codex-${codex_version}/bin:$PATH"
    export PATH
  fi
}

resolve_commit() {
  curl -fsSL --connect-timeout 15 --max-time 300 "https://api.github.com/repos/$repository/commits/main" -o "$work_dir/commit.json"
  node -e 'const c=require(process.argv[1]); const s=c.sha; const t=Date.parse(c.commit?.committer?.date); if (!/^[a-f0-9]{40}$/.test(s) || !Number.isFinite(t)) process.exit(1); console.log(s, Math.floor(t/1000))' "$work_dir/commit.json"
}

build_source() {
  local sha=$1 timestamp=$2 destination=$cache_root/source-$1
  if [[ ! -f $destination/dist/cli/main.js ]]; then
    if ! command -v npm >/dev/null 2>&1; then install_node; fi
    curl -fsSL --connect-timeout 15 --max-time 300 "https://codeload.github.com/$repository/tar.gz/$sha" -o "$work_dir/source.tar.gz"
    mkdir "$work_dir/source"
    tar -xzf "$work_dir/source.tar.gz" -C "$work_dir/source" --strip-components=1
    node - "$work_dir/source" "0.0.0-source.$timestamp.g${sha:0:12}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [dir, version] = process.argv.slice(2);
for (const name of ['package.json', 'package-lock.json']) {
  const file = path.join(dir, name);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.version = version;
  if (data.packages?.['']) data.packages[''].version = version;
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
NODE
    # The build needs TypeScript even if NODE_ENV=production. Claude Code
    # comes from the user's PATH, so the build can omit optional binaries.
    (cd "$work_dir/source" && npm ci --include=dev --omit=optional --ignore-scripts && npm run build) >&2
    [[ -f $work_dir/source/dist/cli/main.js ]] || fail 'Build did not produce the CLI.'
    [[ ! -e $destination ]] || fail "Incomplete cache exists: $destination"
    mv "$work_dir/source" "$destination"
  fi
}

release_metadata() {
  local endpoint=latest
  if [[ -n $selected_release ]]; then endpoint=tags/v$selected_release; fi
  curl -fsSL --connect-timeout 15 --max-time 30 \
    "https://api.github.com/repos/$repository/releases/$endpoint" -o "$work_dir/release.json" ||
    fail 'Could not fetch the GitHub release. Check connectivity and retry.'
  node - "$work_dir/release.json" "$release_asset" <<'NODE'
const [file, name] = process.argv.slice(2);
const { tag_name: tag, assets } = require(file);
if (!/^v\d+\.\d+\.\d+$/.test(tag) || !Array.isArray(assets)) process.exit(1);
const match = assets.find(asset => asset.name === name);
// v0.3.0 predates packaged releases. Keep source onboarding working until
// the first release with an installer archive is published.
if (tag === 'v0.3.0' && !match) {
  console.log(tag);
} else {
  if (!/^sha256:[a-f0-9]{64}$/.test(match?.digest)) process.exit(1);
  console.log(tag, match.digest.slice(7));
}
NODE
}

prepare_release() {
  local tag=$1 digest=$2 destination=$cache_root/release-$1-$2
  if [[ ! -f $destination/.thc-release-bundle ]]; then
    curl -fsSL --connect-timeout 15 --max-time 300 \
      "https://github.com/$repository/releases/download/$tag/$release_asset" \
      -o "$work_dir/$release_asset"
    (cd "$work_dir" && printf '%s  %s\n' "$digest" "$release_asset" | sha256sum -c >&2) ||
      fail "Checksum mismatch for $tag. Retry thc installation."
    mkdir "$work_dir/package"
    tar -xzf "$work_dir/$release_asset" -C "$work_dir/package" --strip-components=1
    [[ -f $work_dir/package/.thc-release-bundle && -f $work_dir/package/dist/cli/main.js ]] ||
      fail "Incomplete package for $tag."
    node -e 'if (require(process.argv[1]).version !== process.argv[2]) process.exit(1)' \
      "$work_dir/package/package.json" "${tag#v}" || fail "Package version does not match $tag."
    mv -T "$work_dir/package" "$destination"
  fi
  package_dir=$destination
}

prepare_source() {
  local sha timestamp commit
  printf 'bootstrap: resolving current source...\n' >&2
  commit=$(resolve_commit) || fail 'Could not resolve the main commit.'
  read -r sha timestamp <<< "$commit"
  [[ -n ${sha:-} && -n ${timestamp:-} ]] || fail 'Could not resolve the main commit.'
  printf 'bootstrap: preparing source %s...\n' "$sha" >&2
  build_source "$sha" "$timestamp"
  package_dir=$cache_root/source-$sha
}

prepare_package() {
  local metadata tag digest
  if [[ $source_only == true ]]; then prepare_source; return; fi
  metadata=$(release_metadata) || fail 'The selected GitHub release has no valid installation archive.'
  read -r tag digest <<< "$metadata"
  if [[ -n $selected_release && $tag != "v$selected_release" ]]; then
    fail 'GitHub returned a different release than requested.'
  fi
  if [[ -z $digest ]]; then
    [[ -z $selected_release ]] || fail "$tag predates packaged releases."
    printf 'bootstrap: packaged releases are not available yet. Building main.\n' >&2
    prepare_source
    return
  fi
  printf 'bootstrap: preparing release %s...\n' "$tag" >&2
  prepare_release "$tag" "$digest"
}

setup_shell_path() {
  local helper=$package_dir/dist/cli/shell-path.js
  [[ -t 1 && -f $helper ]] || return 0
  node --input-type=module - "$helper" <<'NODE'
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
const { persistLocalBinPath } = await import(pathToFileURL(process.argv[2]).href);
const result = await persistLocalBinPath({
  home: homedir(),
  shell: process.env.SHELL || '/bin/bash',
  env: process.env,
  interactive: true
});
if (result.status === 'added') console.error('bootstrap: configured ~/.local/bin for new shells.');
if (result.status === 'unsupported' || result.status === 'unwritable') {
  console.error('bootstrap: to activate thc in this shell, run: export PATH="${PATH:+$PATH:}$HOME/.local/bin"');
}
NODE
}

main() {
  select_options "$@"
  if [[ $selected_harness == agy ]]; then require_agy; fi
  check_prerequisites
  mkdir -p "$cache_root" "$toolchain_root"
  exec 9>"$toolchain_root/bootstrap.lock"
  flock -w 120 9 || fail 'Timed out waiting for another bootstrap.'
  work_dir=$(mktemp -d "$cache_root/.bootstrap.XXXXXXXX")
  tool_work_dir=$(mktemp -d "$toolchain_root/.bootstrap.XXXXXXXX")
  printf 'bootstrap: preparing toolchain...\n' >&2
  if ! node_is_compatible; then install_node; fi
  if [[ $selected_harness == codex ]]; then install_codex; fi
  prepare_package
  cleanup
  work_dir=
  tool_work_dir=
  flock -u 9
  if [[ ${THC_INSTALL_NO_TTY:-} != 1 ]] && { : </dev/tty; } 2>/dev/null; then
    THC_BOOTSTRAP=1 node "$package_dir/dist/cli/main.js" init "${init_args[@]}" </dev/tty
  else
    THC_BOOTSTRAP=1 node "$package_dir/dist/cli/main.js" init "${init_args[@]}" </dev/null
  fi
  setup_shell_path || printf 'bootstrap: shell PATH setup failed. Use ~/.local/bin/thc.\n' >&2
}
main "$@"
