import { useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ImagePlus, ListMusic, Trash2, X } from 'lucide-react';
import { platformBridge } from '../../../../shared/bridge/platformBridge';
import { useNativeModal } from '../../../../shared/hooks/useNativeModal';
import { t } from '../../../../shared/i18n/locale';
import { useLocale } from '../../../../shared/i18n/useLocale';
import type { Playlist, PlaylistChanges } from '../../../../shared/types';
import { preparePlaylistCover } from '../../../../shared/utils/playlistCover';
import { playlistDescription } from '../../../../shared/utils/playlistDescription';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import './EditPlaylistModal.css';

type Props = {
  playlist: Playlist;
  onSave: (playlist: Playlist) => void;
  onDelete: () => Promise<void>;
  onClose: () => void;
};

export function EditPlaylistModal({ playlist, onSave, onDelete, onClose }: Props) {
  useLocale();
  const dialog = useNativeModal();
  const id = useId();
  const coverButton = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const initialDescription = playlistDescription(playlist.description);
  const [name, setName] = useState(playlist.name);
  const [description, setDescription] = useState(initialDescription);
  const [coverUrl, setCoverUrl] = useState(playlist.cover_url || '');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'cover' | 'save' | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const changes: PlaylistChanges = {};
  if (name !== playlist.name) changes.name = name.trim();
  if (description !== initialDescription) changes.description = description.trim();
  if (coverUrl !== (playlist.cover_url || '')) changes.cover_url = coverUrl;
  const canSave = !pending && !!name.trim() && Object.keys(changes).length > 0;

  const handleCoverChange = async (file?: File) => {
    if (!file || pending) return;
    setPending('cover');
    setError('');
    try {
      setCoverUrl(await preparePlaylistCover(file));
    } catch (error) {
      setError(t(error instanceof Error ? error.message : 'Не удалось загрузить обложку.'));
    } finally {
      setPending(null);
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    setPending('save');
    setError('');
    try {
      const updated = await platformBridge.updatePlaylist(playlist.id, changes);
      if (!updated) throw new Error('Playlist update failed');
      onSave(updated);
      onClose();
    } catch {
      setError(t('Не удалось сохранить изменения плейлиста.'));
    } finally {
      setPending(null);
    }
  };

  return createPortal(
    <>
      <dialog
        ref={dialog}
        aria-labelledby={`${id}-title`}
        className="edit-playlist-dialog fixed inset-0 m-auto overflow-auto rounded-3xl border border-slate-200 bg-white p-5 text-slate-900 shadow-2xl sm:p-6 dark:border-zinc-800 dark:bg-[#18181b] dark:text-white"
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (pending !== 'save') onClose();
        }}
      >
        <h1 id={`${id}-title`} className="mb-5 pr-9 text-lg font-bold">
          {t('Редактировать плейлист')}
        </h1>

        <form onSubmit={handleSave}>
          <div className="grid items-start gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
            <div className="flex w-36 flex-col items-center gap-1 justify-self-center">
              <button
                ref={coverButton}
                type="button"
                aria-disabled={!!pending}
                onClick={() => {
                  if (!pending) fileInput.current?.click();
                }}
                className="relative grid aspect-square w-full place-items-center overflow-hidden rounded-xl bg-slate-100 text-soso-brand ring-1 ring-black/10 hover:ring-soso-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-soso-brand aria-disabled:opacity-60 dark:bg-zinc-800 dark:ring-white/10"
              >
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt=""
                    width={144}
                    height={144}
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                ) : (
                  <ListMusic aria-hidden="true" className="mb-5 size-11" />
                )}
                <span className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-black/75 px-1 py-2 text-xs font-semibold text-white">
                  <ImagePlus aria-hidden="true" className="size-3.5 shrink-0" />
                  {coverUrl ? t('Изменить обложку') : t('Загрузить обложку')}
                </span>
              </button>
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                hidden
                onChange={(event) => {
                  void handleCoverChange(event.currentTarget.files?.[0]);
                  event.currentTarget.value = '';
                }}
              />
              {coverUrl && (
                <button
                  type="button"
                  disabled={!!pending}
                  onClick={() => {
                    coverButton.current?.focus();
                    setCoverUrl('');
                    setError('');
                  }}
                  className="rounded-lg px-2 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white"
                >
                  {t('Убрать обложку')}
                </button>
              )}
            </div>

            <div className="space-y-3">
              <div>
                <label htmlFor={`${id}-name`} className="mb-1.5 block text-sm font-semibold">
                  {t('Название плейлиста')}
                </label>
                <input
                  id={`${id}-name`}
                  required
                  value={name}
                  readOnly={pending === 'save'}
                  onChange={(event) => setName(event.target.value)}
                  className="soso-search-input soso-search-input-rounded w-full px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor={`${id}-description`} className="mb-1.5 block text-sm font-semibold">
                  {t('Описание (опционально)')}
                </label>
                <textarea
                  id={`${id}-description`}
                  rows={3}
                  value={description}
                  readOnly={pending === 'save'}
                  onChange={(event) => setDescription(event.target.value)}
                  className="soso-search-input soso-search-input-rounded w-full resize-y px-3 py-2 text-sm"
                />
              </div>
            </div>
          </div>

          {error && (
            <p role="alert" className="mt-3 text-sm text-rose-700 dark:text-rose-400">
              {error}
            </p>
          )}

          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-4 dark:border-zinc-800">
            <button
              type="button"
              disabled={!!pending}
              onClick={() => setConfirmingDelete(true)}
              className="flex items-center gap-1.5 rounded-xl px-2.5 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-500/10 disabled:opacity-50 dark:text-rose-400"
            >
              <Trash2 aria-hidden="true" className="size-4" />
              {t('Удалить плейлист')}
            </button>
            <button
              type="submit"
              disabled={!canSave}
              className="rounded-xl bg-soso-brand px-4 py-2 text-sm font-bold text-black hover:bg-soso-brand-light disabled:opacity-50"
            >
              {pending === 'save' ? t('Сохранение...') : t('Сохранить')}
            </button>
          </div>
        </form>

        <button
          type="button"
          aria-label={t('Закрыть')}
          onClick={onClose}
          disabled={pending === 'save'}
          className="absolute right-4 top-4 rounded-lg p-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white"
        >
          <X aria-hidden="true" className="size-5" />
        </button>
      </dialog>

      {confirmingDelete && (
        <ConfirmDeleteModal
          isOpen
          title={t('Удалить плейлист')}
          itemName={playlist.name}
          onConfirm={onDelete}
          onClose={() => setConfirmingDelete(false)}
        />
      )}
    </>,
    document.body,
  );
}
