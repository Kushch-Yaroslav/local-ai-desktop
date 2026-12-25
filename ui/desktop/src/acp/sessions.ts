// Modified for Local AI Desktop: restore managed GGUF configuration on session operations.
import {
  getSessionConfiguration,
  getSessionModeRevision,
  rememberSessionConfiguration,
} from './sessionConfiguration';
import {
  methods,
  type ForkSessionRequest,
  type ListSessionsRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type SessionInfo,
} from '@agentclientprotocol/sdk';
import type { GooseExtension, SessionExportFormat } from '@aaif/goose-acp-client';
import { getAcpClient } from './acpConnection';
import { prepareHostBrowserBinding, restoredBrowserServers } from './hostBrowserBinding';
import { isWindowsHostToolsSession, lanSessionMcpServers } from './lanSessionTools';
import type { ExtensionLoadResult } from '../types/extensions';
import type { Session } from '../types/session';
import type { Recipe } from '../recipe';
import { getTextAndImageContent, type Message } from '../types/message';
import {
  isExternalBackendWindow,
  isRemoteArchiveOnlyWindow,
  listRemoteSessionArchives,
} from '../remoteSessionArchive';

interface GooseSessionInfoMeta {
  messageCount?: number;
  createdAt?: string;
  lastMessageAt?: string;
  archivedAt?: string;
  projectId?: string;
  browserProjectRoot?: string;
  providerId?: string;
  modelId?: string;
  gooseMode?: Session['goose_mode'];
  sessionType?: Session['session_type'];
  parentSessionId?: string;
  userSetName?: boolean;
  hasRecipe?: boolean;
  lastMessageSnippet?: string;
}

export interface SessionListItem {
  id: string;
  name: string;
  workingDir: string;
  updatedAt: string;
  messageCount: number;
  lastMessageAt?: string;
  createdAt: string;
  archivedAt?: string;
  projectId?: string;
  providerId?: string;
  modelId?: string;
  userSetName?: boolean;
  hasRecipe?: boolean;
  sessionType?: Session['session_type'];
  parentSessionId?: string;
}

export interface SessionListPage {
  sessions: SessionListItem[];
  nextCursor: string | null;
}

export interface LoadSessionMeta {
  browserProjectRoot?: string;
  recipe?: Recipe | null;
  userRecipeValues?: Record<string, string> | null;
  extensionResults?: ExtensionLoadResult[] | null;
  workingDir?: string;
}

export interface AcpLoadSessionResult {
  sessionInfo: SessionInfo;
  response: LoadSessionResponse;
  meta: LoadSessionMeta;
}

const inFlightSessionLoads = new Map<string, Promise<AcpLoadSessionResult>>();

function parseSessionResponseMeta(rawMeta: unknown): LoadSessionMeta {
  const meta = (rawMeta ?? {}) as LoadSessionMeta;
  return {
    browserProjectRoot:
      typeof meta.browserProjectRoot === 'string' ? meta.browserProjectRoot : undefined,
    recipe: meta.recipe,
    userRecipeValues: meta.userRecipeValues,
    extensionResults: meta.extensionResults,
    workingDir: typeof meta.workingDir === 'string' ? meta.workingDir : undefined,
  };
}

export function parseLoadMeta(response: LoadSessionResponse): LoadSessionMeta {
  return parseSessionResponseMeta(response._meta);
}

function sessionInfoMeta(s: SessionInfo): GooseSessionInfoMeta {
  return (s._meta ?? {}) as GooseSessionInfoMeta;
}

export function sessionInfoToSession(s: SessionInfo, loadMeta: LoadSessionMeta = {}): Session {
  const meta = sessionInfoMeta(s);
  const createdAt = meta.createdAt ?? s.updatedAt ?? '';
  const updatedAt = s.updatedAt ?? createdAt;
  const modelConfig: Session['model_config'] = meta.modelId
    ? {
        model_name: meta.modelId,
        toolshim: false,
      }
    : null;

  return {
    id: String(s.sessionId),
    name: s.title ?? '',
    working_dir: loadMeta.workingDir ?? s.cwd,
    created_at: createdAt,
    updated_at: updatedAt,
    last_message_at: meta.lastMessageAt,
    message_count: meta.messageCount ?? 0,
    extension_data: {},
    goose_mode: getSessionConfiguration(String(s.sessionId))?.mode ?? meta.gooseMode,
    archived_at: meta.archivedAt,
    project_id: meta.projectId,
    browser_project_root: loadMeta.browserProjectRoot ?? meta.browserProjectRoot,
    provider_name: meta.providerId,
    model_config: modelConfig,
    session_type: meta.sessionType,
    recipe: loadMeta.recipe as Session['recipe'],
    user_recipe_values: loadMeta.userRecipeValues,
    user_set_name: meta.userSetName,
    last_message_snippet: meta.lastMessageSnippet,
  };
}

