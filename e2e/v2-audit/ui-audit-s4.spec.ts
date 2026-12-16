import { expect, type Locator, type Page } from "@playwright/test";
import { kinds, test, type Kind } from "./desktop-fixture";

const bubble = (page: Page) => page.locator("button.dx-dex");
const panel = (page: Page) => page.locator(".dx-dex-panel");
const bounds = async (target: Locator) => {
  const r = await target.boundingBox();
  expect(r).not.toBeNull();
  return r!;
};

async function contained(inside: Locator, outside: Locator) {
  await expect.poll(async () => {
    const [a, b] = await Promise.all([bounds(inside), bounds(outside)]);
    return a.width > 0 && a.height > 0 && a.x >= b.x - 1 && a.y >= b.y - 1 &&
      a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1;
  }).toBe(true);
}

async function openPanel(page: Page) {
  if (await bubble(page).getAttribute("aria-expanded") !== "true") await bubble(page).click();
  await expect(panel(page)).toBeVisible();
  await panel(page).evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
  });
  await contained(panel(page), page.locator("#dx-content"));
}

async function openWorkbookReferencePanel(page: Page) {
  const sheet = page.frameLocator('iframe[title="sample.xlsx"]');
  const nameBox = sheet.locator(".sm-quick-jump input");
  // Mounting the workbook does not guarantee a selection-change event.
  await nameBox.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("B2");
  await page.keyboard.press("Enter");
  await expect(panel(page)).toHaveAttribute("data-size", "reference");
  await expect(bubble(page)).toHaveAttribute("aria-expanded", "true");
  await expect(panel(page).locator(".dx-dex-reference")).toContainText("B2");
  await openPanel(page);
}

async function drag(page: Page, handle: Locator, dx: number, dy: number) {
  const box = await bounds(handle);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
}

test("dragging the Dex header moves the panel without closing its composer", async ({ desktop: { page } }) => {
  await openPanel(page);
  const before = await bounds(panel(page));
  await drag(page, panel(page).getByRole("group"), -70, -16);
  await expect.poll(async () => (await bounds(panel(page))).x).toBeLessThan(before.x - 30);
  await contained(panel(page), page.locator("#dx-content"));
});

test("a tucked bubble reopens after the same workspace reloads", async ({ desktop: { page, open } }) => {
  const face = bubble(page);
  await drag(page, face, 120, -20);
  await expect(face).toHaveAttribute("data-edge", "right");
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem("officedex.shell.dex-position") ?? "null")?.edge)).toBe("right");
  await page.reload();
  await page.locator('#shell[data-loaded="true"]').waitFor();
  await open("docx");
  await expect(face).toHaveAttribute("data-edge", "right");
  const box = await bounds(face);
  await face.click({ position: { x: 3, y: box.height / 2 } });
  await expect(panel(page)).toBeVisible();
});

test("the floating panel fits a small desktop window", async ({ desktop: { page, app } }) => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 700));
  await openPanel(page);
  await expect(panel(page).getByRole("textbox")).toBeInViewport({ ratio: 1 });
});

test("the editor starts below chrome and clips its document to the content region", async ({ desktop: { page } }) => {
  const editor = page.locator('iframe[title="sample.docx"]');
  await contained(editor, page.locator("#dx-content"));
  const [canvas, tabs] = await Promise.all([bounds(editor), bounds(page.getByRole("tablist"))]);
  expect(canvas.y).toBeGreaterThanOrEqual(tabs.y + tabs.height - 1);
  expect(await editor.contentFrame().locator("html").evaluate(() => window.parent !== window)).toBe(true);
});

test("the header keeps its close control reachable while composing", async ({ desktop: { page } }) => {
  await openPanel(page);
  const close = panel(page).locator('header [data-act="dex"]');
  await contained(close, panel(page).locator("header"));
  await close.click();
  await expect(bubble(page)).toBeFocused();
});

