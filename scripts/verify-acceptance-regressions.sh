#!/usr/bin/env bash
# OfficeDex 2.0 cumulative automated acceptance gate.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"

fail() { printf 'Acceptance: %s\n' "$*" >&2; exit 1; }

mode="${1:---full}"
usage="Usage: $0 [--ci|--full|--check-inputs|--check-engine]"
[[ "$#" -le 1 ]] || fail "$usage"
case "$mode" in
  --ci|--full|--check-inputs|--check-engine) ;;
  *) fail "$usage" ;;
esac
case "${OFFICEDEX_RELEASE_GATE:-0}" in
  0|1) ;;
  *) fail "OFFICEDEX_RELEASE_GATE must be 0 or 1" ;;
esac
[[ "$mode" != --ci || "${OFFICEDEX_RELEASE_GATE:-0}" == 0 ]] ||
  fail "Release acceptance cannot use --ci"
node -e 'if (Number(process.versions.node.split(".")[0]) !== 24) throw Error("Acceptance requires Node 24")'

check_engine() {
  node --input-type=module - "$1" <<'JS'
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { verifyInitializeResult } from "./scripts/verify-officecli-canvas-contract.mjs";
import { parseEngineVersion } from "./scripts/verify-running-engine.mjs";

const mode = process.argv[2];
const binary = process.env.OFFICEDEX_DEV_OFFICECLI_BINARY ?? "";
if (!isAbsolute(binary) || !statSync(binary, { throwIfNoEntry: false })?.isFile()) {
  throw Error("Set OFFICEDEX_DEV_OFFICECLI_BINARY to an existing absolute file");
}
const { officecliV2Version, officecliV2SourceRevision } = JSON.parse(readFileSync("package.json", "utf8"));
if (typeof officecliV2Version !== "string" || !officecliV2Version.trim() ||
    typeof officecliV2SourceRevision !== "string" || !/^[a-f0-9]{40}$/.test(officecliV2SourceRevision)) {
  throw Error("Set officecliV2Version and officecliV2SourceRevision in package.json");
}
const probeDir = mkdtempSync(join(tmpdir(), "officedex-cli-probe-"));
try {
  const env = { ...process.env, OFFICECLI_HOME: probeDir, OFFICECLI_SKIP_SKILL_PREFLIGHT: "1",
    OFFICECLI_SKIP_PUBLISH_SETUP: "1", OFFICECLI_SKIP_UPDATE_CHECK: "1" };
  const output = execFileSync(binary, ["version"], {
    env, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
  });
  const revision = /\(([a-f0-9]{40}), [^\r\n)]+\)\s*$/.exec(output)?.[1];
  if (parseEngineVersion("officecli", output) !== officecliV2Version || revision !== officecliV2SourceRevision) {
    throw Error(`Expected OfficeCLI ${officecliV2Version} at ${officecliV2SourceRevision} (v2 pin in package.json)`);
  }
  console.log(`OfficeCLI ${officecliV2Version} source ${revision} verified`);
  if (mode === "contract") {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const response = spawnSync(binary, ["agent-bridge"], {
      env, cwd: probeDir, timeout: 15000, maxBuffer: 2 * 1024 * 1024,
      input: `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    });
    if (response.status !== 0) throw Error("OfficeCLI initialize failed");
    let initialized = false;
    let remaining = response.stdout;
    while (remaining.length) {
      const split = remaining.indexOf("\r\n\r\n");
      if (split < 0) break;
      const length = Number(/^Content-Length: (\d+)$/mi.exec(remaining.subarray(0, split).toString())?.[1]);
      const end = split + 4 + length;
      if (!length || end > remaining.length) break;
      const frame = JSON.parse(remaining.subarray(split + 4, end).toString());
      if (frame.id === 1 && frame.jsonrpc === "2.0") {
        verifyInitializeResult(frame.result, officecliV2Version);
        console.log("OfficeCLI Canvas Vibe contract verified");
        initialized = true;
        break;
      }
      remaining = remaining.subarray(end);
    }
    if (!initialized) throw Error("Missing OfficeCLI initialize response");
  }
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
JS
}

if [[ "$mode" == --check-engine ]]; then
  check_engine contract
  exit 0
fi

if [[ "$mode" == --full && "${OFFICEDEX_RELEASE_GATE:-0}" == 1 ]]; then
  [[ -n "${OFFICEDEX_ACCEPTANCE_APP:-}" ]] || fail "Set OFFICEDEX_ACCEPTANCE_APP to the unpacked release app for G3.4"
  node scripts/verify-license-boundaries.mjs
  node scripts/release-licenses.mjs --app "$OFFICEDEX_ACCEPTANCE_APP"
fi

prepare_officecli_regression() {
  local source="$1" revision="$2" presentation="$3"
  local converter="tools/bin/mop-convert"
  [[ -f "$presentation/$converter" && -x "$presentation/$converter" ]] ||
    fail "The compiled presentation runtime must include an executable $converter"

  regression_root="$(mktemp -d "${TMPDIR:-/tmp}/officedex-go-regression.XXXXXX")"
  trap 'rm -rf -- "$regression_root"' EXIT
  regression_root="$(cd "$regression_root" && pwd -P)"
  regression_cli="$regression_root/officecli-internal"
  regression_presentation="$regression_root/presentation"

  git init -q "$regression_cli"
  git -C "$regression_cli" fetch -q --depth=1 --no-tags -- "$source" "$revision"
  git -C "$regression_cli" checkout -q --detach "$revision"
  [[ -f "$regression_cli/go.mod" && -f "$regression_cli/internal/runtime/modify/docx_exact_test.go" &&
    "$(git -C "$regression_cli" rev-parse HEAD)" == "$revision" &&
    -z "$(git -C "$regression_cli" status --porcelain --untracked-files=normal)" ]] ||
    fail "The temporary OfficeCLI checkout must contain the regression suite and be clean at $revision"

  mkdir -p "$regression_presentation" "$regression_root/officedex/build"
  cp -R "$presentation/." "$regression_presentation"
  # QA24 resolves both paths relative to the internal/cli package directory.
  local qa24_package="$regression_cli/internal/cli"
  ln -s ../../presentation "$regression_root/officedex/build/presentation"
  [[ -f "$qa24_package/../../../presentation/runtime.json" &&
    "$qa24_package/../../../presentation/runtime.json" -ef "$regression_presentation/runtime.json" &&
    -x "$qa24_package/../../../officedex/build/presentation/$converter" &&
    "$qa24_package/../../../officedex/build/presentation/$converter" -ef "$regression_presentation/$converter" ]] ||
    fail "Could not stage the QA24 presentation runtime and converter"
}

if [[ "$mode" != --ci ]]; then
  cli_source="${OFFICECLI_SOURCE_DIR:-${root}/../officecli-internal}"
  command -v go >/dev/null || fail "Go is required for the external OfficeCLI tests"
  [[ -d "$cli_source" ]] || fail "Set OFFICECLI_SOURCE_DIR to the OfficeCLI source checkout"
  cli_source="$(cd "$cli_source" && pwd -P)"
  cli_revision="$(node -p 'require("./package.json").officecliV2SourceRevision')"
  [[ "$cli_revision" =~ ^[0-9a-f]{40}$ ]] || fail "Set officecliV2SourceRevision in package.json"
  git -C "$cli_source" cat-file -e "$cli_revision^{commit}" 2>/dev/null ||
    fail "OfficeCLI source checkout must contain $cli_revision"

  node --input-type=module <<'JS'
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const inputs = {
  OFFICEDEX_ELECTRON_BINARY: false,
  OFFICEDEX_KIT_BINARY: false,
  OFFICEDEX_EDITOR_DIST: true,
  OFFICEDEX_P208_PRESENTATION: true,
};
for (const [key, directory] of Object.entries(inputs)) {
  const file = process.env[key] ?? "";
  if (!isAbsolute(file) || !(directory ? statSync(file, { throwIfNoEntry: false })?.isDirectory()
    : statSync(file, { throwIfNoEntry: false })?.isFile())) {
    throw Error(`Set ${key} to an existing absolute ${directory ? "directory" : "file"}`);
  }
  accessSync(file, directory ? constants.R_OK : constants.X_OK);
}
accessSync(join(process.env.OFFICEDEX_EDITOR_DIST, "resources/catalog.json"));
accessSync(join(process.env.OFFICEDEX_P208_PRESENTATION, "runtime.json"));
const profile = process.env.OFFICEDEX_P208_BYOK_ENV;
if (profile) {
  const info = isAbsolute(profile) && lstatSync(profile, { throwIfNoEntry: false });
  if (!info?.isFile() || (info.mode & 0o077)) throw Error("Use a private absolute OFFICEDEX_P208_BYOK_ENV file");
} else if (!process.env.OFFICEDEX_TEST_OPENAI_BASE_URL || !process.env.OFFICEDEX_TEST_OPENAI_API_KEY) {
  throw Error("Configure the designated BYOK test endpoint and key for live OfficeCLI E2E");
}
JS
  if [[ "$mode" == --check-inputs ]]; then check_engine identity; else check_engine contract; fi
  prepare_officecli_regression "$cli_source" "$cli_revision" "$OFFICEDEX_P208_PRESENTATION"
fi
if [[ "$mode" == --check-inputs ]]; then
  printf '%s\n' "Acceptance inputs are present. No tests were run."
  exit 0
fi

npm run typecheck
node scripts/verify-bridge-types.mjs
if [[ "$mode" == --ci ]]; then
  npm test
else
  OFFICEDEX_REQUIRE_REAL_SVG_SLIDE=1 npm test
fi
npm run build:shell
npm run test:scripts

if [[ "$mode" == --ci ]]; then
  printf '%s\n' "OfficeDex 2.0 CI checks passed."
  exit 0
fi

report_dir="${OFFICEDEX_ACCEPTANCE_REPORT_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/officedex-acceptance.XXXXXX")}"
mkdir -p "$report_dir"
report_dir="$(cd "$report_dir" && pwd)"
printf 'Playwright evidence: %s\n' "$report_dir"

OFFICEDEX_E2E_AUDIT=0 node e2e/run-v2.mjs --legacy-gate

run_e2e() {
  local name="$1"
  shift
  local report="$report_dir/$name.json"
  [[ ! -e "$report" ]] || fail "Report already exists: $report"
  OFFICEDEX_E2E_JSON_REPORT="$report" OFFICEDEX_E2E_PLAYWRIGHT_OUTPUT="$report_dir/$name" \
    ./node_modules/.bin/playwright test --forbid-only --retries=0 "$@"
  node --input-type=module - "$report" "$name" <<'JS'
import { readFileSync } from "node:fs";
const [file, gate] = process.argv.slice(2);
const expected = gate === "audit" ? {
  "ui-audit.spec.ts": 4,
  "ui-audit-s8.spec.ts": 5,
  "v2-audit/ui-audit-s1.spec.ts": 19,
  "v2-audit/ui-audit-s2.spec.ts": 17,
  "v2-audit/ui-audit-s3.spec.ts": 24,
  "v2-audit/ui-audit-s4.spec.ts": 30,
  "v2-audit/ui-audit-s6.spec.ts": 12,
  "v2-audit/ui-audit-s7.spec.ts": 10,
  "v2-audit/ui-audit-s8.spec.ts": 10,
  "v2-iframe-overlay-isolation.spec.ts": 1,
} : gate === "live-stage" ? {
  "shell-live-stage-smoke.spec.ts": 4,
} : gate === "live-stage-packaged" ? {
  "shell-live-stage-smoke.spec.ts": 3,
} : {
  "v2-dual-track-models.spec.ts": 1,
  "v2-harness-compaction-recovery.spec.ts": 1,
  "v2-iframe-overlay-isolation.spec.ts": 1,
  "v2-kit-in-place-editing-real.spec.ts": 14,
  "v2-legacy-v1-migration.spec.ts": 3,
  "v2-mcp-client.spec.ts": 1,
  "v2-sandbox-security.spec.ts": 1,
};
const { errors, stats, suites } = JSON.parse(readFileSync(file, "utf8"));
const cases = suite => [...(suite.specs ?? []).flatMap(spec => spec.tests), ...(suite.suites ?? []).flatMap(cases)];
if (errors.length || stats.unexpected || stats.flaky || stats.skipped) {
  throw Error(`Incomplete or unsuccessful Playwright gate: ${file}`);
}
const suitesByFile = new Map(suites.map(suite => [suite.file.replaceAll("\\", "/"), cases(suite)]));
for (const [name, minimum] of Object.entries(expected)) {
  const tests = suitesByFile.get(name) ?? [];
  const exactCount = gate === "live-stage" || gate === "live-stage-packaged";
  const badCount = exactCount ? tests.length !== minimum : tests.length < minimum;
  if (badCount || tests.some(test => test.status !== "expected" ||
      test.expectedStatus !== "passed" || test.results?.at(-1)?.status !== "passed")) {
    throw Error(`${file}: ${name} must contain ${exactCount ? "exactly" : "at least"} ${minimum} passing cases`);
  }
}
console.log(`${gate}: ${stats.expected} expected Playwright results`);
JS
}

OFFICEDEX_E2E_AUDIT=0 run_e2e v2 \
  'e2e/v2-(iframe-overlay-isolation|kit-in-place-editing-real|harness-compaction-recovery|dual-track-models|sandbox-security|mcp-client|legacy-v1-migration)\.spec\.ts$'

OFFICEDEX_E2E_AUDIT=0 OFFICECLI_MOP_PRESENTATION_ROOT="$OFFICEDEX_P208_PRESENTATION" run_e2e live-stage \
  --grep-invert 'packaged bundled asset reader' \
  'e2e/shell-live-stage-smoke\.spec\.ts$'

if [[ "${OFFICEDEX_RELEASE_GATE:-0}" == 1 ]]; then
  OFFICEDEX_E2E_AUDIT=1 run_e2e audit --config e2e/v2-audit.config.ts
  if [[ "$(uname -s)" != Darwin ]]; then
    fail "Release gate packaged runtime verification requires macOS (verify-signed-mac-runtime.mjs)"
  fi
  signed_report="$report_dir/signed-mac-runtime.json"
  [[ ! -e "$signed_report" ]] || fail "Report already exists: $signed_report"
  app_version="${VERSION:-}"
  if [[ -z "$app_version" ]]; then
    app_version="$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$OFFICEDEX_ACCEPTANCE_APP/Contents/Info.plist")"
  fi
  [[ -n "$app_version" ]] || fail "Could not determine app version for OFFICEDEX_ACCEPTANCE_APP ($OFFICEDEX_ACCEPTANCE_APP)"
  node scripts/verify-signed-mac-runtime.mjs \
    --app "$OFFICEDEX_ACCEPTANCE_APP" \
    --version "$app_version" \
    --out "$signed_report"
  [[ -s "$signed_report" ]] || fail "Missing signed runtime report: $signed_report"
  packaged_exe="$OFFICEDEX_ACCEPTANCE_APP"
  if [[ -d "$packaged_exe" ]]; then
    if [[ -x "$packaged_exe/Contents/MacOS/OfficeDex" ]]; then
      packaged_exe="$packaged_exe/Contents/MacOS/OfficeDex"
    elif [[ -x "$packaged_exe/OfficeDex.exe" ]]; then
      packaged_exe="$packaged_exe/OfficeDex.exe"
    elif [[ -x "$packaged_exe/officedex" ]]; then
      packaged_exe="$packaged_exe/officedex"
    fi
  fi
  [[ -f "$packaged_exe" && -x "$packaged_exe" ]] ||
    fail "Could not resolve packaged executable inside OFFICEDEX_ACCEPTANCE_APP ($OFFICEDEX_ACCEPTANCE_APP)"
  OFFICEDEX_E2E_AUDIT=0 OFFICEDEX_PACKAGED_EXECUTABLE="$packaged_exe" run_e2e live-stage-packaged \
    --grep 'draws native objects with images through real preload|packaged bundled asset reader' \
    'e2e/shell-live-stage-smoke\.spec\.ts$'
fi

# The Go engine is an external dependency with its own regression suite.
(
  cd "$regression_cli"
  env -u GOROOT OFFICECLI_MOP_PRESENTATION_ROOT="$regression_presentation" \
    PRESENTATION_SOURCE_DIR="$regression_presentation" \
    OFFICECLI_MOP_CONVERT_BIN="$regression_presentation/tools/bin/mop-convert" \
    go test ./pkg/ooxmledit ./internal/runtime/modify ./internal/cli ./internal/runtime \
    -run 'DOCX|Docx|Modify|PPTX.*(Exact|Resume|Recovery|Content|Notes|Sentence|Requirement|Incomplete|Expansion)|Test(BuildRenderJobPreservesExact|Expansion|ConcurrencyLimit|ResumeRequests|ResumeReuses|GenerateResume)' -count=1
)
printf '%s\n' "OfficeDex 2.0 automated acceptance passed."
