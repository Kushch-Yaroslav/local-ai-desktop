// Local AI Desktop: durable copies of remote session history belong to the client device.
import type { Message } from './types/message';
import type { Session } from './types/session';

export interface RemoteSessionArchiveRecord {
  sessionId: string;
  session: Session;
  messages: Message[];
  savedAt: string;
}

const pendingArchives = new Map<
  string,
  { record: RemoteSessionArchiveRecord; timer: ReturnType<typeof setTimeout> }
>();

export function isExternalBackendWindow(): boolean {
  return window.appConfig?.get('GOOSE_EXTERNAL_BACKEND') === true;
}

export function isRemoteArchiveOnlyWindow(): boolean {
  return window.appConfig?.get('GOOSE_REMOTE_ARCHIVE_ONLY') === true;
}

export function scheduleRemoteSessionArchiveSave(
  sessionId: string,
  session: Session | undefined,
  messages: Message[]
): void {
  if (
    typeof window === 'undefined' ||
    !isExternalBackendWindow() ||
    !session ||
    session.remote_archive_only
  )
    return;

  const existing = pendingArchives.get(sessionId);
  if (existing) clearTimeout(existing.timer);
  const record: RemoteSessionArchiveRecord = {
    sessionId,
    session,
    messages,
    savedAt: new Date().toISOString(),
  };
  const timer = setTimeout(() => {
    pendingArchives.delete(sessionId);
    void window.electron.remoteSessionArchiveSave(record).catch((error) => {
      console.error('Could not save remote session history on this device:', error);
    });
  }, 500);
  pendingArchives.set(sessionId, { record, timer });
}

export async function getRemoteSessionArchive(
  sessionId: string
): Promise<RemoteSessionArchiveRecord | null> {
  if (typeof window === 'undefined') return null;
  return window.electron.remoteSessionArchiveGet(sessionId);
}

export async function listRemoteSessionArchives(): Promise<RemoteSessionArchiveRecord[]> {
  if (typeof window === 'undefined') return [];
  return window.electron.remoteSessionArchiveList();
}

export function flushRemoteSessionArchives(): void {
  if (typeof window === 'undefined') return;
  for (const [sessionId, pending] of pendingArchives) {
    clearTimeout(pending.timer);
    pendingArchives.delete(sessionId);
    const error = window.electron.remoteSessionArchiveSaveSync(pending.record);
    if (error) console.error('Could not save remote session history on this device:', error);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushRemoteSessionArchives);
}
