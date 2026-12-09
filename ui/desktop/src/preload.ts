// Modified for Local AI Desktop: native browser IPC and typed visual attachment support.
import type { StorageChoice, StorageStatus, StoragePreview, StorageProgress } from './storageTypes';
import type { MemorySnapshot } from './memoryTelemetryTypes';
import type { ProtocolSummary } from './ggufProtocolAudit';
// Modified for Local AI Desktop: managed GGUF IPC.
import type {
  GgufProfile,
  GgufEndpoint,
  RuntimeProbe,
  RuntimeState,
  ProfileEntry,
  GgufDiscoveryProgress,
} from './ggufTypes';
import type { ContextDiscoveryOption } from './contextDiscovery/contextEstimator';
import type { ManagedDiscoveryResult } from './managedGguf';
import Electron, { clipboard, contextBridge, ipcRenderer, webUtils } from 'electron';
import { Recipe } from './recipe';
import type { GooseApp } from './types/apps';
import type { Message } from './types/message';
import type { Session } from './types/session';
import type { Settings, SettingKey } from './utils/settings';
import { defaultSettings } from './utils/settings';
import type { OpenExternalUrlResult } from './utils/urlSecurity';
import type { WindowsHostMcpServer } from './windowsHostTools';

// Mapping from settings keys to their old localStorage keys for lazy migration
const localStorageKeyMap: Partial<Record<SettingKey, string>> = {
  theme: 'theme',
  useSystemTheme: 'use_system_theme',
  responseStyle: 'response_style',
  showPricing: 'show_pricing',
  seenAnnouncementIds: 'seenAnnouncementIds',
};

// Parse localStorage value based on the setting key
function parseLocalStorageValue<K extends SettingKey>(
  key: K,
  rawValue: string
): Settings[K] | null {
  try {
    switch (key) {
      case 'theme':
        return (rawValue === 'dark' || rawValue === 'light' ? rawValue : null) as Settings[K];
      case 'useSystemTheme':
        return (rawValue === 'true') as unknown as Settings[K];
      case 'responseStyle':
        return rawValue as Settings[K];
      case 'showPricing':
        return (rawValue === 'true') as unknown as Settings[K];
      case 'seenAnnouncementIds':
        return JSON.parse(rawValue) as Settings[K];
      default:
        return null;
    }
  } catch {
    return null;
  }
}

interface NotificationData {
  title: string;
  body: string;
}

interface LanShareStatus {
  running: boolean;
  urls: string[];
  serverSecret: string | null;
  certFingerprint: string | null;
  workingDir: string | null;
}

interface RemoteSessionArchive {
  sessionId: string;
  session: Session;
  messages: Message[];
  savedAt: string;
}

interface MessageBoxOptions {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning';
  buttons?: string[];
  defaultId?: number;
  title?: string;
  message: string;
  detail?: string;
}

interface MessageBoxResponse {
  response: number;
  checkboxChecked?: boolean;
}

interface SaveDialogOptions {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  message?: string;
  nameFieldLabel?: string;
  showsTagField?: boolean;
}

interface SaveDialogResponse {
  canceled: boolean;
  filePath?: string;
}

interface FileResponse {
  file: string;
  filePath: string;
  error: string | null;
  found: boolean;
}

const config = JSON.parse(process.argv.find((arg) => arg.startsWith('{')) || '{}');

interface UpdaterEvent {
  event: string;
  data?: unknown;
}

export interface CreateChatWindowOptions {
  query?: string;
  dir?: string;
  version?: string;
  resumeSessionId?: string;
  viewType?: string;
  recipeId?: string;
}