function sessionInfoToListItem(s: SessionInfo): SessionListItem {
  const meta = sessionInfoMeta(s);
  return {
    id: String(s.sessionId),
    name: s.title ?? '',
    workingDir: s.cwd,
    updatedAt: s.updatedAt ?? '',
    messageCount: meta.messageCount ?? 0,
    lastMessageAt: meta.lastMessageAt,
    createdAt: meta.createdAt ?? s.updatedAt ?? '',
    archivedAt: meta.archivedAt,
    projectId: meta.projectId,
    providerId: meta.providerId,
    modelId: meta.modelId,
    userSetName: meta.userSetName,
    hasRecipe: meta.hasRecipe,
    sessionType: meta.sessionType,
    parentSessionId: meta.parentSessionId,
  };
}

export interface SessionListFilter {
  keyword?: string;
  includeAcp: boolean;
}

const SESSION_LIST_TYPES = ['user', 'scheduled'] as const;
const SESSION_LIST_TYPES_WITH_ACP = [...SESSION_LIST_TYPES, 'acp'] as const;

export async function acpListSessions(
  cursor?: string | null,
  filter: SessionListFilter = { includeAcp: false }
): Promise<SessionListPage> {
  if (isExternalBackendWindow() || isRemoteArchiveOnlyWindow()) {
    const [remoteSessions, archives] = await Promise.all([
      listAllRemoteSessions(filter),
      listRemoteSessionArchives(),
    ]);
    const sessionsById = new Map(remoteSessions.map((session) => [session.id, session]));
    for (const archive of archives) {
      const session = archive.session;
      const remoteItem: SessionListItem = {
        id: archive.sessionId,
        name: session.name,
        workingDir: session.working_dir,
        updatedAt: session.updated_at,
        messageCount: session.message_count || archive.messages.length,
        lastMessageAt: session.last_message_at ?? undefined,
        createdAt: session.created_at,
        archivedAt: session.archived_at ?? undefined,
        projectId: session.project_id ?? undefined,
        providerId: session.provider_name ?? undefined,
        modelId: session.model_config?.model_name,
        userSetName: session.user_set_name,
        hasRecipe: Boolean(session.recipe),
        sessionType: session.session_type,
      };
      const existing = sessionsById.get(remoteItem.id);
      sessionsById.set(
        remoteItem.id,
        existing
          ? {
              ...remoteItem,
              ...existing,
              name: remoteItem.name || existing.name,
              workingDir: remoteItem.workingDir || existing.workingDir,
              messageCount: Math.max(remoteItem.messageCount, existing.messageCount),
            }
          : remoteItem
      );
    }

    const keyword = filter.keyword?.trim().toLowerCase();
    const sessions = [...sessionsById.values()]
      .filter((session) => {
        if (!keyword) return true;
        return [session.name, session.workingDir, session.lastMessageAt]
          .filter(Boolean)
          .some((value) => value!.toLowerCase().includes(keyword));
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    const cursorPage = cursor?.startsWith('remote-archive:')
      ? Number.parseInt(cursor.slice('remote-archive:'.length), 10) || 0
      : 0;
    const pageSize = 50;
    const start = cursorPage * pageSize;
    const page = sessions.slice(start, start + pageSize);
    return {
      sessions: page,
      nextCursor: start + pageSize < sessions.length ? `remote-archive:${cursorPage + 1}` : null,
    };
  }

  const client = await getAcpClient();
  const request: ListSessionsRequest = {};
  if (cursor) {
    request.cursor = cursor;
  }
  const meta: Record<string, unknown> = {
    types: filter.includeAcp ? SESSION_LIST_TYPES_WITH_ACP : SESSION_LIST_TYPES,
  };
  const keyword = filter.keyword?.trim();
  if (keyword) {
    meta.query = keyword;
  }
  request._meta = meta;
  const response = await client.connection.agent.request(methods.agent.session.list, request);
  return {
    sessions: response.sessions.map(sessionInfoToListItem),
    nextCursor: response.nextCursor ?? null,
  };
}

async function listAllRemoteSessions(filter: SessionListFilter): Promise<SessionListItem[]> {
  const sessions: SessionListItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await listRemoteSessionsPage(cursor, filter);
    sessions.push(...page.sessions);
    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor)) {
      throw new Error('The session list returned a repeated pagination cursor.');
    }
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return sessions;
}

