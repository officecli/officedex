# OfficeDex third-party notices

OfficeDex is distributed under the GNU General Public License v3.0 only.
Release packages include the complete OfficeDex license as
`OfficeDex-GPL-3.0.txt`.

## OfficeCLI

OfficeCLI is a closed-source engine distributed as an independent binary.
OfficeDex fetches release artifacts from https://github.com/officecli/officecli-dist.
The OfficeDex source tree contains the integration code.
Release packages include the existing distribution notice as `OfficeCLI-MIT.txt`.

## OfficeSDK and editor components

OfficeDex release builds bundle the Commercial OfficeSDK Core runtime
(`offline-kit-runtime`). The Community download is for local testing only.
The Kit, Offline Editor, Presentation runtime and Sheet SDK are separately
licensed components. Their inclusion does not grant rights to redistribute
them independently under the OfficeDex license. See `OfflineKit-LICENSE.md`
and the matching records in `REVIEWED_LICENSES.json` for the release scope.
For the compiled SDK packages included in this repository, see
[vendor/LICENSES.md](vendor/LICENSES.md). Their inclusion does not grant
rights to redistribute the other editor components.

## DeepSeek Harness

OfficeDex references DeepSeek Harness designs for its sandbox and agent host.
Upstream: https://github.com/deepseek-ai/deepseek-harness

MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## STIX Two Math

`STIXTwoMath-Regular.OFL.txt` preserves the attribution and SIL Open Font License
1.1 from the STIX Fonts Project (https://github.com/stipub/stixfonts). The
generated font inventory records which font bytes are present in each build.

## Electron, Chromium and dependencies

`Electron-LICENSE.txt` and `LICENSES.chromium.html` are the original, verified
notices from the matching platform's Electron release. The application's
`BUNDLED_DEPENDENCY_LICENSES.txt` includes notices from the installed packages
that contribute to the Shell, Desktop and Host bundles. The packaged presentation
runtime uses precompiled SSR bundles without a loose `presentation/node_modules`
tree. `PRESENTATION_DEPENDENCY_LICENSES.txt` is generated only for builds that
include loose presentation npm packages.
For matching Lightning CSS 1.33.0 binaries and JavaScript modules that notice
also identifies the exact corresponding upstream source.

The native ripgrep search tool has a separate notice for the macOS build,
including its Rust dependencies, PCRE2 and SLJIT. The corresponding
evidence file is listed under `vscode-ripgrep-native` in `REVIEWED_LICENSES.json`.

## Fonts in release resources

`FONT_LICENSES.json` records the SHA-256 and locations of fonts in the staged
app and external resources, including inline and compressed resources.
`Adobe-Source.OFL.txt` includes Adobe's attributions and OFL 1.1 for Source Han
Sans and Source Code Pro. `Go-Regular.BSD.txt` reproduces the Go font notice.
Evidence for the shipped Source Han Sans and Go Regular bytes is recorded by
digest. Distribution confirmations for specific embedded fonts, including
the supplied Source Code Pro WOFF, are recorded separately by digest.

The release gate reports unresolved material for the components and fonts
actually shipped. Exact paths and open items appear in `LICENSE_REVIEW_REQUIRED.txt`.
`REVIEWED_LICENSES.json` records the component identifiers, content digests and
matching reviewed materials. Review entries are maintained in
`third_party/release-license-reviews.json`. Each entry records the component,
its reported SHA-256, review reference, reviewer, basis and one or more
publicly redistributable evidence files from `third_party/license-evidence/`,
each with its own SHA-256. For a confidential agreement use a publishable
attribution and review record identifying the approved terms and scope.
An entry applies only to its recorded component and digest.
