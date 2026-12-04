import { expect, expectTypeOf, it } from "vitest";
import {
  BRIEF_KIND, OUTLINE_GATE_KIND, classifyFileFailure, isEditorRuntimeMissing,
  type AccountPort, type ClientStreamMsg, type ClientToolResult, type ServerStreamMsg,
  type SessionEvent, type SlidesPort, type SupportPort, type UiPort, type UpdatePort,
} from "@officedex/contracts";
import type {
  ClientStreamMsg as ClientMessage, ClientToolResult as ToolResult, ServerStreamMsg as ServerMessage,
} from "@officedex/contracts/stream-protocol";

it("exports the Shell service contracts and runtime discriminators", () => {
  expectTypeOf<UiPort["slides"]>().toEqualTypeOf<SlidesPort>();
  expectTypeOf<UiPort["account"]>().toEqualTypeOf<AccountPort>();
  expectTypeOf<UiPort["support"]>().toEqualTypeOf<SupportPort>();
  expectTypeOf<UiPort["update"]>().toEqualTypeOf<UpdatePort>();
  expect([BRIEF_KIND, OUTLINE_GATE_KIND]).toEqual(["pptx_brief", "pptx_outline_gate"]);
  expect(classifyFileFailure("save", "EACCES")).toBe("permission-denied");
  expect(isEditorRuntimeMissing(null)).toBe(false);
});

it("exports stream messages at the package root and the stream protocol subpath", () => {
  expectTypeOf<ClientStreamMsg>().toEqualTypeOf<ClientMessage>();
  expectTypeOf<ClientToolResult>().toEqualTypeOf<ToolResult>();
  expectTypeOf<ServerStreamMsg>().toEqualTypeOf<ServerMessage>();
  expectTypeOf<Extract<ClientStreamMsg, { type: "client_tool.result" }>>().toEqualTypeOf<ClientToolResult>();
  expectTypeOf<Extract<ServerStreamMsg, { type: "session.event" }>["event"]>().toEqualTypeOf<SessionEvent>();
});
