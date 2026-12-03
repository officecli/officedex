import { expect, expectTypeOf, it } from "vitest";
import {
  BRIEF_KIND, OUTLINE_GATE_KIND, classifyFileFailure, isEditorRuntimeMissing,
  type AccountPort, type SlidesPort, type SupportPort, type UiPort, type UpdatePort,
} from "@officedex/contracts";

it("exports the Shell service contracts and runtime discriminators", () => {
  expectTypeOf<UiPort["slides"]>().toEqualTypeOf<SlidesPort>();
  expectTypeOf<UiPort["account"]>().toEqualTypeOf<AccountPort>();
  expectTypeOf<UiPort["support"]>().toEqualTypeOf<SupportPort>();
  expectTypeOf<UiPort["update"]>().toEqualTypeOf<UpdatePort>();
  expect([BRIEF_KIND, OUTLINE_GATE_KIND]).toEqual(["pptx_brief", "pptx_outline_gate"]);
  expect(classifyFileFailure("save", "EACCES")).toBe("permission-denied");
  expect(isEditorRuntimeMissing(null)).toBe(false);
});
