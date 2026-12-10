import { readFile } from "node:fs/promises";
import { test, expect } from "./support/v2-desktop";
import { applyReview, editingModel, editorTool, journal, officeXml, realEditor, sendEditorPrompt } from "./support/v2-editing";

type Deck = { slides: { id: string; shapes: { id: string; name: string; text: string }[] }[] };
const slides = /^ppt\/slides\/slide\d+\.xml$/;
const prompt = "Change slide 1's title to Hello World";

test.describe("an instruction about an open deck", () => {
  for (const review of [false, true]) {
    test(review ? "asks before applying a plan the planner flagged, and applies on a yes" :
      "edits the deck in place instead of regenerating it", async ({ page, hostRequest, openFixture, userData }) => {
      const file = await openFixture("qa26/original.pptx");
      const editor = await realEditor(page, file.name, "presentation");
      const inspect = () => editorTool<Deck>(page, editor.id, { tool: "presentation.inspect", args: {} });
      const { path } = await hostRequest<{ path: string }>("GET", `/v1/files/${file.id}`);
      const before = await readFile(path);
      const model = await editingModel(hostRequest, messages => {
        const role = messages.at(-1);
        if (role?.role === "user") return { name: "presentation_inspect", args: {} };
        if (role?.role !== "tool") return;
        let deck: Deck;
        try { deck = JSON.parse(String(role.content)); } catch { return; }
        const slide = deck.slides?.[0];
        if (!slide) return;
        const title = slide.shapes.find(shape => shape.name === "Title 1");
        if (!title) throw new Error("Fixture title was missing from the live Kit inspection");
        return { name: "presentation_runScript", args: { operations: [{
          op: "replaceShapeText", slideId: slide.id, shapeId: title.id, expectedText: title.text, text: "Hello World",
        }] } };
      });
      try {
        const beforeState = await inspect();
        expect(beforeState.slides[0].shapes.some(shape => shape.text === "After shortcut")).toBe(true);
        await sendEditorPrompt(page, prompt, review ? { approvalMode: "Ask for approval" } : undefined);
        if (review) {
          await applyReview(page, file.name, async () => {
            const gate = page.locator('[data-approval="editApproval"]:visible');
            await expect(gate).toContainText("After shortcut");
            await expect(gate).toContainText("Hello World");
            expect(await inspect()).toEqual(beforeState);
            expect(await readFile(path)).toEqual(before);
            expect((await journal(userData)).filter(event => event.type === "client_tool.requested"
              && event.payload.name === "presentation.runScript")).toEqual([]);
          });
        }
        await expect.poll(async () => (await inspect()).slides[0].shapes.map(shape => shape.text)).toContain("Hello World");
        await expect.poll(async () => officeXml(await readFile(path), slides)).toContain("Hello World");
        const afterState = await inspect();
        expect(afterState.slides[0].shapes.map(shape => shape.id)).toEqual(beforeState.slides[0].shapes.map(shape => shape.id));
        expect(officeXml(await readFile(path), slides)).toContain("Shortcut save body.");
        await expect(page.locator('[data-testid="shell-live-deck"], .shell-streamed-slide')).toHaveCount(0);
        expect((await realEditor(page, file.name, "presentation")).id).toBe(editor.id);
        const events = await journal(userData);
        expect(events.find(event => event.type === "user.message")?.payload.generation).toBeUndefined();
        expect(events.filter(event => event.type === "artifact.changed")).toEqual([]);
        expect(await hostRequest("GET", "/v1/files")).toMatchObject([{ id: file.id, path }]);
        expect(model.errors).toEqual([]);
      } finally {
        await model.close();
      }
    });
  }
});