async function listRemoteSessionsPage(
  cursor: string | null,
  filter: SessionListFilter
): Promise<SessionListPage> {
  const client = await getAcpClient();
  const request: ListSessionsRequest = {};
  if (cursor) request.cursor = cursor;
  const meta: Record<string, unknown> = {
    types: filter.includeAcp ? SESSION_LIST_TYPES_WITH_ACP : SESSION_LIST_TYPES,
  };
  const keyword = filter.keyword?.trim();
  if (keyword) meta.query = keyword;
  request._meta = meta;
  const response = await client.connection.agent.request(methods.agent.session.list, request);
  return {
    sessions: response.sessions.map(sessionInfoToListItem),
    nextCursor: response.nextCursor ?? null,
  };
}

export async function acpListAllSessions(
  filter: SessionListFilter = { includeAcp: false }
): Promise<SessionListItem[]> {
  const sessions: SessionListItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  do {
    const page = await acpListSessions(cursor, filter);
    sessions.push(...page.sessions);
    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor)) {
      throw new Error('The session list returned a repeated pagination cursor.');
    }
    if (cursor) seenCursors.add(cursor);
  } while (cursor);

  return sessions;
}

export async function acpListRecentSessions(maxSessions: number): Promise<SessionListItem[]> {
  if (maxSessions <= 0) {
    return [];
  }

  const client = await getAcpClient();
  const response = await client.connection.agent.request(methods.agent.session.list, {
    _meta: { types: SESSION_LIST_TYPES },
  });
  return response.sessions.slice(0, maxSessions).map(sessionInfoToListItem);
}

export async function acpGetSessionListItem(sessionId: string): Promise<SessionListItem> {
  const client = await getAcpClient();
  const response = await client.goose.sessionInfo_unstable({ sessionId });
  return sessionInfoToListItem(response.session);
}

export async function acpLoadSession(sessionId: string): Promise<AcpLoadSessionResult> {
  const pendingLoad = inFlightSessionLoads.get(sessionId);
  if (pendingLoad) {
    return pendingLoad;
  }

  const loadPromise = loadAcpSession(sessionId);
  inFlightSessionLoads.set(sessionId, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (inFlightSessionLoads.get(sessionId) === loadPromise) {
      inFlightSessionLoads.delete(sessionId);
    }
  }
}

export function isAcpSessionLoadInFlight(sessionId: string): boolean {
  return inFlightSessionLoads.has(sessionId);
}

async function loadAcpSession(sessionId: string): Promise<AcpLoadSessionResult> {
  const client = await getAcpClient();
  const mcpServers = await lanSessionMcpServers();
  const modeRevision = getSessionModeRevision(sessionId);
  const initialSessionInfoResponse = await client.goose.sessionInfo_unstable({ sessionId });
  const initialSessionInfo = initialSessionInfoResponse.session;
  if (!isExternalBackendWindow() && !isRemoteArchiveOnlyWindow()) {
    mcpServers.push(...(await restoredBrowserServers(sessionId)));
  }
  const response = await client.connection.agent.request(methods.agent.session.load, {
    sessionId,
    cwd: initialSessionInfo.cwd,
    ...(!isExternalBackendWindow() && { _meta: { knowledgeGraph: 'local' } }),
    mcpServers,
  });
  rememberSessionConfiguration(sessionId, response, modeRevision);
  // Loading can populate missing provider/model metadata.
  const sessionInfoResponse = await client.goose.sessionInfo_unstable({ sessionId });

  return {
    sessionInfo: sessionInfoResponse.session,
    response,
    meta: parseLoadMeta(response),
  };
}

export interface AcpNewSessionResult {
  sessionId: string;
  sessionInfo: SessionInfo;
  meta: LoadSessionMeta;
}

