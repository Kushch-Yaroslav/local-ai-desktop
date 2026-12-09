// Local AI Desktop: send managed GGUF controls to the connected Ubuntu host over ACP.
import { getAcpClient } from './acpConnection';
import type {
  GgufDiscoveryCatalog,
  GgufDiscoveryProgress,
  ProfileEntry,
  RuntimeState,
} from '../ggufTypes';
import type { ManagedDiscoveryResult } from '../managedGguf';
import { isExternalBackendWindow } from '../remoteSessionArchive';

async function requestHost<T>(action: string, fields: Record<string, unknown> = {}): Promise<T> {
  try {
    const client = await getAcpClient();
    const result = await client.connection.agent.request(
      '_local_ai/managed_gguf' as never,
      { action, ...fields } as never
    );
    return result as unknown as T;
  } catch (error) {
    const data = (error as { data?: unknown } | null)?.data;
    if (typeof data === 'string') throw new Error(data, { cause: error });
    if (data && typeof data === 'object' && 'message' in data && typeof data.message === 'string') {
      throw new Error(data.message, { cause: error });
    }
    throw error;
  }
}

export const remoteGgufProfiles = () => requestHost<ProfileEntry[]>('profiles');
export const remoteGgufState = () => requestHost<RuntimeState>('state');
export const remoteGgufCapabilities = (profileId: string) =>
  requestHost<Awaited<ReturnType<typeof window.electron.ggufCapabilities>>>('capabilities', {
    profileId,
  });
export const remoteGgufCatalog = (profileId: string) =>
  requestHost<GgufDiscoveryCatalog>('catalog', { profileId });
export const remoteGgufDiscoveryStatus = (token?: string) =>
  requestHost<GgufDiscoveryProgress>('status', token ? { token } : {});
export const remoteGgufDiscoveryAcquire = async () =>
  (await requestHost<{ token: string }>('acquire')).token;
export const remoteGgufDiscoveryRelease = (token: string) =>
  requestHost<{ released: boolean }>('release', { token });
export const remoteGgufDiscoveryCancel = (token: string) =>
  requestHost<{ cancelled: boolean }>('cancel', { token });
export const remoteGgufDiscoveryRun = (profileId: string, token: string) =>
  requestHost<ManagedDiscoveryResult>('discover', { profileId, token });
export const remoteGgufApplyContext = (
  profileId: string,
  context: number,
  kv: 'f16' | 'q8_0' | 'custom',
  token: string
) =>
  requestHost<{ applied: boolean; loaded: boolean; context: number; kv: string }>('apply', {
    profileId,
    context,
    kv,
    token,
  });

export const listManagedGgufProfiles = () =>
  isExternalBackendWindow() ? remoteGgufProfiles() : window.electron.ggufList();
export const getManagedGgufState = () =>
  isExternalBackendWindow() ? remoteGgufState() : window.electron.ggufState();
export const getManagedGgufCapabilities = (profileId: string) =>
  isExternalBackendWindow()
    ? remoteGgufCapabilities(profileId)
    : window.electron.ggufCapabilities(profileId);
export const getManagedGgufCatalog = (profileId: string) =>
  isExternalBackendWindow()
    ? remoteGgufCatalog(profileId)
    : window.electron.ggufDiscoveryCatalog(profileId);
export const acquireManagedGgufDiscovery = () =>
  isExternalBackendWindow() ? remoteGgufDiscoveryAcquire() : window.electron.ggufDiscoveryAcquire();
export const releaseManagedGgufDiscovery = (token: string) =>
  isExternalBackendWindow()
    ? remoteGgufDiscoveryRelease(token)
    : window.electron.ggufDiscoveryRelease(token);
export const cancelManagedGgufDiscovery = (token: string) =>
  isExternalBackendWindow()
    ? remoteGgufDiscoveryCancel(token)
    : window.electron.ggufDiscoveryCancel(token);
export const runManagedGgufDiscovery = (profileId: string, token: string) =>
  isExternalBackendWindow()
    ? remoteGgufDiscoveryRun(profileId, token)
    : window.electron.ggufDiscoveryRun(profileId, token);
export const applyManagedGgufContext = (
  profileId: string,
  context: number,
  kv: 'f16' | 'q8_0' | 'custom',
  token: string
) =>
  isExternalBackendWindow()
    ? remoteGgufApplyContext(profileId, context, kv, token)
    : window.electron.ggufApplyContext(profileId, context, kv, token);
export const refreshManagedGgufProgress = (token?: string) =>
  isExternalBackendWindow() ? remoteGgufDiscoveryStatus(token) : Promise.resolve(null);
