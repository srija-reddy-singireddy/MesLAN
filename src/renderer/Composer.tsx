import { useEffect, useRef, useState } from 'react';
import { api, errorText } from './api';
import { Icon } from './icons';
import { IconButton } from './parts';

const EMOJI = [
  ...'😀😃😄😁😅😂🙂😉😊😍😘😋😎🤔😐🙄😴😢😭😡😱🥳🤯🤝👍👎👌✌️🙏👏💪👋🎉🔥⭐❤️💔✅❌❓❗💡📎📅☕🍕🎂🚀'.match(
    /\p{Extended_Pictographic}\ufe0f?/gu,
  )!,
];

interface Picture {
  data: Uint8Array;
  url: string;
}

async function toPng(file: Blob): Promise<Picture> {
  let blob = file;
  if (file.type !== 'image/png') {
    const bitmap = await createImageBitmap(file);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    blob = await canvas.convertToBlob({ type: 'image/png' });
  }
  return { data: new Uint8Array(await blob.arrayBuffer()), url: URL.createObjectURL(blob) };
}

/** Text and attachments that have not been sent yet, kept per conversation. */
const drafts = new Map<string, { text: string; paths: string[]; pictures: Picture[] }>();

export function Composer({ conversationId, disabled, placeholder }: { conversationId: string; disabled: boolean; placeholder: string }) {
  const draft = drafts.get(conversationId);
  const [text, setText] = useState(draft?.text ?? '');
  const [paths, setPaths] = useState<string[]>(draft?.paths ?? []);
  const [pictures, setPictures] = useState<Picture[]>(draft?.pictures ?? []);
  const [error, setError] = useState('');
  const [emoji, setEmoji] = useState(false);
  const [dragging, setDragging] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => void drafts.set(conversationId, { text, paths, pictures }), [conversationId, text, paths, pictures]);
  useEffect(() => box.current?.focus(), []);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    // The border is not part of scrollHeight.
    el.style.height = `${Math.min(el.scrollHeight + 2, 180)}px`;
    el.style.overflowY = el.scrollHeight > 178 ? 'auto' : 'hidden';
  }, [text]);

  const addPaths = (more: string[]) => setPaths((old) => [...new Set([...old, ...more.filter(Boolean)])]);
  const empty = !text.trim() && paths.length === 0 && pictures.length === 0;

  async function send() {
    if (empty || disabled) return;
    setEmoji(false);
    setError('');
    const kept = { text, paths, pictures };
    setText('');
    setPaths([]);
    setPictures([]);
    try {
      await api.send(conversationId, text.trim(), paths, pictures.map((p) => p.data));
      for (const p of pictures) URL.revokeObjectURL(p.url);
    } catch (e) {
      setText(kept.text);
      setPaths(kept.paths);
      setPictures(kept.pictures);
      setError(errorText(e));
    }
    box.current?.focus();
  }

  async function addPictures(files: File[]) {
    try {
      const added = await Promise.all(files.map(toPng));
      setPictures((old) => [...old, ...added]);
    } catch {
      setError('That picture could not be read');
    }
  }

  function insert(value: string) {
    const el = box.current;
    const start = el?.selectionStart ?? text.length;
    setText(text.slice(0, start) + value + text.slice(el?.selectionEnd ?? start));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + value.length, start + value.length);
    });
  }

  return (
    <div
      className={dragging ? 'composer dragging' : 'composer'}
      onDragOver={(e) => (e.preventDefault(), setDragging(true))}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        addPaths([...e.dataTransfer.files].map((f) => api.pathOf(f)));
      }}
    >
      {error && <p className="error" role="alert">{error}</p>}
      {(paths.length > 0 || pictures.length > 0) && (
        <ul className="pending">
          {pictures.map((p) => (
            <li key={p.url}>
              <img src={p.url} alt="Picture to send" />
              <IconButton icon="close" label="Remove picture" onClick={() => setPictures(pictures.filter((x) => x !== p))} />
            </li>
          ))}
          {paths.map((path) => {
            const name = path.split(/[/\\]/).filter(Boolean).pop();
            return (
              <li key={path}>
                <Icon name="attach" size={16} />
                <span title={path}>{name}</span>
                <IconButton icon="close" label={`Remove ${name}`} onClick={() => setPaths(paths.filter((x) => x !== path))} />
              </li>
            );
          })}
        </ul>
      )}
      {emoji && (
        <div className="emoji" role="group" aria-label="Emoji">
          {EMOJI.map((e) => (
            <button type="button" key={e} onClick={() => insert(e)}>{e}</button>
          ))}
        </div>
      )}
      <div className="composer-row">
        <IconButton icon="attach" label="Attach files" disabled={disabled} onClick={async () => addPaths(await api.chooseFiles())} />
        <IconButton icon="folder" label="Attach a folder" disabled={disabled} onClick={async () => addPaths(await api.chooseFolder())} />
        <IconButton icon="emoji" label="Emoji" disabled={disabled} active={emoji} onClick={() => setEmoji(!emoji)} />
        <textarea
          ref={box}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={placeholder}
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // While an input method is composing, Enter picks a word instead.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
            if (e.key === 'Escape') setEmoji(false);
          }}
          onPaste={(e) => {
            const images = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
            if (images.length === 0) return;
            e.preventDefault();
            void addPictures(images);
          }}
        />
        <button type="button" className="send" aria-label="Send" title="Send" disabled={disabled || empty} onClick={() => void send()}>
          <Icon name="send" />
        </button>
      </div>
    </div>
  );
}