export interface AcpRecipeOptions {
  recipeId?: string;
  recipeDeeplink?: string;
  recipeParameterScopeId?: string;
}

export interface AcpRestoreOptions {
  sessionId: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
}

/**
 * `gooseExtensions` is three-valued: `undefined` leaves the key out so the backend
 * uses the configured set, while `[]` asks for a session with no extensions. The
 * backend already distinguishes the two, so the client has to as well.
 */
export async function acpNewSession(
  cwd: string,
  gooseExtensions: GooseExtension[] | undefined,
  recipe?: AcpRecipeOptions,
  restore?: AcpRestoreOptions
): Promise<AcpNewSessionResult> {
  const windowsHostTools = isWindowsHostToolsSession();
  gooseExtensions = windowsHostTools ? [] : await prepareHostBrowserBinding(gooseExtensions);
  const client = await getAcpClient();
  const meta: Record<string, unknown> = { client: 'goose-desktop' };
  // Modified for Local AI Desktop: keep durable graphs off temporary LAN servers.
  if (!isExternalBackendWindow()) meta.knowledgeGraph = 'local';
  if (windowsHostTools) meta.windowsHostTools = true;
  if (gooseExtensions !== undefined) {
    meta.enabledExtensions = gooseExtensions;
  }
  if (!windowsHostTools && recipe?.recipeId) {
    meta.recipeId = recipe.recipeId;
  } else if (!windowsHostTools && recipe?.recipeDeeplink) {
    meta.recipeDeeplink = recipe.recipeDeeplink;
  }
  if (!windowsHostTools && recipe?.recipeParameterScopeId) {
    meta.recipeParameterScopeId = recipe.recipeParameterScopeId;
  }
  if (restore) {
    meta.restoreSessionId = restore.sessionId;
    meta.restoreHistory = restore.history;
  }
  const request: NewSessionRequest = {
    cwd,
    mcpServers: await lanSessionMcpServers(),
    _meta: meta,
  };
  const response = await client.connection.agent.request(methods.agent.session.new, request);
  const sessionId = String(response.sessionId);
  if (restore && sessionId !== restore.sessionId) {
    throw new Error('The remote backend did not restore the client session ID.');
  }
  rememberSessionConfiguration(sessionId, response);
  const sessionInfoResponse = await client.goose.sessionInfo_unstable({ sessionId });

  return {
    sessionId,
    sessionInfo: sessionInfoResponse.session,
    meta: parseSessionResponseMeta(response._meta),
  };
}

export function remoteHistoryForRestore(messages: Message[]): AcpRestoreOptions['history'] {
  let totalBytes = 0;
  const utf8Size = (value: string) => new TextEncoder().encode(value).length;
  const history = messages
    .filter(
      (message) =>
        (message.role === 'user' || message.role === 'assistant') &&
        message.metadata.agentVisible !== false
    )
    .slice(-500)
    .map((message) => {
      const { textContent, imagePaths } = getTextAndImageContent(message);
      const text = [
        textContent,
        ...message.content.flatMap((content) => {
          if (content.type === 'toolRequest') {
            return [`[Tool call: ${content.toolCall.name ?? 'tool'}]`];
          }
          if (content.type === 'toolResponse') {
            const result = JSON.stringify(content.toolResult);
            return result ? [`[Tool result: ${result.slice(0, 12000)}]`] : [];
          }
          return [];
        }),
        ...(imagePaths.length
          ? [`[${imagePaths.length} prior image attachment(s) are on the client]`]
          : []),
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 64 * 1024);
      totalBytes += utf8Size(text);
      return { role: message.role, text };
    })
    .filter((message) => message.text.length > 0);

  while (totalBytes > 4 * 1024 * 1024 && history.length > 1) {
    const removed = history.shift();
    totalBytes -= utf8Size(removed?.text ?? '');
  }
  return history;
}

export async function acpDeleteSession(sessionId: string): Promise<void> {
  const client = await getAcpClient();
  try {
    await client.connection.agent.request(methods.agent.session.delete, { sessionId });
  } catch (error) {
    if (!isSessionNotFoundError(error)) throw error;
  }
  if (isExternalBackendWindow() || isRemoteArchiveOnlyWindow()) {
    await window.electron.remoteSessionArchiveDelete(sessionId);
  }
}

export interface AcpSessionDeletionPlan {
  sessionIds: string[];
  activeSessionIds: string[];
}

