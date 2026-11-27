#!/usr/bin/env bash
# Builds a signed (and optionally notarized) single-arch OfficeDex.dmg on this Mac.
#
# Unlike `npm run dist:mac` this targets one macOS architecture and produces a
# DMG. The CI release job builds darwin/universal; a local single-arch package
# is for testing the real signing chain without waiting on a tag build.
#
#   bash scripts/build-mac-dmg.sh                     # host arch, sign + notarize + staple
#   TARGET_ARCH=x64 bash scripts/build-mac-dmg.sh     # Intel package
#   SKIP_NOTARIZE=1 bash scripts/build-mac-dmg.sh     # sign only (no Apple round-trip)
#   SKIP_SIGN=1 bash scripts/build-mac-dmg.sh         # ad-hoc only: no Developer ID, no notarization
#   bash scripts/build-mac-dmg.sh --skip-build        # repackage the existing .app
#   EXPECTED_NOTARIZED_APP_SHA256=<verified hash> bash scripts/build-mac-dmg.sh --skip-build --reuse-notarized-app
#     Resume after Apple accepted the unchanged app and its ticket was stapled.
#     Verify the original build channel/version before supplying its binary hash.
#
# TARGET_ARCH is arm64 or x64 and defaults to the host. Building the non-host
# arch cross-compiles: Go/cgo and Rust both handle darwin<->darwin fine, but the
# inputs must already exist for that arch (see the per-arch preconditions the
# script asserts below) -- nothing here downloads a foreign-arch toolchain.
#
# SKIP_SIGN produces a DMG for local testing only. Everything is ad-hoc signed
# (identity "-"), which is what `wails build` self-signs the outer app with
# anyway; Gatekeeper will quarantine it on any machine that did not build it.
#
# Sibling checkouts are resolved next to the OfficeDex *main* worktree (via the
# git common dir), so the script also works from a linked worktree. Overrides:
#   OFFICECLI_INTERNAL_DIR        officecli-internal checkout (officecli rebuild + MOP smoke)
#   PRESENTATION_SOURCE_DIR       presentation checkout to stage
#   MOP_CONVERT_BIN               mop-convert binary for TARGET_ARCH
#   OFFICEDEX_WORD2MOW_CONVERT_SRC  word2mow convert binary for TARGET_ARCH
#
# Credentials (notarization only):
#   NOTARIZE_API_KEY_PATH / NOTARIZE_API_KEY_ID / NOTARIZE_API_ISSUER
#   or a notarytool keychain profile in NOTARIZE_PROFILE.
# Upload path (notarization only):
#   NOTARIZE_UPLOADER=direct   upload to Apple with our own multipart uploader
#                              (~13 MB/s from Beijing vs notarytool's ~0.4 MB/s);
#   NOTARIZE_UPLOADER=relay    ship to NOTARIZE_RELAY_HOST first. Both need the
#                              API key. See docs/notarize-relay.md.

set -euo pipefail
OFFICE2MODOC_VERSION="$(tr -d '[:space:]' < "$(dirname "$0")/../office2modoc.version")"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/officecli-ldflags.sh
source "${SCRIPT_DIR}/officecli-ldflags.sh"
OFFICEDEX_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# officecli-internal, presentation and ppt2mop sit beside the OfficeDex main
# worktree. A linked worktree (.claude/worktrees/<name>) has no such siblings,
# so derive the base from the git common dir rather than from this checkout.
OFFICEDEX_MAIN_DIR="$(cd "$(dirname "$(git -C "${OFFICEDEX_DIR}" rev-parse --path-format=absolute --git-common-dir)")" && pwd)"
SIBLINGS_DIR="$(cd "${OFFICEDEX_MAIN_DIR}/.." && pwd)"
OFFICECLI_INTERNAL="${OFFICECLI_INTERNAL_DIR:-${SIBLINGS_DIR}/officecli-internal}"
export PRESENTATION_SOURCE_DIR="${PRESENTATION_SOURCE_DIR:-${SIBLINGS_DIR}/presentation}"

# One knob, several vocabularies: Node tarballs say x64, Go says amd64, Mach-O
# (and therefore lipo) says x86_64. Resolve all of them once so no downstream
# step has to guess.
host_arch="$(uname -m)"
case "${host_arch}" in
  arm64) host_arch=arm64 ;;
  x86_64) host_arch=x64 ;;
esac
TARGET_ARCH="${TARGET_ARCH:-${host_arch}}"

# Called once for the env default and again if --arch overrode it.
resolve_arch() {
  case "${TARGET_ARCH}" in
    arm64)
      TARGET_ARCH=arm64; GO_ARCH=arm64; MACHO_ARCH=arm64; NODE_ARCH=arm64 ;;
    x64|x86_64|amd64)
      TARGET_ARCH=x64;   GO_ARCH=amd64; MACHO_ARCH=x86_64; NODE_ARCH=x64 ;;
    *)
      echo "[build-mac-dmg] unsupported architecture: ${TARGET_ARCH} (use arm64 or x64)" >&2
      exit 2 ;;
  esac
  LOG="build-mac-dmg/${TARGET_ARCH}"
}
resolve_arch

