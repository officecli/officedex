import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DesktopAPI, PreviewGrant } from "../shared/types";
import type { FileMeta } from "../shared/uiPort";
import { ImageCanvas } from "./ImageCanvas";

it("releases a grant that arrives after the image was closed", async () => {
  const late = Promise.withResolvers<PreviewGrant>();
  const issue = vi.fn(() => late.promise);
  const release = vi.fn(async () => {});
  const read = vi.fn();
  const api = {
    getDocument: async () => ({ filePath: "/tmp/cover.png", fileName: "cover.png", documentType: "img" }),
    issuePreviewToken: issue, revokePreviewToken: release, readArtifactFile: read,
  } as unknown as DesktopAPI;
  const view = render(<ImageCanvas api={api} file={{ id: "pic", name: "cover.png" } as FileMeta} onUnavailable={vi.fn()} />);
  await waitFor(() => expect(issue).toHaveBeenCalledOnce());
  view.unmount();
  await act(async () => late.resolve({ token: "late-grant", documentType: "img", fileName: "cover.png" }));
  expect(release).toHaveBeenCalledExactlyOnceWith("late-grant");
  expect(read).not.toHaveBeenCalled();
});