export class ActiveSessionDeletionError extends Error {
  constructor() {
    super(
      'A chat or one of its subagent sessions is still active. Stop generation before deleting it.'
    );
    this.name = 'ActiveSessionDeletionError';
  }
}

export function isSessionNotFoundError(error: unknown): boolean {
  const candidate = error as { message?: unknown; data?: unknown };
  const message = [candidate?.message, candidate?.data, error]
    .map((value) => {
      if (typeof value === 'string') return value;
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        return String(value);
      }
    })
    .join(' ');
  return /(?:session|resource) not found/i.test(message);
}

function metadataObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Resolve the persisted subagent tree through Goose session/info. The eventual delete
 * still goes through ACP session/delete; Goose removes the same tree transactionally.
 */
export async function acpGetSessionDeletionPlan(
  rootSessionId: string
): Promise<AcpSessionDeletionPlan> {
  const client = await getAcpClient();
  const sessionIds: string[] = [];
  const activeSessionIds: string[] = [];
  const visited = new Set<string>();

  const visit = async (sessionId: string): Promise<void> => {
    if (!sessionId || visited.has(sessionId)) return;
    visited.add(sessionId);

    let session: SessionInfo;
    try {
      ({ session } = await client.goose.sessionInfo_unstable({ sessionId }));
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        // Preserve the ID for stale UI/cache cleanup. The idempotent delete handles races.
        sessionIds.push(sessionId);
        return;
      }
      throw error;
    }

    sessionIds.push(sessionId);
    const meta = metadataObject(session._meta);
    const gooseMeta = metadataObject(meta.goose);
    const subagentMeta = metadataObject(meta.subagent);
    const active =
      gooseMeta.active === true ||
      (typeof gooseMeta.activeRunId === 'string' && gooseMeta.activeRunId.length > 0) ||
      ['waiting', 'running', 'compacting'].includes(String(subagentMeta.status));
    if (active) activeSessionIds.push(sessionId);

    const children = Array.isArray(meta.children) ? meta.children : [];
    for (const child of children) {
      const childId = metadataObject(child).sessionId;
      if (typeof childId === 'string' && childId.length > 0) await visit(childId);
    }
  };

  await visit(rootSessionId);
  return { sessionIds, activeSessionIds };
}

export async function acpDeleteSessionTree(rootSessionId: string): Promise<string[]> {
  const plan = await acpGetSessionDeletionPlan(rootSessionId);
  if (plan.activeSessionIds.length > 0) throw new ActiveSessionDeletionError();
  await acpDeleteSession(rootSessionId);
  return plan.sessionIds;
}

export async function acpCloseSession(sessionId: string): Promise<void> {
  const client = await getAcpClient();
  await client.connection.agent.request(methods.agent.session.close, { sessionId });
}

export async function acpRenameSession(sessionId: string, title: string): Promise<void> {
  const client = await getAcpClient();
  await client.goose.sessionRename_unstable({ sessionId, title });
}

export async function acpUpdateWorkingDir(sessionId: string, workingDir: string): Promise<void> {
  const client = await getAcpClient();
  await client.goose.sessionWorkingDirUpdate_unstable({ sessionId, workingDir });
}

export async function acpTruncateSessionConversation(
  sessionId: string,
  truncateFrom: number
): Promise<void> {
  const client = await getAcpClient();
  await client.goose.sessionConversationTruncate_unstable({ sessionId, truncateFrom });
}

export async function acpForkSession(
  sessionId: string,
  conversationBefore?: number
): Promise<string> {
  const client = await getAcpClient();
  const sessionInfo = await client.goose.sessionInfo_unstable({ sessionId });
  const { cwd } = sessionInfo.session;
  const request: ForkSessionRequest = { sessionId, cwd };
  if (conversationBefore !== undefined) {
    request._meta = { conversationBefore };
  }
  const response = await client.connection.agent.request(methods.agent.session.fork, request);
  return String(response.sessionId);
}

export async function acpExportSession(
  sessionId: string,
  format: SessionExportFormat = 'json'
): Promise<string> {
  const client = await getAcpClient();
  const response = await client.goose.sessionExport_unstable({ sessionId, format });
  return response.data;
}

export async function acpImportSession(input: string): Promise<void> {
  const client = await getAcpClient();
  await client.goose.sessionImport_unstable({ input });
}
