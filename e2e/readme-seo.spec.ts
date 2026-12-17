import { expect, test } from "@playwright/test";
import { resolve } from "node:path";
import { languages, pages, readme, render } from "../scripts/verify-readme-seo.mjs";

const origin = "https://readme.test/";
const previews = new Map<string, string>();
for (const [, file] of pages) {
  const doc = render(file);
  previews.set(origin + file, `<!doctype html><meta charset="utf-8">
    <style>body{max-width:960px;margin:auto;font:16px/1.5 sans-serif}img{max-width:100%}
    table{width:100%}td{overflow-wrap:anywhere}summary{cursor:pointer}</style>${doc.body.innerHTML}`);
}

for (const [locale, file] of pages) {
  test(`README: ${file}`, async ({ page }) => {
    // Serve only repository previews and images. Shields.io requests use the actual badge URLs.
    await page.route(`${origin}**`, route => {
      const url = route.request().url();
      const body = previews.get(url);
      if (body) return route.fulfill({ contentType: "text/html; charset=utf-8", body });
      const asset = new URL(url).pathname.slice(1);
      if (/^(build\/icon\.png|docs\/screenshots\/[\w-]+\.webp)$/.test(asset)) {
        return route.fulfill({ path: resolve(asset) });
      }
      return route.fulfill({ status: 404 });
    });
    const broken: string[] = [];
    page.on("requestfailed", req => {
      if (req.resourceType() === "image") broken.push(`${req.url()}: ${req.failure()?.errorText}`);
    });
    page.on("response", res => {
      if (res.request().resourceType() === "image" && res.status() >= 400) broken.push(res.url());
    });
    const url = origin + file;
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(url);
    await expect(page.locator("body")).not.toContainText("**");
    await expect(page.locator('img[src*="/github/stars/"]')).toHaveAttribute("src", /[?&]style=flat(?:&|$)/);
    await expect(page.getByRole("link", { name: "Windows", exact: true })).toHaveAttribute("href",
      `https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_${locale}_download`);
    const images = await page.evaluate(() => Promise.all(Array.from(document.images, async img => {
      await img.decode();
      return { src: img.currentSrc, complete: img.complete, width: img.naturalWidth, height: img.naturalHeight };
    })));
    for (const img of images) {
      expect(img.complete && img.width > 0 && img.height > 0, img.src).toBeTruthy();
    }
    const demos = images.filter(i => i.src.endsWith("-demo.webp"));
    expect(demos).toHaveLength(3);
    for (const demo of demos) expect([demo.width, demo.height]).toEqual([1280, 820]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLImageElement>("picture img"))
        .every(i => !i.currentSrc.endsWith("-demo.webp") && i.complete && i.naturalWidth >= 2400)
    )).toBe(true);
    expect(broken).toEqual([]);

    const anchors = page.locator('a[href^="#"]');
    expect(await anchors.count()).toBeGreaterThan(0);
    for (const link of await anchors.all()) {
      const hash = (await link.getAttribute("href"))!;
      await link.click();
      await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toBe(decodeURIComponent(hash));
      await expect(page.locator("h1:target,h2:target,h3:target")).toBeInViewport();
    }
    const faqs = page.locator("details");
    expect(await faqs.count()).toBeGreaterThan(0);
    for (const faq of await faqs.all()) {
      const summary = faq.locator("summary");
      const answer = faq.locator("p").first();
      await expect(answer).toBeHidden();
      await summary.click();
      await expect(answer).toBeVisible();
      await expect(answer).toHaveText(/\S/);
      await summary.click();
      await expect(answer).toBeHidden();
    }

    // Navigate back through the switcher, including the legacy Chinese entry point.
    const switcher = page.locator("p[align=center]:has(> b)");
    for (const [other, label] of Object.entries(languages)) {
      if (locale === other) continue;
      await switcher.getByText(String(label), { exact: true }).click();
      await expect(page).toHaveURL(origin + readme(other));
      await expect(switcher.locator("b")).toHaveText(String(label));
      await switcher.getByText(languages[locale], { exact: true }).click();
      await expect(page).toHaveURL(origin + readme(locale));
    }
  });
}
