import { errors, expect, type Page, type Request, type TestInfo } from "@playwright/test";
import { execFile } from "node:child_process";
import { lstat, mkdir, open, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv, promisify } from "node:util";
import { strFromU8, unzipSync } from "fflate";
import type { ElectronApplication } from "playwright";
import type { AgentTask, FileMeta } from "../../packages/contracts/src/uiPort";
import { answerPendingQuestion, expectLeftHome, homeComposer } from "./real-e2e";

export type HostRequest = <T = unknown>(method: string, route: string, body?: unknown) => Promise<T>;
export type HostFile = FileMeta & { path: string };
export type OfficeFormat = "docx" | "xlsx" | "pptx";
type Output = OfficeFormat | "img";
const editors = { docx: "document", xlsx: "sheet", pptx: "presentation" } as const;

export async function stagePresentationAssets(userData: string) {
  const assets = process.env.OFFICEDEX_P208_PRESENTATION;
  if (!assets) return;
  if (!path.isAbsolute(assets) || !(await stat(assets).catch(() => null))?.isDirectory()) {
    throw new Error("Set OFFICEDEX_P208_PRESENTATION to the staged presentation runtime directory.");
  }
  // OfficeCLI locates staged assets above its task directory, inside this test's temporary profile.
  await symlink(assets, path.join(path.dirname(userData), "presentation"), "junction");
}

export async function configureLiveGeneration(hostRequest: HostRequest, imageUserData?: string) {
  const binary = process.env.OFFICEDEX_DEV_OFFICECLI_BINARY;
  if (!binary || !path.isAbsolute(binary) || !(await stat(binary).catch(() => null))?.isFile()) {
    throw new Error("Set OFFICEDEX_DEV_OFFICECLI_BINARY to the real OfficeCLI executable.");
  }
  const filename = process.env.OFFICEDEX_P208_BYOK_ENV;
  const vars = filename ? await readTestProfile(filename) : process.env;
  const baseUrl = vars.OFFICEDEX_TEST_OPENAI_BASE_URL;
  const apiKey = vars.OFFICEDEX_TEST_OPENAI_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error("Set the designated BYOK test endpoint and key for real generation.");
  }
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("The generation test profile must use an HTTPS endpoint without embedded credentials.");
  }
  let model = process.env.OFFICEDEX_P208_MODEL || vars.OFFICEDEX_TEST_OPENAI_MODEL;
  let imageModel = process.env.OFFICE_CLI_LLM_IMAGE_MODEL || vars.OFFICEDEX_TEST_OPENAI_IMAGE_MODEL;
  if (!model || (imageUserData && !imageModel)) {
    let response;
    try {
      response = await fetch(endpoint.href.replace(/\/+$/, "") + "/models", {
        headers: { authorization: `Bearer ${apiKey}` },
        redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("The designated BYOK endpoint did not respond to the model list request.");
    }
    if (!response.ok) throw new Error(`The designated BYOK model list returned HTTP ${response.status}.`);
    const { data } = await response.json();
    const ids = Array.isArray(data) ? data.map(item => item?.id).filter(id => typeof id === "string") : [];
    model ||= ["gpt-5.4", "gpt-5.2", "gpt-5", "gpt-4.1", "gpt-4o"].find(id => ids.includes(id)) ??
      ids.find(id => /^gpt-[\w.-]+$/i.test(id) && !/audio|image|mini|nano|realtime|transcribe/i.test(id));
    if (!model) throw new Error("Set OFFICEDEX_P208_MODEL to a text model supported by the designated BYOK endpoint.");
    if (imageUserData) imageModel ||= ids.find(id => /^gpt-image(?:-[\w.-]+)?$/i.test(id));
  }
  if (imageUserData) {
    if (!imageModel) throw new Error("Set OFFICEDEX_TEST_OPENAI_IMAGE_MODEL to an image model supported by the designated BYOK endpoint.");
    if (!/^[\w./:-]{1,128}$/.test(imageModel)) throw new Error("Invalid OfficeCLI image model name.");
    const cliHome = path.join(path.dirname(imageUserData), "cli");
    const configRoot = process.platform === "darwin" ? path.join(cliHome, "Library", "Application Support")
      : path.join(cliHome, ".config");
    const directory = path.join(configRoot, "officecli");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory, "config.json"), JSON.stringify({ llm: { image_model: imageModel } }),
      { flag: "wx", mode: 0o600 });
  }
  await hostRequest("PUT", "/v1/models", { type: "openai", protocol: "chat", baseUrl, model, apiKey });
  await hostRequest("PUT", "/v1/models/selection", { id: "custom" });
}