test("entering and expanding focus editing restores the content column", async ({ desktop: { page } }) => {
  await page.locator('[data-act="open-chat"][data-id="review-session"]').click();
  // The deck takes focus as it mounts. A later iframe focus closes the peek.
  const deck = page.frameLocator('iframe[title="chat.pptx"]').locator("html");
  await expect(deck).toHaveAttribute("data-ready", "presentation");
  const chat = page.locator("#dx-conversation");
  const button = page.locator('#dx-focus-controls [data-act="toggle-focus"]');
  const sidebar = page.locator('[data-act="toggle-sidebar"]');
  const expanded = (await sidebar.getAttribute("aria-expanded"))!;
  const before = await bounds(chat);
  await button.click();
  await expect(page.locator("#dx-workspace")).toHaveClass(/dx-focus/);
  await expect(chat).toBeHidden();
  await expect(sidebar).toHaveAttribute("aria-expanded", "false");
  const launcher = page.locator('[data-act="toggle-focus-peek"]');
  await launcher.click();
  await expect(launcher).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#dx-focus-panel")).toBeVisible();
  await button.click();
  await expect(page.locator("#dx-focus-panel")).toHaveCount(0);
  await expect(button).toBeVisible();
  await expect(sidebar).toHaveAttribute("aria-expanded", expanded);
  await expect.poll(async () => (await bounds(chat)).x).toBeCloseTo(before.x, 0);
});

test("a working presentation shows the attention treatment without intercepting the canvas", async ({ desktop: { page } }) => {
  await page.locator('[data-act="open-chat"][data-id="slide-session"]').click();
  await expect(page.locator("img.shell-streamed-slide")).toBeVisible();
  await expect(page.locator(".shell-attention")).toHaveCSS("pointer-events", "none");
});

test("document tabs scroll only horizontally", async ({ desktop: { page, open } }, info) => {
  const tabs = page.locator(".dx-document-tabs");
  await info.attach("document-tabs", { body: await page.locator(".dx-tabs-strip").screenshot(), contentType: "image/png" });
  const height = await tabs.evaluate(el => ({ content: el.scrollHeight, available: el.clientHeight }));
  expect(height.content).toBe(height.available);

  await open("pptx");
  await tabs.evaluate(el => { el.style.maxWidth = "200px"; });
  await expect(tabs).toHaveCSS("overflow-y", "hidden");
  await expect(tabs).toHaveCSS("overflow-x", "auto");
  expect(await tabs.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft;
  })).toBeGreaterThan(0);
});

test("document pane controls share a centerline and right inset", async ({ desktop: { page } }, info) => {
  const actions = page.locator(".dx-source-action-icons");
  await actions.locator('[data-act="save"]').press("ControlOrMeta+Shift+f");
  await expect(page.locator("#dx-workspace")).not.toHaveClass(/dx-focus/);
  const buttons = actions.getByRole("button");
  await expect(actions.locator('[data-id="fullscreen"]')).toHaveCount(0);
  await expect(buttons).toHaveCount(4);
  await expect(buttons.nth(0)).toHaveAttribute("data-tooltip", "Saved");
  await expect(buttons.nth(1)).toHaveAccessibleName("Share");
  await expect(buttons.last()).toHaveAttribute("data-act", "file-menu");
  const boxes = await Promise.all((await buttons.all()).map(bounds));
  const last = boxes[boxes.length - 1];
  const gap = boxes[1].x - boxes[0].x - boxes[0].width;
  for (const [index, box] of boxes.entries()) {
    expect([box.width, box.height, box.y]).toEqual([last.width, last.height, last.y]);
    if (index) expect(box.x - boxes[index - 1].x - boxes[index - 1].width).toBe(gap);
  }
  const strip = await bounds(page.locator(".dx-tabs-strip"));
  // Windows reserves 46px before the native caption buttons, outside the usable title bar.
  const rightInset = process.platform === "win32" ? await page.evaluate(() => {
    const overlay = (navigator as Navigator & {
      windowControlsOverlay: { getTitlebarAreaRect(): DOMRect };
    }).windowControlsOverlay;
    return innerWidth - overlay.getTitlebarAreaRect().width + 46;
  }) : 8;
  expect(strip.x + strip.width - last.x - last.width).toBe(rightInset);
  await info.attach("document-toolbar", { body: await page.screenshot({ clip: {
    x: boxes[0].x - 4, y: strip.y, width: strip.x + strip.width - boxes[0].x + 4, height: strip.height,
  } }), contentType: "image/png" });
});