if ! command -v create-dmg >/dev/null 2>&1; then
  echo "[${LOG}] create-dmg is required to preserve the installer layout; install with brew install create-dmg" >&2
  exit 1
fi

APP_PATH="${OFFICEDEX_DIR}/build/bin/OfficeDex.app"
OUT_DIR="${OFFICEDEX_DIR}/dist-artifacts"
IDENTITY="${CODESIGN_IDENTITY:-Developer ID Application: ChuXin Tec Co., Ltd. (Z35T9799TW)}"
SKIP_BUILD=0
REUSE_NOTARIZED_APP=0
SKIP_SIGN="${SKIP_SIGN:-0}"
# An unsigned build cannot be notarized, so SKIP_SIGN implies SKIP_NOTARIZE
# rather than failing later on missing Apple credentials.
if [[ "${SKIP_SIGN}" == "1" ]]; then
  IDENTITY="-"
  SKIP_NOTARIZE=1
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1 ;;
    --reuse-notarized-app) REUSE_NOTARIZED_APP=1 ;;
    --arch) TARGET_ARCH="$2"; shift ;;
    *) echo "[${LOG}] unknown option: $1" >&2 ; exit 2 ;;
  esac
  shift
done

if [[ "${REUSE_NOTARIZED_APP}" == "1" && ( "${SKIP_BUILD}" != "1" || "${SKIP_SIGN}" == "1" || "${SKIP_NOTARIZE:-0}" == "1" ) ]]; then
  echo "--reuse-notarized-app requires --skip-build and full signing/notarization" >&2
  exit 2
fi

# --arch is parsed after the first resolve_arch, so redo it if it was used.
resolve_arch

# notarytool multipart uploads to AWS S3 can drop mid-transfer (NAT/idle
# timeouts, transient network hiccups). CI wraps notarize.mjs in a retry loop
# for the same reason; do it here too so a single upload blip does not throw
# away the whole build.
# `wails dev` (npm run start:desktop) builds into the same build/bin/OfficeDex.app
# and rebuilds it — as a dev binary — whenever a Go file changes. In a shared
# worktree that happens mid-build: 1.0.3 shipped a `-tags=dev,devtools` binary
# that quits on launch looking for dist/index.html, because a rebuild landed
# between `wails build` and the notarization retry that re-signed build/bin.
# Signing and notarization do not care what kind of build they are given, so
# the check has to be ours: no dev tag, and the same Go build `wails build` made.
#
# Identity is the Go build ID, not a sha256 of the file: this script re-signs
# the app itself after `wails build` (bundling officecli, re-sealing), and
# codesign rewrites the Mach-O, so the bytes legitimately change. The build ID
# survives signing and differs for any rebuild.
PRODUCTION_BUILD_ID=""

refuse_while_wails_dev_runs() {
  local pid cwd args
  # By process name, then by argv: `pgrep -f "wails dev"` also matches any
  # shell whose command line merely mentions the words (a grep, a log tail).
  for pid in $(pgrep -x wails 2>/dev/null); do
    args="$(ps -o args= -p "${pid}" 2>/dev/null)"
    [[ " ${args} " == *" dev "* ]] || continue
    cwd="$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    if [[ "${cwd}" == "${OFFICEDEX_DIR}" || "${cwd}" == "${OFFICEDEX_DIR}/"* ]]; then
      echo "[${LOG}] wails dev is running in this checkout (pid ${pid}); it rebuilds build/bin/OfficeDex.app as a dev binary on every Go change." >&2
      echo "[${LOG}] stop npm run start:desktop / wails dev before building a release" >&2
      exit 1
    fi
  done
}

assert_production_binary() {
  local app="$1" binary tags build_id
  binary="${app}/Contents/MacOS/officedex"
  tags="$(go version -m "${binary}" 2>/dev/null | awk '$1 == "build" && $2 ~ /^-tags=/ { sub(/^-tags=/, "", $2); print $2 }')"
  if [[ ",${tags}," == *",dev,"* ]]; then
    echo "[${LOG}] ${binary} is a dev build (-tags=${tags}); refusing to sign or package it" >&2
    exit 1
  fi
  build_id="$(go tool buildid "${binary}" 2>/dev/null)"
  if [[ -z "${build_id}" ]]; then
    echo "[${LOG}] could not read the Go build ID of ${binary}" >&2
    exit 1
  fi
  if [[ -z "${PRODUCTION_BUILD_ID}" ]]; then
    PRODUCTION_BUILD_ID="${build_id}"
  elif [[ "${build_id}" != "${PRODUCTION_BUILD_ID}" ]]; then
    echo "[${LOG}] ${binary} was rebuilt since the production build (build ID ${PRODUCTION_BUILD_ID} -> ${build_id}); something rebuilt build/bin mid-run" >&2
    exit 1
  fi
}