async function privateWindowsFile(filename: string) {
  const system = process.env.SystemRoot;
  if (!system || !/^[a-z]:\\[^:]+$/i.test(filename) || path.relative(filename, await realpath(filename))) return false;
  // Use SIDs, not localized account names. Do not pass the test environment or profile contents to PowerShell.
  const check = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.SecurityIdentifier]
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl = Get-Acl -LiteralPath $env:PROFILE_FILE
    if ($acl.GetOwner($sid).Value -ne $me) { exit 1 }
    $allowed = @($me, 'S-1-5-18', 'S-1-5-32-544')
    $rules = $acl.GetAccessRules($true, $true, $sid)
    if (!$rules.Count) { exit 1 }
    foreach ($rule in $rules) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
    }`;
  return promisify(execFile)(path.join(system, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", check],
    { env: { SystemRoot: system, PROFILE_FILE: filename }, windowsHide: true, timeout: 10_000 })
    .then(() => true, () => false);
}

export async function readTestProfile(filename: string) {
  const invalid = new Error("The BYOK test profile must be a private regular file.");
  const info = path.isAbsolute(filename) ? await lstat(filename, { bigint: true }).catch(() => null) : null;
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw invalid;
  if (process.platform === "win32" ? !await privateWindowsFile(filename) : (info.mode & 0o077n) !== 0n) throw invalid;
  const file = await open(filename, "r");
  try {
    const current = await file.stat({ bigint: true });
    if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeNs !== info.ctimeNs) throw invalid;
    return parseEnv(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

export function captureTurn(page: Page, generation?: Output, mode?: "plan") {
  const isTurn = (request: Request) => request.method() === "POST" &&
    /^\/v1\/sessions\/[^/]+\/turns$/.test(new URL(request.url()).pathname);
  let sent = false;
  const observeRequest = (request: Request) => {
    if (isTurn(request)) sent = true;
  };
  page.on("request", observeRequest);
  return page.waitForResponse(response => isTurn(response.request()), { timeout: 30_000 })
    .catch(error => {
      if (!(error instanceof errors.TimeoutError)) throw error;
      throw new Error(sent
        ? "The Shell sent the turn POST, but no Host response arrived within 30 seconds."
        : "The Shell did not send a turn POST within 30 seconds. Check session creation and stream subscription.", {
        cause: error,
      });
    })
    .then(response => {
      expect(response.status()).toBe(202);
      const request = response.request().postDataJSON();
      if (generation) {
        expect(request.generation).toMatchObject({ documentType: generation });
        expect(request.generation.generationMode).toBe(mode);
      } else expect(request.generation).toBeUndefined();
      return new URL(response.url()).pathname.split("/")[3];
    })
    .finally(() => page.off("request", observeRequest));
}

export async function submitOffice(page: Page, format: OfficeFormat, prompt: string, options: { explicit?: boolean; plan?: boolean } = {}) {
  const composer = homeComposer(page);
  await expect(composer).toBeVisible();
  await composer.fill(prompt);
  if (options.explicit) {
    const kind = { docx: "doc", xlsx: "sheet", pptx: "slides" }[format];
    await page.locator(".dx-home-composer [data-act=context]").click();
    const dialog = page.locator(".dx-context-popover");
    await dialog.locator("[data-act=context-output-toggle]").click();
    await dialog.locator(`[data-act=context-output][data-output="${kind}"]`).click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator(`.dx-home-composer .dx-reference-chip[data-output="${kind}"]`)).toBeVisible();
  }
  const submitted = captureTurn(page, format, options.plan ? "plan" : undefined);
  await composer.press("Enter");
  await expectLeftHome(page);
  return submitted;
}

export async function submitImage(page: Page, prompt: string) {
  await page.locator('.dx-quick-start [data-act=create-local][data-id="png"]').click();
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "image");
  await page.locator(".dx-image-create .shell-cx-input").fill(prompt);
  const submitted = captureTurn(page, "img");
  await page.locator(".dx-image-create .shell-cx-send").click();
  await expect(page.locator("#shell")).toHaveAttribute("data-page", "editor");
  return submitted;
}

export async function waitForRun(
  page: Page, hostRequest: HostRequest, id: string,
  inspect?: (task: AgentTask) => Promise<boolean | undefined>,
  { answerQuestions = true }: { answerQuestions?: boolean } = {},
) {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const task = await hostRequest<AgentTask>("GET", `/v1/sessions/${id}/projection`);
    if (task.outcome && task.outcome !== "completed") {
      throw new Error(`Host turn ${task.outcome}: ${task.error || "no reason reported"}`);
    }
    if (await inspect?.(task) || task.outcome === "completed") return task;
    if (answerQuestions && task.question && task.question.kind !== "pptx_outline_gate") await answerPendingQuestion(page);
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  throw new Error("Host generation did not finish before the deadline.");
}

export async function generatedFile(page: Page, hostRequest: HostRequest, id: string, format: Output,
  inspect?: (task: AgentTask) => Promise<boolean | undefined>) {
  const task = await waitForRun(page, hostRequest, id, inspect);
  expect(task.outcome).toBe("completed");
  const files = await hostRequest<HostFile[]>("GET", "/v1/files");
  const file = files.find(file => file.artifactTaskId === task.id);
  expect(file, "the completed turn has no file-library artifact").toBeTruthy();
  expect(task.artifact?.path).toBe(file!.path);
  if (format !== "img") expect(path.extname(file!.path).toLowerCase()).toBe(`.${format}`);
  const bytes = (await stat(file!.path)).size;
  expect(bytes).toBeGreaterThan(0);
  return { file: file!, task, bytes };
}

export async function openNativeFile(app: ElectronApplication, request: HostRequest, filename: string) {
  await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), filename);
  let record: HostFile | undefined;
  await expect.poll(async () => {
    const files = await request<HostFile[]>("GET", "/v1/files");
    record = files.find(file => file.name === path.basename(filename));
    return record?.id;
  }).toBeTruthy();
  return record!;
}

export async function editorReady(page: Page, file: FileMeta, format: OfficeFormat) {
  const owner = page.locator("iframe.shell-kit-frame").and(page.getByTitle(file.name, { exact: true }));
  await expect(owner).toBeVisible({ timeout: 90_000 });
  const frame = owner.contentFrame();
  await frame.locator(`html[data-ready="${editors[format]}"]`).waitFor({ state: "attached", timeout: 90_000 });
  await expect(frame.locator("html[data-error]")).toHaveCount(0);
  await expect(page.locator(`[data-tab="${file.id}"] [role="tab"]`)).toHaveAttribute("aria-selected", "true");
  return frame;
}

export async function partText(filename: string, match: RegExp) {
  const entries = unzipSync(await readFile(filename));
  return Object.entries(entries).filter(([name]) => match.test(name))
    .map(([, data]) => strFromU8(data).replace(/<[^>]*>/g, "")).join("\n");
}

export async function attachArtifact(info: TestInfo, { file, task, bytes }: Awaited<ReturnType<typeof generatedFile>>) {
  await info.attach("host-artifact", {
    body: JSON.stringify({ id: file.id, name: file.name, taskId: task.id, size: bytes, outcome: task.outcome }),
    contentType: "application/json",
  });
}