test("the document menu remains clickable with Dex expanded", async ({ desktop: { page } }) => {
  await openPanel(page);
  await page.locator('[data-act="file-menu"]:visible').click();
  const menu = page.getByRole("menu");
  await contained(menu, page.locator("#shell"));
  await menu.getByRole("menuitem", { name: "Details" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("the default local bubble is inside the editor and above its status strip", async ({ desktop: { page } }) => {
  const editor = page.locator('iframe[title="sample.docx"]');
  await contained(bubble(page), editor);
  const [canvas, face] = await Promise.all([bounds(editor), bounds(bubble(page))]);
  expect(canvas.y + canvas.height - face.y - face.height).toBeGreaterThanOrEqual(28);
});

test("the floating composer can open a context dialog beyond its scrolling log", async ({ desktop: { page } }) => {
  await openPanel(page);
  const trigger = panel(page).locator('[data-act="context"]');
  await trigger.click();
  const dialog = page.getByRole("dialog");
  await contained(dialog, page.locator("#shell"));
  const current = dialog.getByRole("checkbox", { name: /sample\.docx/ });
  await expect(current).toBeChecked();
  await current.uncheck();
  await expect(dialog.locator("footer")).toContainText("0 selected");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(current).not.toBeChecked();
});

test("top-left parking cannot obscure the system window controls", async ({ desktop: { page } }) => {
  await openPanel(page);
  await drag(page, panel(page).getByRole("group"), -1800, -1200);
  const [p, c] = await Promise.all([bounds(panel(page)), bounds(page.locator("#dx-global-controls"))]);
  expect(p.y >= c.y + c.height || p.x >= c.x + c.width).toBe(true);
});

test("dragging an open panel to the right keeps its input on screen", async ({ desktop: { page } }) => {
  await openPanel(page);
  await drag(page, panel(page).getByRole("group"), 1300, 40);
  await contained(panel(page).getByRole("textbox"), page.locator("#dx-content"));
  await panel(page).getByRole("textbox").fill("after dragging");
});

test("per-suite typography stays inside the embedded document", async ({ desktop }) => {
  const { page } = desktop;
  const font = () => page.getByRole("tablist").evaluate(el => getComputedStyle(el).fontFamily);
  const baseline = await font();
  for (const kind of Object.keys(kinds) as Kind[]) {
    await desktop.open(kind);
    expect(await font()).toBe(baseline);
    const frame = page.frameLocator(`iframe[title="sample.${kind}"]`);
    expect(await frame.locator("body").evaluate(el => getComputedStyle(el).fontFamily)).toBeTruthy();
  }
});

test("scrolling the Writer viewport leaves the floating panel anchored", async ({ desktop: { page } }) => {
  await openPanel(page);
  const before = await bounds(panel(page));
  const canvas = await bounds(page.locator('iframe[title="sample.docx"]'));
  await page.mouse.move(canvas.x + 64, canvas.y + canvas.height / 2);
  await page.mouse.wheel(0, 530);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await bounds(panel(page))).toEqual(before);
});

test("the workbook retains the bottom strip beneath Dex", async ({ desktop }) => {
  await desktop.open("xlsx");
  const { page } = desktop;
  await openWorkbookReferencePanel(page);
  const [p, c] = await Promise.all([bounds(panel(page)), bounds(page.locator('iframe[title="sample.xlsx"]'))]);
  expect(c.y + c.height - p.y - p.height).toBeGreaterThanOrEqual(32);
});

test("portaled file actions stay in the shell document and above the editor frame", async ({ desktop: { page } }) => {
  await page.locator('[data-act="file-menu"]:visible').click();
  const item = page.getByRole("menuitem", { name: "Rename" });
  await item.click();
  const dialog = page.getByRole("dialog");
  expect(await dialog.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.ownerDocument === document && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
});

test("keyboard movement keeps the bubble below the tab strip", async ({ desktop: { page } }) => {
  const face = bubble(page);
  await face.focus();
  for (let step = 0; step < 25; step++) await face.press("Shift+ArrowUp");
  const [b, t] = await Promise.all([bounds(face), bounds(page.getByRole("tablist"))]);
  expect(b.y + b.height).toBeGreaterThan(t.y + t.height);
  await face.press("Enter");
  await contained(panel(page), page.locator("#dx-content"));
});

test("the real presentation and expanded Dex can be seen together", async ({ desktop }) => {
  await desktop.open("pptx");
  const { page } = desktop;
  await openPanel(page);
  const [p, c] = await Promise.all([bounds(panel(page)), bounds(page.locator('iframe[title="sample.pptx"]'))]);
  expect(p.width * p.height / (c.width * c.height)).toBeLessThan(0.8);
  await expect(panel(page)).toContainText("sample.pptx");
});

test("each suite exposes its editing surface beside the shell's named actions", async ({ desktop }, info) => {
  const languages: Record<string, unknown> = {};
  for (const kind of Object.keys(kinds) as Kind[]) {
    await desktop.open(kind);
    const frame = desktop.page.frameLocator(`iframe[title="sample.${kind}"]`);
    const text = (await frame.locator("body").innerText()).trim();
    expect(text.length).toBeGreaterThan(0);
    languages[kind] = { lang: await frame.locator("html").getAttribute("lang"), sample: text.slice(0, 200) };
    await expect(desktop.page.locator('[data-act="file-menu"]:visible')).toHaveAccessibleName(/\S/);
  }
  await info.attach("suite-language", { body: JSON.stringify(languages), contentType: "application/json" });
});

test("workbook chrome stays inside its frame when the desktop is resized", async ({ desktop }) => {
  await desktop.open("xlsx");
  const { app, page } = desktop;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1040, 710));
  const frame = page.locator('iframe[title="sample.xlsx"]');
  await contained(frame, page.locator("#dx-content"));
  const box = await bounds(frame);
  const size = await frame.contentFrame().locator("html").evaluate(() => ({ w: innerWidth, h: innerHeight }));
  expect(size.w).toBeCloseTo(box.width, 0);
  expect(size.h).toBeCloseTo(box.height, 0);
});

test.afterEach(async ({ desktop }, info) => {
  if (!desktop.page.isClosed()) await info.attach("desktop", { body: await desktop.page.screenshot(), contentType: "image/png" });
});

test("three imported suites keep distinct sessions on the tab strip", async ({ desktop }) => {
  const sessions = new Set<string | null>();
  for (const kind of Object.keys(kinds) as Kind[]) {
    await desktop.open(kind);
    const src = await desktop.page.locator(`iframe[title="sample.${kind}"]`).getAttribute("src");
    sessions.add(new URL(src!).searchParams.get("session"));
  }
  expect(sessions.has(null)).toBe(false);
  expect(sessions.size).toBe(3);
  await expect(desktop.page.getByRole("tab")).toHaveCount(3);
});

for (const kind of Object.keys(kinds) as Kind[]) {
  for (const expanded of [true, false]) {
    test(`${kind} geometry with ${expanded ? "expanded" : "collapsed"} navigation`, async ({ desktop }) => {
      const { page } = desktop;
      await desktop.open(kind);
      const toggle = page.locator('[data-act="toggle-sidebar"]');
      if ((await toggle.getAttribute("aria-expanded") === "true") !== expanded) await toggle.click();
      await page.mouse.move(600, 290);
      await expect(toggle).toHaveAttribute("aria-expanded", String(expanded));
      const canvas = page.locator(`iframe[title="sample.${kind}"]`);
      await contained(canvas, page.locator("#dx-content"));
      await contained(bubble(page), canvas);
      await expect.poll(async () => {
        const [editor, tabs] = await Promise.all([bounds(canvas), bounds(page.getByRole("tablist"))]);
        return editor.y - tabs.y - tabs.height;
      }).toBeGreaterThanOrEqual(-1);
    });
  }
  test(`floating Dex over ${kind} accepts input and returns focus`, async ({ desktop }) => {
    const { page } = desktop;
    await desktop.open(kind);
    if (kind === "xlsx") await openWorkbookReferencePanel(page);
    else await openPanel(page);
    const draft = panel(page).locator("[data-draft]");
    await draft.fill(`a draft for ${kind}`);
    await page.keyboard.press("Escape");
    await expect(panel(page)).toBeHidden();
    await expect(bubble(page)).toBeFocused();
    await bubble(page).press("Enter");
    await expect(panel(page)).toBeVisible();
    await expect(draft).toHaveText(`a draft for ${kind}`);
  });
}