notarize_with_retry() {
  local target="$1"
  local attempt=1
  local max=4
  while (( attempt <= max )); do
    # Every attempt re-signs what is on disk now, so check it again each time.
    if [[ "${target}" == *.app ]]; then
      assert_production_binary "${target}"
    fi
    # npm/downloads may need the local proxy; direct Apple uploads must not
    # inherit it. This changes only the notarization process environment.
    if env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
      -u http_proxy -u https_proxy -u all_proxy \
      node scripts/notarize.mjs "${target}"; then
      return 0
    fi
    if (( attempt == max )); then
      echo "[${LOG}] notarize.mjs failed after ${max} attempts for ${target}" >&2
      return 1
    fi
    local delay=$(( attempt * 30 ))
    echo "[${LOG}] attempt ${attempt} failed; retrying in ${delay}s" >&2
    sleep "${delay}"
    attempt=$(( attempt + 1 ))
  done
}

cd "${OFFICEDEX_DIR}"

# Two concurrent runs share build/bin and dist-artifacts, and the DMG step does
# `rm -f` on a fixed path -- an overlapping run silently deletes an artifact the
# other one just verified. That has happened. Serialize on a lockfile instead.
# The lock is deliberately NOT per-arch: build/bin/OfficeDex.app is a single
# shared path, so an arm64 and an x64 build would clobber each other just as
# badly as two same-arch builds.
LOCK_DIR="${OFFICEDEX_DIR}/build/.build-mac-dmg.lock"
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  holder="$(cat "${LOCK_DIR}/pid" 2>/dev/null || echo unknown)"
  if [[ "${holder}" != unknown ]] && kill -0 "${holder}" 2>/dev/null; then
    echo "[${LOG}] another build is running (pid ${holder}); refusing to clobber it" >&2
    exit 1
  fi
  echo "[${LOG}] clearing stale lock from pid ${holder}" >&2
  rm -rf "${LOCK_DIR}"
  mkdir "${LOCK_DIR}"
fi
echo "$$" > "${LOCK_DIR}/pid"
trap 'rm -rf "${LOCK_DIR}"' EXIT

refuse_while_wails_dev_runs

APP_VERSION="$(node -p 'require("./package.json").version')"
UPDATE_CHANNEL="${UPDATE_CHANNEL:-stable}"
case "${UPDATE_CHANNEL}" in
  stable|beta) ;;
  *) echo "Only stable and beta builds are supported; legacy 1.0 is frozen." >&2; exit 1 ;;
esac
node scripts/update-channel.mjs --assert --channel "${UPDATE_CHANNEL}" --version "${APP_VERSION}"
OFFICECLI_RELEASE_VERSION="$(node -p 'require("./package.json").officecliVersion')"
OFFICECLI_REVISION="$(node -p 'require("./package.json").officecliSourceRevision')"
DMG_PATH="${OUT_DIR}/OfficeDex-${APP_VERSION}-darwin-${TARGET_ARCH}.dmg"

# The DMG path is fixed per version+arch, and the build step below does `rm -f`
# on it. An unsigned run (SKIP_SIGN / SKIP_NOTARIZE) therefore silently replaces
# a previously notarized release image with a test one -- the file keeps its
# name and only `stapler validate` reveals the swap. That has happened. Refuse
# to overwrite a stapled DMG unless the caller says so.
if [[ -f "${DMG_PATH}" && "${ALLOW_DMG_OVERWRITE:-0}" != "1" ]] \
   && xcrun stapler validate "${DMG_PATH}" >/dev/null 2>&1; then
  echo "[${LOG}] ${DMG_PATH} is notarized + stapled; refusing to overwrite it" >&2
  echo "[${LOG}] move it aside, or re-run with ALLOW_DMG_OVERWRITE=1" >&2
  exit 1
fi

# The signing identity must exist before a long build burns time for nothing.
if [[ "${SKIP_SIGN}" == "1" ]]; then
  echo "[${LOG}] identity: (ad-hoc, unsigned build)"
elif ! security find-identity -v -p codesigning | grep -qF "${IDENTITY}"; then
  echo "[${LOG}] signing identity not in keychain: ${IDENTITY}" >&2
  echo "[${LOG}] import the Developer ID .p12 first, or use SKIP_SIGN=1" >&2
  exit 1
else
  echo "[${LOG}] identity: ${IDENTITY}"
fi
echo "[${LOG}] version:  ${APP_VERSION}"
echo "[${LOG}] target:   darwin/${GO_ARCH} (Mach-O ${MACHO_ARCH})"
if [[ "${TARGET_ARCH}" != "${host_arch}" ]]; then
  echo "[${LOG}] NOTE: cross-compiling from ${host_arch}; the produced app cannot be run here"