// Define the API types in a single place
type ElectronAPI = {
  platform: string;
  arch: string;
  reactReady: () => void;
  getConfig: () => Record<string, unknown>;
  hideWindow: () => void;
  directoryChooser: () => Promise<Electron.OpenDialogReturnValue>;
  createChatWindow: (options?: CreateChatWindowOptions) => void;
  logInfo: (txt: string) => void;
  showNotification: (data: NotificationData) => void;
  showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxResponse>;
  showSaveDialog: (options: SaveDialogOptions) => Promise<SaveDialogResponse>;
  storageStatus: () => Promise<StorageStatus>;
  storageChoose: () => Promise<string | null>;
  storagePreview: (choice: StorageChoice) => Promise<StoragePreview>;
  storageApply: (choice: StorageChoice) => Promise<void>;
  storageCleanup: () => Promise<void>;
  storageRollback: () => Promise<void>;
  storageProgress: (callback: (progress: StorageProgress) => void) => () => void;
  reloadApp: () => void;
  checkForOllama: () => Promise<boolean>;
  ggufOnInference?: (
    callback: (event: { sessionId?: string; phase: string }) => void
  ) => () => void;
  ggufList: () => Promise<ProfileEntry[]>;
  ggufSave: (profile: GgufProfile) => Promise<GgufProfile>;
  ggufDelete: (id: string) => Promise<void>;
  ggufValidate: (profile: GgufProfile) => Promise<{ placementConfirmationRequired: boolean }>;
  memorySample: () => Promise<MemorySnapshot>;
  memoryCancel: () => void;
  ggufDiagnostics: (id: string) => Promise<{
    args?: string[];
    accepted?: number;
    proposed?: number;
    runtimeContext?: { contextTokens: number; totalSlots: number; kvUnified: boolean | null };
    inferenceQueue?: { capacity: number; active: number; waiting: number };
    lastFailure?: { kind: string; at: string; httpStatus?: number };
  }>;
  ggufSetVision: (id: string, enabled: boolean) => Promise<GgufProfile>;
  ggufSetMtp: (id: string, enabled: boolean) => Promise<GgufProfile>;
  ggufReloadProfile: (id: string, token: string) => Promise<GgufEndpoint>;
  ggufCapabilities: (id: string) => Promise<{
    visionSupported?: boolean;
    visionError?: string;
    embeddedMtp?: boolean;
    thinking: boolean;
    nativeEfforts?: boolean;
    reasoning?: import('./ggufReasoningCapabilities').ManagedReasoningCapabilities;
    vision: boolean;
  }>;
  ggufRuntime: () => Promise<string>;
  ggufPlacement: (
    profile: GgufProfile
  ) => Promise<Awaited<ReturnType<typeof import('./moe/placement').placementPreview>>>;
  ggufProbe: (executable: string) => Promise<RuntimeProbe>;
  ggufPrepare: (id: string) => Promise<GgufEndpoint>;
  ggufStart: (id: string) => Promise<GgufEndpoint>;
  ggufProtocolAudit: (enabled?: boolean) => Promise<ProtocolSummary[]>;
  ggufState: () => Promise<RuntimeState>;
  ggufOnState: (callback: (state: RuntimeState) => void) => () => void;
  ggufStop: () => Promise<void>;
  ggufDiscoveryCatalog: (id: string) => Promise<{
    modelId: string;
    hardLimit: number;
    identityKey: string;
    selectedContext: number;
    selectedKv: 'f16' | 'q8_0' | 'custom';
    supportedKv: Array<'f16' | 'q8_0'>;
    options: ContextDiscoveryOption[];
    previous: ContextDiscoveryOption[];
  }>;
  ggufDiscoveryAcquire: () => Promise<string>;
  ggufDiscoveryRelease: (token: string) => Promise<void>;
  ggufDiscoveryCancel: (token: string) => Promise<void>;
  ggufDiscoveryRun: (id: string, token: string) => Promise<ManagedDiscoveryResult>;
  ggufDiscoveryStatus: () => Promise<GgufDiscoveryProgress>;
  ggufApplyContext: (
    id: string,
    context: number,
    kv: 'f16' | 'q8_0' | 'custom',
    token: string
  ) => Promise<{
    applied: boolean;
    loaded: boolean;
    context: number;
    kv: 'f16' | 'q8_0' | 'custom';
  }>;
  ggufOnDiscoveryProgress: (callback: (state: GgufDiscoveryProgress) => void) => () => void;
  selectFileOrDirectory: (defaultPath?: string) => Promise<string | null>;
  selectImportSessionFile: () => Promise<{
    filePath: string;
    contents: string;
    error?: string;
  } | null>;
  getBinaryPath: (binaryName: string) => Promise<string>;
  selectRecipeFile: () => Promise<FileResponse | null>;
  readGoosehints: () => Promise<FileResponse>;
  writeGoosehints: (content: string) => Promise<boolean>;
  writeFile: (directory: string, content: string) => Promise<boolean>;
  ensureDirectory: (dirPath: string) => Promise<boolean>;
  listFiles: (dirPath: string, extension?: string) => Promise<string[]>;
  getAllowedExtensions: () => Promise<string[] | null>;
  getPathForFile: (file: File) => string;
  readClipboardText: () => string;
  setMenuBarIcon: (show: boolean) => Promise<boolean>;
  getMenuBarIconState: () => Promise<boolean>;
  setDockIcon: (show: boolean) => Promise<boolean>;
  getDockIconState: () => Promise<boolean>;
  getSetting: <K extends SettingKey>(key: K) => Promise<Settings[K]>;
  setSetting: <K extends SettingKey>(key: K, value: Settings[K]) => Promise<void>;
  getSecretKey: () => Promise<string | null>;
  getAcpUrl: () => Promise<string | null>;
  lanShareStatus: () => Promise<LanShareStatus>;
  lanShareStart: (workingDir: string) => Promise<LanShareStatus>;
  lanShareStop: () => Promise<void>;
  lanConnect: (input: {
    url: string;
    serverSecret: string;
    certFingerprint: string;
    workingDir?: string;
    clientToolHost: 'ubuntu' | 'windows';
    windowsHostRoot?: string;
  }) => Promise<{ connected: boolean; error?: string }>;
  windowsHostToolsConfig: () => Promise<WindowsHostMcpServer | null>;
  remoteSessionArchiveSave: (record: RemoteSessionArchive) => Promise<void>;
  remoteSessionArchiveGet: (sessionId: string) => Promise<RemoteSessionArchive | null>;
  remoteSessionArchiveList: () => Promise<RemoteSessionArchive[]>;
  remoteSessionArchiveDelete: (sessionId: string) => Promise<void>;
  remoteSessionArchiveSaveSync: (record: RemoteSessionArchive) => string | null;
  gooseSecureProfileSwitch: (profileId: string) => Promise<{
    profile: string;
    status: 'ready';
    changed: boolean;
    gpu_layers?: string;
  }>;
  setWakelock: (enable: boolean) => Promise<boolean>;
  getWakelockState: () => Promise<boolean>;
  setSpellcheck: (enable: boolean) => Promise<boolean>;
  getSpellcheckState: () => Promise<boolean>;
  openNotificationsSettings: () => Promise<boolean>;
  isAnyWindowFocused: () => Promise<boolean>;
  getIsFullScreen: () => Promise<boolean>;
  onMouseBackButtonClicked: (callback: () => void) => void;
  offMouseBackButtonClicked: (callback: () => void) => void;
  on: (
    channel: string,
    callback: (event: Electron.IpcRendererEvent, ...args: unknown[]) => void
  ) => void;
  off: (
    channel: string,
    callback: (event: Electron.IpcRendererEvent, ...args: unknown[]) => void
  ) => void;
  emit: (channel: string, ...args: unknown[]) => void;
  broadcastThemeChange: (themeData: {
    mode: string;
    useSystemTheme: boolean;
    theme: string;
    tokensUpdated?: boolean;
  }) => void;
  openExternal: (url: string) => Promise<OpenExternalUrlResult>;
  // Update-related functions
  getVersion: () => string;
  checkForUpdates: () => Promise<{ updateInfo: unknown; error: string | null }>;
  downloadUpdate: () => Promise<{ success: boolean; error: string | null }>;
  installUpdate: () => Promise<{ success: boolean; error: string | null }>;
  restartApp: () => void;
  onUpdaterEvent: (callback: (event: UpdaterEvent) => void) => void;
  getUpdateState: () => Promise<{ updateAvailable: boolean; latestVersion?: string } | null>;
  isUsingGitHubFallback: () => Promise<boolean>;
  getAutoDownloadDisabled: () => Promise<boolean>;
  // Recipe warning functions
  closeWindow: () => void;
  hasAcceptedRecipeBefore: (recipe: Recipe) => Promise<boolean>;
  recordRecipeHash: (recipe: Recipe) => Promise<boolean>;
  openDirectoryInExplorer: (directoryPath: string) => Promise<boolean>;
  launchApp: (app: GooseApp) => Promise<void>;
  refreshApp: (app: GooseApp) => Promise<void>;
  closeApp: (appName: string) => Promise<void>;
  addRecentDir: (dir: string) => Promise<boolean>;
  listRecentDirs: () => Promise<string[]>;
  listGitWorktreeDirs: (dir: string) => Promise<string[]>;
  getGitBranchInfo: (dir: string) => Promise<{ branch: string } | null>;
  listGitBranches: (dir: string) => Promise<string[]>;
  switchGitBranch: (dir: string, branch: string) => Promise<{ success: boolean; error?: string }>;
  // Live Browser (Goose-based port). The main process spawns the runtime and
  // hands the loopback endpoint + bearer token to the renderer.
  liveBrowserStart: (options?: { userInitiated?: boolean }) => Promise<{
    ok: boolean;
    endpoint?: {
      url: string;
      port: number;
      token: string;
      dataDir: string;
      headless: boolean;
      chrome: string;
    };
    error?: string;
  }>;
  liveBrowserStatus: () => Promise<{
    running: boolean;
    endpoint: {
      url: string;
      port: number;
      token: string;
      dataDir: string;
      headless: boolean;
      chrome: string;
    } | null;
    node: string | null;
    script: string | null;
    pid: number | null;
    error: string | null;
  }>;
  liveBrowserStop: () => Promise<{ ok: boolean }>;
  liveBrowserTestWindow: (
    width: number,
    height: number
  ) => Promise<{ x: number; y: number; width: number; height: number }>;
  liveBrowserNativeTest: (
    id: string,
    method: string,
    params: Record<string, unknown>
  ) => Promise<unknown>;
  liveBrowserAdopt: (from: string, to: string) => Promise<void>;
  liveBrowserWorkspaceRead: (id: string) => Promise<{
    viewport?: 'auto' | { width: number; height: number };
    zoom?: number;
    previewScale?: 'fit' | number;
    pan?: { x: number; y: number };
  } | null>;
  liveBrowserWorkspace: (
    callback: (value: {
      conversationId: string;
      viewport: { width: number; height: number };
      zoom: number;
    }) => void
  ) => () => void;
  liveBrowserPan: (
    callback: (value: { conversationId: string; pan: { x: number; y: number } }) => void
  ) => () => void;
  liveBrowserSourceRevision: (
    callback: (value: { requestId: string; conversationId: string }) => void
  ) => () => void;
  liveBrowserSourceRevisionResult: (requestId: string, result: unknown) => void;
  liveBrowserChoice: (choice: {
    x: number;
    y: number;
    value: string;
    options: { value: string; label: string }[];
  }) => Promise<string | null>;
  liveBrowserRegister: (id: string) => Promise<void>;
  liveBrowserView: (
    id: string,
    bounds: { x: number; y: number; width: number; height: number } | null,
    settings: Record<string, unknown>
  ) => Promise<void>;
};

