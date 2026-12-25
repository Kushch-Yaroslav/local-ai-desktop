// Modified for Local AI Desktop: LAN connection and client-host tool selection.
import { useEffect, useState } from 'react';
import { ArrowLeft, Copy, LoaderCircle, Plug, Radio, Server, Wifi } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import type { ExternalBackendConfig } from '../utils/settings';

type Mode = 'choose' | 'share' | 'connect';
type LanShareStatus = Awaited<ReturnType<typeof window.electron.lanShareStatus>>;
interface LanConnectionBundle {
  app: 'local-ai-desktop';
  version: 1;
  url: string;
  serverSecret: string;
  certFingerprint: string;
  workingDir: string;
}

interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export default function ConnectDialog({ open, onOpenChange }: ConnectDialogProps) {
  const windowsClientAvailable = window.appConfig.get('GOOSE_PLATFORM') === 'win32';
  const [mode, setMode] = useState<Mode>('choose');
  const [share, setShare] = useState<LanShareStatus>({
    running: false,
    urls: [],
    serverSecret: null,
    certFingerprint: null,
    workingDir: null,
  });
  const [externalConfig, setExternalConfig] = useState<ExternalBackendConfig | null>(null);
  const [workingDir, setWorkingDir] = useState('');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [fingerprint, setFingerprint] = useState('');
  const [remoteWorkingDir, setRemoteWorkingDir] = useState('');
  const [windowsHostRoot, setWindowsHostRoot] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void Promise.all([
      window.electron.lanShareStatus(),
      window.electron.getSetting('externalGoosed'),
    ])
      .then(([status, config]) => {
        if (cancelled) return;
        setShare(status);
        setExternalConfig(config);
        setWorkingDir((window.appConfig.get('GOOSE_WORKING_DIR') as string) || '');
        setUrl(config.url || '');
        setSecret(config.secret || '');
        setFingerprint(config.certFingerprint || '');
        setRemoteWorkingDir(config.workingDir || '');
        setWindowsHostRoot(config.windowsHostRoot || '');
        setMode(status.running ? 'share' : config.enabled ? 'connect' : 'choose');
        setError(null);
      })
      .catch((loadError) => setError(errorMessage(loadError)));
    return () => {
      cancelled = true;
    };
  }, [open, windowsClientAvailable]);

  const copyValue = async (name: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(name);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      setError('Не удалось скопировать значение. Выделите и скопируйте его вручную.');
    }
  };

  const copyConnectionDetails = async () => {
    const url = share.urls[0];
    if (!url || !share.serverSecret || !share.certFingerprint || !share.workingDir) {
      setError('Сначала запустите раздачу и дождитесь адреса сервера.');
      return;
    }
    const bundle: LanConnectionBundle = {
      app: 'local-ai-desktop',
      version: 1,
      url,
      serverSecret: share.serverSecret,
      certFingerprint: share.certFingerprint,
      // This server-side path is carried automatically and is never shown as
      // an input on the Windows client.
      workingDir: share.workingDir,
    };
    await copyValue('Данные для Windows', JSON.stringify(bundle));
  };

  const pasteConnectionDetails = async () => {
    setError(null);
    try {
      const parsed = JSON.parse(
        window.electron.readClipboardText()
      ) as Partial<LanConnectionBundle>;
      if (
        parsed.app !== 'local-ai-desktop' ||
        parsed.version !== 1 ||
        typeof parsed.url !== 'string' ||
        typeof parsed.serverSecret !== 'string' ||
        typeof parsed.certFingerprint !== 'string' ||
        typeof parsed.workingDir !== 'string'
      ) {
        throw new Error('Invalid connection data');
      }
      setUrl(parsed.url);
      setSecret(parsed.serverSecret);
      setFingerprint(parsed.certFingerprint);
      setRemoteWorkingDir(parsed.workingDir);
      setCopied('Данные Ubuntu');
    } catch {
      setError('Скопируйте данные для Windows в окне «Раздаю» на Ubuntu и нажмите сюда.');
    }
  };

  const startSharing = async () => {
    setBusy(true);
    setError(null);
    try {
      const status = await window.electron.lanShareStart(workingDir);
      setShare(status);
    } catch (startError) {
      setError(errorMessage(startError));
    } finally {
      setBusy(false);
    }
  };

  const stopSharing = async () => {
    setBusy(true);
    setError(null);
    try {
      await window.electron.lanShareStop();
      setShare({
        running: false,
        urls: [],
        serverSecret: null,
        certFingerprint: null,
        workingDir: null,
      });
    } catch (stopError) {
      setError(errorMessage(stopError));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.electron.lanConnect({
        url,
        serverSecret: secret,
        certFingerprint: fingerprint,
        workingDir: remoteWorkingDir || undefined,
        clientToolHost: windowsClientAvailable ? 'windows' : 'ubuntu',
        windowsHostRoot: windowsClientAvailable ? windowsHostRoot : undefined,
      });
      if (result.connected) onOpenChange(false);
      else setError(result.error ?? 'Не удалось открыть удалённую сессию.');
    } catch (connectError) {
      setError(errorMessage(connectError));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!externalConfig) return;
    setBusy(true);
    setError(null);
    try {
      await window.electron.setSetting('externalGoosed', {
        ...externalConfig,
        enabled: false,
      });
      window.electron.createChatWindow();
      onOpenChange(false);
    } catch (disconnectError) {
      setError(errorMessage(disconnectError));
    } finally {
      setBusy(false);
    }
  };

  const chooseDirectory = async () => {
    const result = await window.electron.directoryChooser();
    if (!result.canceled && result.filePaths[0]) setWorkingDir(result.filePaths[0]);
  };

  const chooseWindowsWorkspace = async () => {
    const result = await window.electron.directoryChooser();
    if (!result.canceled && result.filePaths[0]) setWindowsHostRoot(result.filePaths[0]);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[620px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Connect</DialogTitle>
          <DialogDescription>
            Подключите клиент к Goose на Ubuntu в той же Wi‑Fi сети. Модель и веб-поиск выполняются
            на Ubuntu. История сессии сохраняется на подключившемся устройстве.
          </DialogDescription>
        </DialogHeader>

        {mode === 'choose' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setMode('share')}
              className="flex min-h-28 flex-col items-start gap-2 rounded-lg border p-4 text-left hover:bg-background-secondary"
            >
              <span className="flex items-center gap-2 font-medium">
                <Radio className="size-4" /> Раздаю
              </span>
              <span className="text-xs text-text-secondary">
                Запустить защищённый агентский сервер на Ubuntu.
              </span>
            </button>
            <button
              type="button"
              onClick={() => setMode('connect')}
              className="flex min-h-28 flex-col items-start gap-2 rounded-lg border p-4 text-left hover:bg-background-secondary"
            >
              <span className="flex items-center gap-2 font-medium">
                <Plug className="size-4" /> Подключаюсь
              </span>
              <span className="text-xs text-text-secondary">
                Использовать модели и агентские инструменты удалённого компьютера.
              </span>
            </button>
          </div>
        )}

        {mode !== 'choose' && (
          <div className="space-y-4">
            <Button variant="ghost" size="sm" onClick={() => setMode('choose')}>
              <ArrowLeft /> Назад
            </Button>

            {mode === 'share' && (
              <div className="space-y-4">
                {window.electron.platform !== 'linux' && !share.running ? (
                  <p className="rounded-md border border-border-secondary p-3 text-sm text-text-secondary">
                    Чтобы история сессий не записывалась на диск сервера, режим раздачи сейчас
                    запускается на Ubuntu/Linux. Windows и будущий Android могут подключаться как
                    клиенты.
                  </p>
                ) : share.running ? (
                  <>
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <Wifi className="size-4" /> Сервер раздаёт по локальной сети
                    </div>
                    <div className="space-y-3 rounded-md border p-3">
                      <CopyField
                        label="Wi‑Fi адрес Ubuntu"
                        values={share.urls}
                        copied={copied}
                        onCopy={copyValue}
                      />
                      <CopyField
                        label="Секретный ключ"
                        values={share.serverSecret ? [share.serverSecret] : []}
                        copied={copied}
                        onCopy={copyValue}
                      />
                      <CopyField
                        label="Отпечаток TLS сертификата"
                        values={share.certFingerprint ? [share.certFingerprint] : []}
                        copied={copied}
                        onCopy={copyValue}
                      />
                      {!share.urls.length && (
                        <p className="text-sm text-text-secondary">
                          Не найден адрес для локальной сети. Подключите Ubuntu к Wi‑Fi сети и
                          проверьте подключение в окне Connect.
                        </p>
                      )}
                    </div>
                    <Button
                      variant="outline"
                      onClick={copyConnectionDetails}
                      disabled={!share.urls.length || !share.serverSecret || !share.certFingerprint}
                    >
                      <Copy className="size-4" />
                      {copied === 'Данные для Windows'
                        ? 'Данные для Windows скопированы'
                        : 'Скопировать данные для Windows'}
                    </Button>
                    <p className="text-xs text-text-secondary">
                      На Windows введите эти три значения в одноимённые поля. Ubuntu-пути на
                      ноутбуке вводить не нужно.
                    </p>
                    <p className="text-xs text-text-secondary">
                      При локальной GGUF-модели веса и KV-кэш загружаются в VRAM согласно профилю.
                      Goose, сеть и инструменты агента используют системную RAM. Временная база
                      активной сессии находится в RAM-диске и удаляется при остановке сервера. В
                      режиме Windows файлы и PowerShell выполняются на подключившемся ноутбуке.
                      Веб-поиск остаётся на Ubuntu.
                    </p>
                    <Button variant="destructive" onClick={stopSharing} disabled={busy}>
                      {busy && <LoaderCircle className="size-4 animate-spin" />}
                      Остановить раздачу
                    </Button>
                  </>
                ) : (
                  <>
                    <div className="space-y-2">
                      <label htmlFor="share-directory" className="text-sm font-medium">
                        Рабочий каталог на Ubuntu
                      </label>
                      <div className="flex gap-2">
                        <Input
                          id="share-directory"
                          value={workingDir}
                          onChange={(event) => setWorkingDir(event.target.value)}
                          placeholder="/home/yaroslav/projects"
                        />
                        <Button variant="outline" onClick={chooseDirectory}>
                          Выбрать
                        </Button>
                      </div>
                      <p className="text-xs text-text-secondary">
                        Подключившийся агент сможет работать с файлами и инструментами Ubuntu в
                        соответствии с настройками Goose.
                      </p>
                    </div>
                    <Button onClick={startSharing} disabled={busy || !workingDir.trim()}>
                      {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Server />}
                      Запустить сервер
                    </Button>
                  </>
                )}
              </div>
            )}

            {mode === 'connect' && (
              <div className="space-y-4">
                {windowsClientAvailable && (
                  <div className="space-y-2">
                    <Button type="button" variant="outline" onClick={pasteConnectionDetails}>
                      <Copy className="size-4" />
                      {copied === 'Данные Ubuntu'
                        ? 'Данные Ubuntu вставлены'
                        : 'Вставить данные с Ubuntu'}
                    </Button>
                    <p className="text-xs text-text-secondary">
                      Если буфер обмена доступен на обоих устройствах, вставьте комплект. Иначе
                      введите адрес, ключ и отпечаток из окна «Раздаю» вручную.
                    </p>
                  </div>
                )}
                <div className="space-y-2">
                  <label htmlFor="lan-url" className="text-sm font-medium">
                    Адрес сервера
                  </label>
                  <Input
                    id="lan-url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://192.168.137.1:3284"
                    autoComplete="url"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="lan-secret" className="text-sm font-medium">
                    Секретный ключ
                  </label>
                  <Input
                    id="lan-secret"
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    autoComplete="off"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="lan-fingerprint" className="text-sm font-medium">
                    Отпечаток TLS сертификата
                  </label>
                  <Input
                    id="lan-fingerprint"
                    value={fingerprint}
                    onChange={(event) => setFingerprint(event.target.value)}
                    placeholder="AA:BB:CC:…"
                    autoComplete="off"
                  />
                </div>
                {!windowsClientAvailable && (
                  <div className="space-y-2">
                    <label htmlFor="lan-remote-directory" className="text-sm font-medium">
                      Рабочая папка агента на Ubuntu
                    </label>
                    <Input
                      id="lan-remote-directory"
                      value={remoteWorkingDir}
                      onChange={(event) => setRemoteWorkingDir(event.target.value)}
                      placeholder="/home/yaroslav/projects"
                    />
                  </div>
                )}
                {windowsClientAvailable && (
                  <div className="space-y-2">
                    <label htmlFor="lan-windows-directory" className="text-sm font-medium">
                      Папка проекта на этом ноутбуке
                    </label>
                    <div className="flex gap-2">
                      <Input
                        id="lan-windows-directory"
                        value={windowsHostRoot}
                        onChange={(event) => setWindowsHostRoot(event.target.value)}
                        placeholder="C:\\Users\\Имя\\Projects"
                      />
                      <Button variant="outline" onClick={chooseWindowsWorkspace}>
                        Выбрать
                      </Button>
                    </div>
                    <p className="text-xs text-text-secondary">
                      При первом запуске разрешите приложению принимать соединения в частной сети в
                      диалоге брандмауэра Windows.
                    </p>
                  </div>
                )}
                <p className="text-xs text-text-secondary">
                  Модель и веб-поиск работают на Ubuntu. Файлы и PowerShell работают на этом
                  ноутбуке в выбранной папке. История чата хранится на ноутбуке.
                </p>
                {externalConfig?.enabled && (
                  <Button variant="outline" onClick={disconnect} disabled={busy}>
                    Отключиться и открыть локальный чат
                  </Button>
                )}
                <Button
                  onClick={connect}
                  disabled={
                    busy ||
                    !url.trim() ||
                    !secret.trim() ||
                    !fingerprint.trim() ||
                    (windowsClientAvailable && !windowsHostRoot.trim())
                  }
                >
                  {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Plug />}
                  Подключиться
                </Button>
              </div>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CopyField({
  label,
  values,
  copied,
  onCopy,
}: {
  label: string;
  values: string[];
  copied: string | null;
  onCopy: (name: string, value: string) => Promise<void>;
}) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium">{label}</div>
      {values.length ? (
        values.map((value) => (
          <div key={value} className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all text-xs">{value}</code>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label={`Скопировать: ${label}`}
              onClick={() => void onCopy(label, value)}
            >
              <Copy /> {copied === label ? 'Скопировано' : 'Копировать'}
            </Button>
          </div>
        ))
      ) : (
        <span className="text-xs text-text-secondary">—</span>
      )}
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