fi

# Notarization credentials are only consulted after a full build, so check them
# up front rather than failing at the last step.
if [[ "${SKIP_NOTARIZE:-}" != "1" ]]; then
  if [[ -n "${NOTARIZE_API_KEY_PATH:-}" || -n "${NOTARIZE_API_KEY_ID:-}" || -n "${NOTARIZE_API_ISSUER:-}" ]]; then
    missing=()
    [[ -n "${NOTARIZE_API_KEY_PATH:-}" ]] || missing+=(NOTARIZE_API_KEY_PATH)
    [[ -n "${NOTARIZE_API_KEY_ID:-}" ]] || missing+=(NOTARIZE_API_KEY_ID)
    [[ -n "${NOTARIZE_API_ISSUER:-}" ]] || missing+=(NOTARIZE_API_ISSUER)
    if [[ ${#missing[@]} -gt 0 ]]; then
      echo "[${LOG}] incomplete API-key credentials; missing: ${missing[*]}" >&2
      echo "[${LOG}] set all three, or use SKIP_NOTARIZE=1 to sign only" >&2
      exit 1
    fi
    [[ -f "${NOTARIZE_API_KEY_PATH}" ]] || {
      echo "[${LOG}] API key not found: ${NOTARIZE_API_KEY_PATH}" >&2
      exit 1
    }
    echo "[${LOG}] notarize: API key ${NOTARIZE_API_KEY_ID}"
    if [[ "${NOTARIZE_UPLOADER:-notarytool}" != "notarytool" ]]; then
      # direct/relay sign their own JWT and upload with scripts/notarize-relay.mjs
      # (see docs/notarize-relay.md); the relay needs an ssh destination.
      if [[ "${NOTARIZE_UPLOADER}" == "relay" && -z "${NOTARIZE_RELAY_HOST:-}" ]]; then
        echo "[${LOG}] NOTARIZE_UPLOADER=relay needs NOTARIZE_RELAY_HOST" >&2
        exit 1
      fi
      echo "[${LOG}] notarize upload: ${NOTARIZE_UPLOADER}${NOTARIZE_RELAY_HOST:+ via ${NOTARIZE_RELAY_HOST}}"
    fi
  elif [[ "${NOTARIZE_UPLOADER:-notarytool}" != "notarytool" ]]; then
    echo "[${LOG}] NOTARIZE_UPLOADER=${NOTARIZE_UPLOADER} needs the API key (NOTARIZE_API_KEY_PATH/_ID/_ISSUER); a keychain profile cannot sign the JWT" >&2
    exit 1
  elif xcrun notarytool history --keychain-profile "${NOTARIZE_PROFILE:-OfficeDex-Notarize}" >/dev/null 2>&1; then
    echo "[${LOG}] notarize: keychain profile ${NOTARIZE_PROFILE:-OfficeDex-Notarize}"
  else
    echo "[${LOG}] no notarization credentials available." >&2
    echo "[${LOG}] Either set NOTARIZE_API_KEY_PATH/_ID/_ISSUER," >&2
    echo "[${LOG}] or store a profile:" >&2
    echo "[${LOG}]   xcrun notarytool store-credentials OfficeDex-Notarize \\" >&2
    echo "[${LOG}]     --key <AuthKey.p8> --key-id <KEY_ID> --issuer <ISSUER_UUID>" >&2
    echo "[${LOG}] or re-run with SKIP_NOTARIZE=1 to sign without notarizing." >&2
    exit 1
  fi
fi

if [[ "${SKIP_BUILD}" -eq 0 ]]; then
  if [[ "$(git -C "${OFFICECLI_INTERNAL}" rev-parse HEAD)" != "${OFFICECLI_REVISION}" ]]; then
    echo "[${LOG}] expected OfficeCLI checkout at ${OFFICECLI_REVISION} in ${OFFICECLI_INTERNAL}" >&2
    exit 1
  fi
  # Historical QA failures must stay executable across entry points. A worker
  # finishing is not evidence that an edit was saved or an iframe received ⌘S.
  echo "[${LOG}] checking acceptance regressions before building"
  npm run lint
  npm run test:acceptance:regressions

  echo "[${LOG}] prefetching officecli"
  npm run prefetch:officecli

  # word2mow's DOCX <-> MOW converter. prefetch-word2mow-convert.mjs defaults
  # to the build host's arch, which on an Apple Silicon machine would stage the
  # arm64 binary into an Intel package (and fail its digest pin). Name the
  # target arch; the script then takes OFFICEDEX_WORD2MOW_CONVERT_SRC or the
  # per-arch cache build/cache/word2mow/darwin-<arch>/convert.
  echo "[${LOG}] staging word2mow convert (darwin-${NODE_ARCH})"
  npm run prefetch:word2mow -- --platform darwin --arch "${NODE_ARCH}"

  # Homebrew's node links against ~20 Cellar dylibs and cannot be redistributed.
  # stage-mop-runtime owns obtaining the pinned self-contained tarball, checking
  # it against the published sums, and proving the staged copy still runs once
  # relocated; the version lives there too, so this build and a local build
  # cannot drift onto different runtimes. This is the runtime that ships inside
  # the app, so it must match the TARGET arch, not the build host's.
  echo "[${LOG}] staging MOP Node runtime (darwin-${NODE_ARCH})"
  MOP_RUNTIME_ARCH="${NODE_ARCH}" npm run stage:mop-runtime

  # The MOP presentation runtime (Vite SSR root + mop-convert). Without this
  # the packaged app has nothing at Resources/presentation and every PPTX
  # generation on a user's machine fails with "mop-convert was not found".
  # PRESENTATION_TARGET_ARCH picks the target's esbuild/rollup natives; the
  # presentation checkout must have been installed with that arch available.
  #
  # mop-convert is a native binary and the presentation checkout only ever
  # holds one arch's copy (tools/bin/mop-convert, whatever was built last).
  # Staging it blind would silently package the host's arm64 converter into an
  # Intel app; the assertion further down catches that, but only after a full
  # Wails build. Resolve it here, per-arch, and fail before any of that work.
  #
  # MOP_CONVERT_BIN is the same override stage-presentation-runtime.mjs reads,
  # so an explicit value still wins.
  if [[ -z "${MOP_CONVERT_BIN:-}" ]]; then
    for candidate in \
      "${OFFICEDEX_DIR}/build/cache/mop-convert/darwin-${TARGET_ARCH}/mop-convert" \
      "${SIBLINGS_DIR}/ppt2mop/target/${MACHO_ARCH}-apple-darwin/release/mop-convert"
    do
      [[ -f "${candidate}" ]] || continue
      if lipo -archs "${candidate}" 2>/dev/null | grep -qw "${MACHO_ARCH}"; then
        MOP_CONVERT_BIN="${candidate}"
        break
      fi
    done
  fi
  if [[ -n "${MOP_CONVERT_BIN:-}" ]]; then
    archs="$(lipo -archs "${MOP_CONVERT_BIN}" 2>/dev/null || echo unknown)"
    if ! grep -qw "${MACHO_ARCH}" <<<"${archs}"; then
      echo "[${LOG}] ${MOP_CONVERT_BIN} has no ${MACHO_ARCH} slice (got: ${archs})" >&2
      exit 1
    fi
    echo "[${LOG}] mop-convert source: ${MOP_CONVERT_BIN} (${archs})"
    export MOP_CONVERT_BIN
  else
    # Fall through to the checkout's own copy only when it already matches;
    # otherwise say exactly how to produce the missing one.
    checkout_converter="$(node -e 'import("./scripts/stage-presentation-runtime.mjs").then(m=>console.log(m.resolvePresentationSource()))' 2>/dev/null)/tools/bin/mop-convert"
    archs="$(lipo -archs "${checkout_converter}" 2>/dev/null || echo missing)"
    if ! grep -qw "${MACHO_ARCH}" <<<"${archs}"; then
      echo "[${LOG}] no ${MACHO_ARCH} mop-convert available (checkout has: ${archs})" >&2
      echo "[${LOG}] build one, e.g. in the ppt2mop checkout:" >&2
      echo "[${LOG}]   cargo build --release -p mop-convert --target ${MACHO_ARCH}-apple-darwin" >&2
      echo "[${LOG}] or point MOP_CONVERT_BIN at an existing ${MACHO_ARCH} binary" >&2
      exit 1
    fi
  fi

  echo "[${LOG}] staging MOP presentation runtime"
  PRESENTATION_TARGET_ARCH="${TARGET_ARCH}" PRESENTATION_TARGET_PLATFORM=darwin \
    npm run stage:presentation

  # The schema OfficeDex stamps on packages must be the one the staged runtime
  # reports, or every presentation in this build fails to open with
  # "MOP schema mismatch". Checked against the tree that ships, before the
  # twenty minutes of building and notarizing that would otherwise hide it.
  echo "[${LOG}] verifying MOP schema against the staged runtime"
  node "${OFFICEDEX_DIR}/scripts/verify-mop-schema.mjs" --root "${OFFICEDEX_DIR}/build/presentation"

  # A worker that cannot draw is a release that cannot make a deck, and nothing
  # above notices: 1.0.4 shipped an obfuscated office-js.js that threw on the
  # worker's first Office.js call, and every packaged render died there while
  # signing, notarization and the schema check all passed. So draw one: the
  # real end-to-end smoke, against the staged presentation tree and the staged
  # Node — the pair that ships — before any time is spent signing it.
  if [[ "${SKIP_MOP_SMOKE:-0}" == "1" ]]; then
    echo "[${LOG}] WARNING: SKIP_MOP_SMOKE=1 — this build has NOT drawn a deck with its own runtime" >&2
  else
    if [[ ! -d "${OFFICECLI_INTERNAL}" ]]; then
      echo "[${LOG}] the MOP worker smoke needs officecli-internal at ${OFFICECLI_INTERNAL} (set OFFICECLI_INTERNAL_DIR, or SKIP_MOP_SMOKE=1)" >&2
      exit 1
    fi
    echo "[${LOG}] drawing a deck with the staged runtime (MOP worker smoke)"
    (
      cd "${OFFICECLI_INTERNAL}"
      OFFICECLI_MOP_SKILL_NODE="${OFFICEDEX_DIR}/build/mop-runtime/bin/node" \
      OFFICECLI_MOP_PRESENTATION_ROOT="${OFFICEDEX_DIR}/build/presentation" \
      PRESENTATION_SOURCE_DIR="${OFFICEDEX_DIR}/build/presentation" \
        env -u GOROOT go test ./internal/runtime/ -run '^TestPPTXMOPSkillEndToEndSmoke$' -count=1
    )
  fi

  # The embedded MOP worker was patched (worker cacheDir must live outside
  # the bundle, or Vite invalidates the code signature on first write). That
  # worker is `//go:embed`-ed into officecli, so we must rebuild officecli
  # from officecli-internal rather than reuse the fetched release binary.
  if [[ -d "${OFFICECLI_INTERNAL}" ]]; then
    echo "[${LOG}] rebuilding officecli from ${OFFICECLI_INTERNAL}"
    (
      cd "${OFFICECLI_INTERNAL}"
      # prefetch:officecli just staged a universal (fat) binary at this path.
      # `go build -o` refuses to overwrite a file it does not recognise as an
      # object file ("already exists and is not an object file"), so clear it
      # first. Without this the build dies right here whenever prefetch
      # actually downloaded rather than skipped.
      rm -f "${OFFICEDEX_DIR}/build/officecli/officecli"
      # officecli is pure Go (CGO_ENABLED=0 in its own release config), so
      # GOARCH alone cross-compiles it cleanly.
      env -u GOROOT GOOS=darwin GOARCH="${GO_ARCH}" CGO_ENABLED=0 go build -trimpath -buildvcs=true \
        -ldflags "$(officecli_ldflags "${OFFICECLI_INTERNAL}" "${OFFICECLI_RELEASE_VERSION}" "${OFFICECLI_REVISION}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" \
        -o "${OFFICEDEX_DIR}/build/officecli/officecli" ./cmd/officecli
    )
    lipo -info "${OFFICEDEX_DIR}/build/officecli/officecli" | head -1
    node "${OFFICEDEX_DIR}/scripts/verify-officecli-canvas-contract.mjs" \
      --binary "${OFFICEDEX_DIR}/build/officecli/officecli" \
      --expected "${OFFICECLI_RELEASE_VERSION}"
  else
    echo "[${LOG}] OfficeCLI checkout disappeared: ${OFFICECLI_INTERNAL}" >&2
    exit 1
  fi

  # main.go embeds dist/ verbatim (`//go:embed all:dist`), so every font byte in
  # the frontend build becomes a byte of the shipped binary. The desktop
  # presentation build drops the ~66MB Office CJK webfont payload because the
  # host OS already provides those families. Pass -s so wails does not rebuild
  # the frontend through its default script.
  # The renderer imports the Wails bindings in src/renderer/generated/wailsjs.
  # `wails build` regenerates them, but only after the frontend build -- which
  # this script runs first (wails gets -s). A fresh clone or a linked worktree
  # has none yet and vite fails on the missing module, so generate them here.
  # main.go embeds dist/ (`//go:embed all:dist`), which the frontend build
  # below is what creates; the Go package does not even load without it, so
  # give it a placeholder for the duration of the binding generation.
  echo "[${LOG}] generating Wails bindings"
  if [[ -d "${OFFICEDEX_DIR}/dist" ]]; then
    env -u GOROOT wails generate module
  else
    mkdir -p "${OFFICEDEX_DIR}/dist"
    : > "${OFFICEDEX_DIR}/dist/.placeholder"
    env -u GOROOT wails generate module
    rm -rf "${OFFICEDEX_DIR}/dist"
  fi

  echo "[${LOG}] building desktop frontend (host fonts, no bundled CJK)"
  npm run build:frontend:desktop
  # Run against the just-built embeds and production Go resource handlers.
  # Browser-only dev middleware previously concealed missing native font assets.
  echo "[${LOG}] verifying foreground editor paint and resource delivery"
  OFFICEDEX_E2E_SKIP_PREFETCH=1 OFFICEDEX_E2E_BROWSER=webkit \
    node scripts/run-real-e2e.mjs e2e/qa24-render-real.spec.ts e2e/qa26-rename-real.spec.ts --grep-invert "N26-01 xlsx" --workers=1
  # Playwright WebKit currently fails during sheet SDK boot, before rename.
  # Run the sheet path in Chromium and verify native WKWebView before release.
  OFFICEDEX_E2E_SKIP_PREFETCH=1 OFFICEDEX_E2E_BROWSER=chromium \
    node scripts/run-real-e2e.mjs e2e/qa26-rename-real.spec.ts --grep "N26-01 xlsx" --workers=1

  # Writer's default-font closure ships at Resources/writer-fonts, copied from
  # build/writer-fonts by bundle-runtime.mjs below. Stage it from the current
  # writer embed every run: 1.0.13 packaged whatever a previous stage had left
  # behind, so the closure could drift from the writer build it was signed
  # with. bundle:licenses:mac then runs the bundled-font gate over the result.
  echo "[${LOG}] staging Writer default-font closure"
  npm run stage:writer-fonts

  echo "[${LOG}] building OfficeDex.app (darwin/${GO_ARCH})"
  # Build with the checked-in module graph. Automatic tidy also scans archived
  # source under dist-artifacts and can add unrelated dependencies mid-release.
  env -u GOROOT wails build -m -platform "darwin/${GO_ARCH}" -trimpath -s \
    -ldflags "-X main.appVersion=${APP_VERSION} -X main.appUpdateChannel=${UPDATE_CHANNEL:-stable}"
  # Pin the build this step produced; every later check compares against it.
  assert_production_binary "${APP_PATH}"

  node scripts/verify-wails-app.mjs "${APP_PATH}"
  swift scripts/verify-mac-app-icon.swift "${APP_PATH}"

  echo "[${LOG}] bundling runtimes and licenses"
  node scripts/bundle-runtime.mjs
  # `npm run bundle:office2modoc:mac` defaults to the darwin-universal FFI,
  # which only the CI release job produces. This script targets a single arch,
  # so bundle that slice explicitly and assert it really is single-arch.
  OFFICE2MODOC_DYLIB="${OFFICEDEX_DIR}/build/cache/office2modoc/${OFFICE2MODOC_VERSION}/darwin-${TARGET_ARCH}/liboffice2modoc_ffi.dylib"
  if [[ ! -f "${OFFICE2MODOC_DYLIB}" ]]; then
    echo "[${LOG}] missing office2modoc FFI: ${OFFICE2MODOC_DYLIB}" >&2
    echo "[${LOG}] stage it first, e.g.:" >&2
    echo "[${LOG}]   OFFICE2MODOC_TARGET=${MACHO_ARCH}-apple-darwin node scripts/stage-office2modoc-ffi.mjs" >&2
    exit 1
  fi
  node scripts/bundle-office2modoc.mjs \
    --app "${APP_PATH}" \
    --source "${OFFICE2MODOC_DYLIB}" \
    --expected-arch "${MACHO_ARCH}" \
    --identity "${IDENTITY}"
  npm run bundle:licenses:mac

  # Deliberately not `npm run bundle:officecli:mac`: that script hardcodes
  # build/darwin/local-entitlements.plist, which grants
  # disable-library-validation for ad-hoc dev builds. A Developer ID build
  # signs every nested binary with one identity and must not weaken library
  # validation, so stage officecli with the real identity and no entitlements.
  echo "[${LOG}] staging + signing bundled officecli"
  # An ad-hoc build is the case the local entitlements exist for: without
  # disable-library-validation an ad-hoc outer app cannot load the nested
  # binaries it just ad-hoc signed.
  officecli_args=(
    --app "${APP_PATH}"
    --source "${OFFICEDEX_DIR}/build/officecli/officecli"
    --identity "${IDENTITY}"
  )
  if [[ "${SKIP_SIGN}" == "1" && -f "${OFFICEDEX_DIR}/build/darwin/local-entitlements.plist" ]]; then
    officecli_args+=(--entitlements "${OFFICEDEX_DIR}/build/darwin/local-entitlements.plist")
  fi
  node scripts/codesign-bundled-officecli.mjs "${officecli_args[@]}"

  node scripts/verify-wails-app.mjs "${APP_PATH}"
fi

if [[ ! -d "${APP_PATH}" ]]; then
  echo "[${LOG}] no app bundle at ${APP_PATH}" >&2
  exit 1
fi
officecli_verify_revision "${APP_PATH}/Contents/Resources/officecli/officecli" "${OFFICECLI_REVISION}"

# A universal officecli inside a single-arch app is fine, but a binary carrying
# only the *other* arch would fail to exec. Assert the target slice is present.
for bin in "${APP_PATH}/Contents/MacOS/officedex" \
           "${APP_PATH}/Contents/Resources/officecli/officecli"; do
  archs="$(lipo -archs "${bin}")"
  echo "[${LOG}] $(basename "${bin}") archs: ${archs}"
  grep -qw "${MACHO_ARCH}" <<<"${archs}" || {
    echo "[${LOG}] ${bin} has no ${MACHO_ARCH} slice (got: ${archs})" >&2
    exit 1
  }
done

# The two native payloads that are not Go binaries: they are staged from
# separate per-arch caches, so a stale cache is the likeliest way to ship a
# package that dies on the user's machine with "bad CPU type".
for bin in "${APP_PATH}/Contents/Resources/presentation/tools/bin/mop-convert" \
           "${APP_PATH}/Contents/Resources/mop-runtime/bin/node"; do
  [[ -f "${bin}" ]] || continue
  archs="$(lipo -archs "${bin}" 2>/dev/null || echo unknown)"
  echo "[${LOG}] $(basename "${bin}") archs: ${archs}"
  grep -qw "${MACHO_ARCH}" <<<"${archs}" || {
    echo "[${LOG}] ${bin} has no ${MACHO_ARCH} slice (got: ${archs})" >&2
    exit 1
  }
done

if [[ "${REUSE_NOTARIZED_APP}" == "1" ]]; then
  # Resume packaging after a status-query failure without resigning or
  # uploading an app whose notarization has already been accepted.
  assert_production_binary "${APP_PATH}"
  [[ "$(plutil -extract CFBundleShortVersionString raw "${APP_PATH}/Contents/Info.plist")" == "${APP_VERSION}" ]] || { echo "Notarized app version mismatch" >&2; exit 1; }
  [[ -n "${EXPECTED_NOTARIZED_APP_SHA256:-}" && "$(shasum -a 256 "${APP_PATH}/Contents/MacOS/officedex" | awk '{print $1}')" == "${EXPECTED_NOTARIZED_APP_SHA256}" ]] || { echo "Notarized app does not match the expected binary SHA256" >&2; exit 1; }
  codesign --verify --deep --strict "${APP_PATH}"
  xcrun stapler validate "${APP_PATH}"
  spctl --assess --type execute --verbose "${APP_PATH}"
  echo "[${LOG}] reusing verified notarized app"
elif [[ "${SKIP_SIGN}" == "1" ]]; then
  echo "[${LOG}] skipping Developer ID signing + notarization of .app"
else
  echo "[${LOG}] signing + notarizing .app"
  notarize_with_retry "${APP_PATH}"
fi

echo "[${LOG}] building DMG"
mkdir -p "${OUT_DIR}"
rm -f "${DMG_PATH}"
# Stage the .app alone so stray build/bin siblings stay out of the image.
STAGING="$(mktemp -d)"
# Keep the lock cleanup: a bare `trap ... EXIT` here would replace it.
trap 'rm -rf "${STAGING}" "${LOCK_DIR}"' EXIT
cp -R "${APP_PATH}" "${STAGING}/"
# The copy is what goes into the image; check the copy.
assert_production_binary "${STAGING}/OfficeDex.app"
# create-dmg --app-drop-link creates this symlink; precreating it makes ln
# follow it into /Applications and creates an unintended nested link.

# A plain hdiutil fallback loses the approved Finder layout. Fail instead of
# silently shipping an unconfigured installer window.
# Finder cannot resolve a hidden image filename as its background picture.
DMG_BACKGROUND="${OUT_DIR}/dmg-background.tiff"
tiffutil -cathidpicheck \
  "${OFFICEDEX_DIR}/resources/dmg/background.png" \
  "${OFFICEDEX_DIR}/resources/dmg/background@2x.png" -out "${DMG_BACKGROUND}"
create-dmg \
  --volname "OfficeDex" \
  --window-pos 200 120 --window-size 720 480 --icon-size 96 \
  --background "${DMG_BACKGROUND}" \
  --icon "OfficeDex.app" 180 250 --hide-extension "OfficeDex.app" \
  --app-drop-link 540 250 --hide-extension "Applications" \
  --no-internet-enable \
  "${DMG_PATH}" "${STAGING}"

if [[ "${SKIP_SIGN}" == "1" ]]; then
  echo "[${LOG}] skipping Developer ID signing + notarization of DMG"
  echo "[${LOG}] NOTE: unsigned image; on another Mac clear quarantine with"
  echo "[${LOG}]   xattr -dr com.apple.quarantine /Applications/OfficeDex.app"
else
  echo "[${LOG}] signing + notarizing DMG"
  notarize_with_retry "${DMG_PATH}"
fi

shasum -a 256 "${DMG_PATH}"

# The in-app updater extracts a .zip of OfficeDex.app, not the DMG. Local
# 1.0 releases compile here, so emit the zip next to the installer image.
ZIP_PATH="${OUT_DIR}/OfficeDex-v${APP_VERSION}-darwin-${TARGET_ARCH}.zip"
rm -f "${ZIP_PATH}"
ditto -c -k --sequesterRsrc --keepParent "${APP_PATH}" "${ZIP_PATH}"
shasum -a 256 "${ZIP_PATH}"
echo "[${LOG}] done: ${DMG_PATH}"
echo "[${LOG}] update zip: ${ZIP_PATH}"