type AppConfigAPI = {
  get: (key: string) => unknown;
  getAll: () => Record<string, unknown>;
};

const electronAPI: ElectronAPI = {
  platform: process.platform,
  arch: process.arch,
  reactReady: () => ipcRenderer.send('react-ready'),
  getConfig: () => {
    if (!config || Object.keys(config).length === 0) {
      console.warn(
        'No config provided by main process. This may indicate an initialization issue.'
      );
    }
    return config;
  },
  hideWindow: () => ipcRenderer.send('hide-window'),
  directoryChooser: () => ipcRenderer.invoke('directory-chooser'),
  createChatWindow: (options?: CreateChatWindowOptions) =>
    ipcRenderer.send('create-chat-window', options || {}),
  logInfo: (txt: string) => ipcRenderer.send('logInfo', txt),
  showNotification: (data: NotificationData) => ipcRenderer.send('notify', data),
  showMessageBox: (options: MessageBoxOptions) => ipcRenderer.invoke('show-message-box', options),
  showSaveDialog: (options: SaveDialogOptions) => ipcRenderer.invoke('show-save-dialog', options),
  storageStatus: () => ipcRenderer.invoke('storage-status'),
  storageChoose: () => ipcRenderer.invoke('storage-choose'),
  storagePreview: (choice: StorageChoice) => ipcRenderer.invoke('storage-preview', choice),
  storageApply: (choice: StorageChoice) => ipcRenderer.invoke('storage-apply', choice),
  storageCleanup: () => ipcRenderer.invoke('storage-cleanup'),
  storageRollback: () => ipcRenderer.invoke('storage-rollback'),
  storageProgress: (callback: (progress: StorageProgress) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: StorageProgress) => callback(p);
    ipcRenderer.on('storage-progress', listener);
    return () => ipcRenderer.removeListener('storage-progress', listener);
  },
  reloadApp: () => ipcRenderer.send('reload-app'),
  checkForOllama: () => ipcRenderer.invoke('check-ollama'),

  ggufOnInference: (callback: (event: { sessionId?: string; phase: string }) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      update: { sessionId?: string; phase: string }
    ) => callback(update);
    ipcRenderer.on('gguf-inference-update', listener);
    return () => ipcRenderer.removeListener('gguf-inference-update', listener);
  },
  ggufList: () => ipcRenderer.invoke('gguf-list'),
  ggufSave: (profile: GgufProfile) => ipcRenderer.invoke('gguf-save', profile),
  ggufDelete: (id: string) => ipcRenderer.invoke('gguf-delete', id),
  ggufValidate: (profile: GgufProfile) => ipcRenderer.invoke('gguf-validate', profile),
  memorySample: () => ipcRenderer.invoke('memory-sample'),
  memoryCancel: () => ipcRenderer.send('memory-cancel'),
  ggufDiagnostics: (id: string) => ipcRenderer.invoke('gguf-diagnostics', id),
  ggufSetVision: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('gguf-set-vision', id, enabled),
  ggufSetMtp: (id: string, enabled: boolean) => ipcRenderer.invoke('gguf-set-mtp', id, enabled),
  ggufReloadProfile: (id: string, token: string) =>
    ipcRenderer.invoke('gguf-reload-profile', id, token),
  ggufCapabilities: (id: string) => ipcRenderer.invoke('gguf-capabilities', id),
  ggufRuntime: () => ipcRenderer.invoke('gguf-runtime'),
  ggufPlacement: (profile: GgufProfile) => ipcRenderer.invoke('gguf-placement', profile),
  ggufProbe: (executable: string) => ipcRenderer.invoke('gguf-probe', executable),
  ggufPrepare: (id: string) => ipcRenderer.invoke('gguf-prepare', id),
  ggufStart: (id: string) => ipcRenderer.invoke('gguf-start', id),
  ggufProtocolAudit: (enabled?: boolean) => ipcRenderer.invoke('gguf-protocol-audit', enabled),
  ggufState: () => ipcRenderer.invoke('gguf-state'),
  ggufOnState: (callback: (state: RuntimeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: RuntimeState) => callback(state);
    ipcRenderer.on('gguf-state', listener);
    return () => {
      ipcRenderer.removeListener('gguf-state', listener);
    };
  },
  ggufStop: () => ipcRenderer.invoke('gguf-stop'),
  ggufDiscoveryCatalog: (id: string) => ipcRenderer.invoke('gguf-discovery-catalog', id),
  ggufDiscoveryAcquire: () => ipcRenderer.invoke('gguf-discovery-acquire'),
  ggufDiscoveryRelease: (token: string) => ipcRenderer.invoke('gguf-discovery-release', token),
  ggufDiscoveryCancel: (token: string) => ipcRenderer.invoke('gguf-discovery-cancel', token),
  ggufDiscoveryRun: (id: string, token: string) =>
    ipcRenderer.invoke('gguf-discovery-run', id, token),
  ggufDiscoveryStatus: () => ipcRenderer.invoke('gguf-discovery-status'),
  ggufApplyContext: (id: string, context: number, kv: 'f16' | 'q8_0' | 'custom', token: string) =>
    ipcRenderer.invoke('gguf-apply-context', id, context, kv, token),
  ggufOnDiscoveryProgress: (callback: (state: GgufDiscoveryProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: GgufDiscoveryProgress) =>
      callback(state);
    ipcRenderer.on('gguf-discovery-progress', listener);
    return () => ipcRenderer.removeListener('gguf-discovery-progress', listener);
  },
  selectFileOrDirectory: (defaultPath?: string) =>
    ipcRenderer.invoke('select-file-or-directory', defaultPath),
  selectImportSessionFile: () => ipcRenderer.invoke('select-import-session-file'),
  getBinaryPath: (binaryName: string) => ipcRenderer.invoke('get-binary-path', binaryName),
  selectRecipeFile: () => ipcRenderer.invoke('select-recipe-file'),
  readGoosehints: () => ipcRenderer.invoke('read-goosehints'),
  writeGoosehints: (content: string) => ipcRenderer.invoke('write-goosehints', content),
  writeFile: (filePath: string, content: string) =>
    ipcRenderer.invoke('write-file', filePath, content),
  ensureDirectory: (dirPath: string) => ipcRenderer.invoke('ensure-directory', dirPath),
  listFiles: (dirPath: string, extension?: string) =>
    ipcRenderer.invoke('list-files', dirPath, extension),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  readClipboardText: () => clipboard.readText(),
  getAllowedExtensions: () => ipcRenderer.invoke('get-allowed-extensions'),
  setMenuBarIcon: (show: boolean) => ipcRenderer.invoke('set-menu-bar-icon', show),
  getMenuBarIconState: () => ipcRenderer.invoke('get-menu-bar-icon-state'),
  setDockIcon: (show: boolean) => ipcRenderer.invoke('set-dock-icon', show),
  getDockIconState: () => ipcRenderer.invoke('get-dock-icon-state'),
  getSetting: async <K extends SettingKey>(key: K): Promise<Settings[K]> => {
    try {
      // Check for localStorage value first (lazy migration)
      const localStorageKey = localStorageKeyMap[key];
      if (localStorageKey) {
        const rawValue = localStorage.getItem(localStorageKey);
        if (rawValue !== null) {
          const parsed = parseLocalStorageValue(key, rawValue);
          if (parsed !== null) {
            return parsed;
          }
        }
      }
      return await ipcRenderer.invoke('get-setting', key);
    } catch (error) {
      console.error(`Failed to get setting '${key}', using default`, error);
      return defaultSettings[key];
    }
  },
  setSetting: async <K extends SettingKey>(key: K, value: Settings[K]): Promise<void> => {
    // Clear any localStorage version when writing
    const localStorageKey = localStorageKeyMap[key];
    if (localStorageKey) {
      localStorage.removeItem(localStorageKey);
    }
    return ipcRenderer.invoke('set-setting', key, value);
  },
  getSecretKey: () => ipcRenderer.invoke('get-secret-key'),
  getAcpUrl: () => ipcRenderer.invoke('get-acp-url'),
  lanShareStatus: () => ipcRenderer.invoke('lan-share-status'),
  lanShareStart: (workingDir: string) => ipcRenderer.invoke('lan-share-start', workingDir),
  lanShareStop: () => ipcRenderer.invoke('lan-share-stop'),
  lanConnect: (input) => ipcRenderer.invoke('lan-connect', input),
  windowsHostToolsConfig: () => ipcRenderer.invoke('windows-host-tools-config'),
  remoteSessionArchiveSave: (record) => ipcRenderer.invoke('remote-session-archive-save', record),
  remoteSessionArchiveGet: (sessionId: string) =>
    ipcRenderer.invoke('remote-session-archive-get', sessionId),
  remoteSessionArchiveList: () => ipcRenderer.invoke('remote-session-archive-list'),
  remoteSessionArchiveDelete: (sessionId: string) =>
    ipcRenderer.invoke('remote-session-archive-delete', sessionId),
  remoteSessionArchiveSaveSync: (record) =>
    ipcRenderer.sendSync('remote-session-archive-save-sync', record),
  gooseSecureProfileSwitch: (profileId: string) =>
    ipcRenderer.invoke('goose-secure-profile-switch', profileId),
  setWakelock: (enable: boolean) => ipcRenderer.invoke('set-wakelock', enable),
  getWakelockState: () => ipcRenderer.invoke('get-wakelock-state'),
  setSpellcheck: (enable: boolean) => ipcRenderer.invoke('set-spellcheck', enable),
  getSpellcheckState: () => ipcRenderer.invoke('get-spellcheck-state'),
  openNotificationsSettings: () => ipcRenderer.invoke('open-notifications-settings'),
  isAnyWindowFocused: () => ipcRenderer.invoke('is-any-window-focused'),
  getIsFullScreen: () => ipcRenderer.invoke('get-is-fullscreen'),
  onMouseBackButtonClicked: (callback: () => void) => {
    // Wrapper that ignores the event parameter.
    const wrappedCallback = (_event: Electron.IpcRendererEvent) => callback();
    ipcRenderer.on('mouse-back-button-clicked', wrappedCallback);
    return wrappedCallback;
  },
  offMouseBackButtonClicked: (callback: () => void) => {
    ipcRenderer.removeListener('mouse-back-button-clicked', callback);
  },
  on: (
    channel: string,
    callback: (event: Electron.IpcRendererEvent, ...args: unknown[]) => void
  ) => {
    ipcRenderer.on(channel, callback);
  },
  off: (
    channel: string,
    callback: (event: Electron.IpcRendererEvent, ...args: unknown[]) => void
  ) => {
    ipcRenderer.off(channel, callback);
  },
  emit: (channel: string, ...args: unknown[]) => {
    ipcRenderer.emit(channel, ...args);
  },
  broadcastThemeChange: (themeData: {
    mode: string;
    useSystemTheme: boolean;
    theme: string;
    tokensUpdated?: boolean;
  }) => {
    ipcRenderer.send('broadcast-theme-change', themeData);
  },
  openExternal: (url: string): Promise<OpenExternalUrlResult> => {
    return ipcRenderer.invoke('open-external', url);
  },
  getVersion: (): string => {
    return config.GOOSE_VERSION || ipcRenderer.sendSync('get-app-version') || '';
  },
  checkForUpdates: (): Promise<{ updateInfo: unknown; error: string | null }> => {
    return ipcRenderer.invoke('check-for-updates');
  },
  downloadUpdate: (): Promise<{ success: boolean; error: string | null }> => {
    return ipcRenderer.invoke('download-update');
  },
  installUpdate: (): Promise<{ success: boolean; error: string | null }> => {
    return ipcRenderer.invoke('install-update');
  },
  restartApp: (): void => {
    ipcRenderer.send('restart-app');
  },
  onUpdaterEvent: (callback: (event: UpdaterEvent) => void): void => {
    ipcRenderer.on('updater-event', (_event, data) => callback(data));
  },
  getUpdateState: (): Promise<{ updateAvailable: boolean; latestVersion?: string } | null> => {
    return ipcRenderer.invoke('get-update-state');
  },
  isUsingGitHubFallback: (): Promise<boolean> => {
    return ipcRenderer.invoke('is-using-github-fallback');
  },
  getAutoDownloadDisabled: (): Promise<boolean> => {
    return ipcRenderer.invoke('get-auto-download-disabled');
  },
  closeWindow: () => ipcRenderer.send('close-window'),
  hasAcceptedRecipeBefore: (recipe: Recipe) =>
    ipcRenderer.invoke('has-accepted-recipe-before', recipe),
  recordRecipeHash: (recipe: Recipe) => ipcRenderer.invoke('record-recipe-hash', recipe),
  openDirectoryInExplorer: (directoryPath: string) =>
    ipcRenderer.invoke('open-directory-in-explorer', directoryPath),
  launchApp: (app: GooseApp) => ipcRenderer.invoke('launch-app', app),
  refreshApp: (app: GooseApp) => ipcRenderer.invoke('refresh-app', app),
  closeApp: (appName: string) => ipcRenderer.invoke('close-app', appName),
  addRecentDir: (dir: string) => ipcRenderer.invoke('add-recent-dir', dir),
  listRecentDirs: () => ipcRenderer.invoke('list-recent-dirs'),
  listGitWorktreeDirs: (dir: string) => ipcRenderer.invoke('list-git-worktree-dirs', dir),
  getGitBranchInfo: (dir: string) => ipcRenderer.invoke('get-git-branch-info', dir),
  listGitBranches: (dir: string) => ipcRenderer.invoke('list-git-branches', dir),
  switchGitBranch: (dir: string, branch: string) =>
    ipcRenderer.invoke('switch-git-branch', dir, branch),
  liveBrowserSourceRevision: (callback) => {
    const listener = (_event: unknown, value: { requestId: string; conversationId: string }) =>
      callback(value);
    ipcRenderer.on('live-browser:source-revision', listener);
    return () => {
      ipcRenderer.removeListener('live-browser:source-revision', listener);
    };
  },
  liveBrowserSourceRevisionResult: (requestId, result) =>
    ipcRenderer.send('live-browser:source-revision-result', requestId, result),
  liveBrowserStart: (options) => ipcRenderer.invoke('live-browser:start', options),
  liveBrowserStatus: () => ipcRenderer.invoke('live-browser:status'),
  liveBrowserStop: () => ipcRenderer.invoke('live-browser:stop'),
  liveBrowserTestWindow: (width, height) =>
    ipcRenderer.invoke('live-browser:test-window', width, height),
  liveBrowserNativeTest: (id, method, params) =>
    ipcRenderer.invoke('live-browser:test', id, method, params),
  liveBrowserAdopt: (from, to) => ipcRenderer.invoke('live-browser:adopt', from, to),
  liveBrowserWorkspaceRead: (id) => ipcRenderer.invoke('live-browser:workspace-read', id),
  liveBrowserWorkspace: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      value: { conversationId: string; viewport: { width: number; height: number }; zoom: number }
    ) => callback(value);
    ipcRenderer.on('live-browser:workspace', listener);
    return () => {
      ipcRenderer.removeListener('live-browser:workspace', listener);
    };
  },
  liveBrowserPan: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      value: { conversationId: string; pan: { x: number; y: number } }
    ) => callback(value);
    ipcRenderer.on('live-browser:pan', listener);
    return () => {
      ipcRenderer.removeListener('live-browser:pan', listener);
    };
  },
  liveBrowserChoice: (choice) => ipcRenderer.invoke('live-browser:choice', choice),
  liveBrowserRegister: (id) => ipcRenderer.invoke('live-browser:register', id),
  liveBrowserView: (id, bounds, settings) =>
    ipcRenderer.invoke('live-browser:view', id, bounds, settings),
};

function getAppLocale(): unknown {
  try {
    return ipcRenderer.sendSync('get-app-locale') ?? config.GOOSE_LOCALE;
  } catch {
    return config.GOOSE_LOCALE;
  }
}

const appConfigAPI: AppConfigAPI = {
  get: (key: string) => (key === 'GOOSE_LOCALE' ? getAppLocale() : config[key]),
  getAll: () => ({ ...config, GOOSE_LOCALE: getAppLocale() }),
};

// Expose the APIs
contextBridge.exposeInMainWorld('electron', electronAPI);
contextBridge.exposeInMainWorld('appConfig', appConfigAPI);

// Type declaration for TypeScript
declare global {
  interface Window {
    electron: ElectronAPI;
    appConfig: AppConfigAPI;
  }
}
