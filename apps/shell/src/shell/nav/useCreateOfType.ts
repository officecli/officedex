import { CREATABLE, type NewType } from "../pages/fileRows";
import { useShell } from "../state/ShellContext";
import { useLibraryActions } from "./useLibraryActions";

export function useCreateOfType() {
  const { dispatch } = useShell();
  const { createLocalFile } = useLibraryActions();
  return (type: NewType) => {
    if (type === "png") dispatch({ type: "go", page: "image" });
    else void createLocalFile(CREATABLE[type]);
  };
}
