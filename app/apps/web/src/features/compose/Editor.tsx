import { Placeholder } from '@tiptap/extensions';
import { EditorContent, useEditor, type Editor as TipTapEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useImperativeHandle, useRef, type Ref } from 'react';
import { docToText, isDoc, type DocJson } from '../../lib/doc';

export interface EditorHandle {
  setDoc: (doc: DocJson) => void;
  focus: () => void;
}

/**
 * The shared editor (ui.md §3.3): TipTap storing JSON; M1 publishes plain text, so formatting marks
 * and blocks that would not survive as plain text are switched off.
 */
export function Editor({ initialDoc, onChange, handleRef, id, describedBy }: { initialDoc: DocJson; onChange: (doc: DocJson, text: string) => void; handleRef?: Ref<EditorHandle>; id: string; describedBy?: string }) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        bold: false,
        bulletList: false,
        code: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        italic: false,
        link: false,
        listItem: false,
        listKeymap: false,
        orderedList: false,
        strike: false,
        underline: false,
      }),
      Placeholder.configure({ placeholder: 'Write once. Customise per channel in the tabs above.' }),
    ],
    content: initialDoc,
    onUpdate: ({ editor: e }) => {
      const json: unknown = e.getJSON();
      if (isDoc(json)) onChangeRef.current(json, docToText(json));
    },
    editorProps: {
      attributes: {
        id,
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': 'Post text',
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        class: 'px-4 py-3 text-[15px] text-ink',
        spellcheck: 'true',
      },
    },
  });

  useImperativeHandle(
    handleRef,
    () => ({
      setDoc: (doc) => editor?.commands.setContent(doc, { emitUpdate: false }),
      focus: () => editor?.commands.focus('end'),
    }),
    [editor],
  );

  return (
    <div className="cc-field cc-editor rounded-control border border-hairline bg-white/80 shadow-[inset_0_1px_2px_rgba(15,23,42,0.04)] transition-colors hover:bg-white [--cc-focus-radius:14px]">
      <EditorContent editor={editor as TipTapEditor | null} />
    </div>
  );
}
