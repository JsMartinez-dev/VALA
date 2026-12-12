import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { es } from "@blocknote/core/locales";
import { upload } from "./data";
import { useTheme } from "./ThemeToggle";
export default function Editor({
  blocks,
  change,
  onError,
}: {
  blocks?: any[];
  change: (b: any[]) => void;
  onError: (s: string) => void;
}) {
  const { theme } = useTheme();
  const editor = useCreateBlockNote({
    initialContent: blocks?.length ? blocks : undefined,
    dictionary: es,
    uploadFile: async (f) => {
      try {
        return await upload(f);
      } catch (e) {
        onError((e as Error).message);
        throw e;
      }
    },
  });
  return (
    <BlockNoteView
      editor={editor}
      theme={theme}
      onChange={() => change(editor.document)}
    />
  );
}
