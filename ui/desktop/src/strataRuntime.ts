// Local AI Desktop: launch a STRATA model behind the managed OpenAI gateway.
import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { getHardwareStats } from './contextDiscovery/contextHardware';
import type { GgufProfile } from './ggufTypes';

const windows = process.platform === 'win32';
const windowsRuntime = path.join(process.resourcesPath ?? '.', 'strata');
export const bundledStrataConfig = windows
  ? path.join(windowsRuntime, 'qwen4-q6.json')
  : undefined;
export const bundledStrataId = 'strata-windows-qwen4-q6';
const engineRoot = process.env.LOCAL_AI_DESKTOP_STRATA_ROOT ??
  path.join(homedir(), '.local', 'share', 'strata');
export const strataPython = windows ? path.join(windowsRuntime, 'control/python/python.exe')
  : path.join(engineRoot, 'runtime/venv/bin/python');
const cli = windows ? path.join(windowsRuntime, 'control/strata.py')
  : path.join(engineRoot, 'terminal/strata.py');
const engine = windows ? path.join(windowsRuntime, 'engine/strata.exe')
  : path.join(engineRoot, 'runtime/engine/strata');
const visionEngine = windows ? path.join(windowsRuntime, 'engine/strata-vision.exe')
  : path.join(engineRoot, 'runtime/engine/strata-vision');
export const strataContextLimit = 1_048_576;

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

export async function readStrataConfig(file: string) {
  if (!path.isAbsolute(file) || !file.toLowerCase().endsWith('.json'))
    throw new Error('Choose an absolute path to a STRATA serve JSON profile.');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid STRATA profile file.');
  const portable = windows && path.normalize(file) === bundledStrataConfig;
  const disk = path.parse(process.execPath).root;
  const config = JSON.parse(await fs.readFile(file, 'utf8'), (_key, value) =>
    portable && typeof value === 'string' && value.startsWith('$DISK/')
      ? path.join(disk, value.slice(6))
      : value
  );
  if (!Array.isArray(config.args) || !config.args.every((arg: unknown) => typeof arg === 'string') ||
      typeof config.model_name !== 'string' || !config.model_name.trim() ||
      typeof config.tokenizer !== 'string' || !path.isAbsolute(config.tokenizer))
    throw new Error('STRATA profile needs args, model_name and an absolute tokenizer path.');
  const files = [config.tokenizer, flag(config.args, '--pack'), flag(config.args, '--native'),
    flag(config.args, '--native-dense-gguf'), flag(config.args, '--ple-gguf'),
    flag(config.args, '--expert-profile'), flag(config.args, '--mtp'), config.vision?.mmproj,
    config.vision?.model].filter((file): file is string => typeof file === 'string');
  if (!files.slice(1).length || files.some((file) => !path.isAbsolute(file)))
    throw new Error('STRATA model files must use absolute paths.');
  await Promise.all([fs.access(strataPython, 1), fs.access(cli, 4), fs.access(engine, 1), ...files.map((file) => fs.access(file, 4))]);
  return config;
}

export async function createStrataLaunch(profile: GgufProfile, port: number, key: string, root: string, logPath: string) {
  const source = await readStrataConfig(profile.model);
  const args: string[] = [...source.args];
  const remove = (name: string) => {
    for (let index = args.indexOf(name); index !== -1; index = args.indexOf(name))
      args.splice(index, 2);
  };
  const set = (name: string, value: string | number) => {
    remove(name);
    args.push(name, String(value));
  };
  const kv = profile.cacheK === 'f16' ? 'fp16' : 'int8';
  set('--max-context', profile.context);
  set('--kv', kv);
  remove('--kv-resident');
  if (windows && flag(args, '--ple-io') === 'direct') set('--ple-io', 'mmap');
  const grow = args.indexOf('--kv-grow');
  if (grow >= 0) args.splice(grow, 1);
  const hardware = await getHardwareStats();
  // Qwen4 reports ten QSA layers. Reserve GPU memory for weights, scratch,
  // and the expert cache before assigning the remaining budget to resident KV.
  const bytesPerCell = kv === 'fp16' ? 20_480 : 10_560;
  const runtimeReserve = Math.min(18 * 1024 ** 3, (hardware.vramTotalBytes ?? 0) * 0.8);
  const available = (hardware.vramAvailableBytes ?? 0) - runtimeReserve;
  const resident = Math.max(20_480, Math.floor(available / bytesPerCell / 1024) * 1024);
  if (profile.context > resident) {
    const hostAvailable = hardware.ramTotalBytes - hardware.ramUsedBytes;
    if (source._qwen4_split && hostAvailable < 34 * 1024 ** 3 + profile.context * bytesPerCell)
      throw new Error('Insufficient available RAM for the STRATA model and streamed KV cache.');
    set('--kv-resident', resident);
  }
  if (source._qwen4_split) {
    if (profile.context > 262_144) {
      set('--rope-scaling', 'yarn');
      set('--rope-scale', profile.context / 262_144);
    } else {
      remove('--rope-scaling');
      remove('--rope-scale');
    }
  }
  const vision = profile.visionEnabled !== false && source.vision?.mmproj
    ? { exe: visionEngine, mmproj: source.vision.mmproj, model: source.vision.model,
        gpu: false, max_tokens: source.vision.max_tokens, threads: source.vision.threads }
    : undefined;
  if (!vision) {
    const index = args.indexOf('--vision');
    if (index >= 0) args.splice(index, 1);
  }
  const directory = await fs.mkdtemp(path.join(root, 'strata-'));
  const configPath = path.join(directory, 'serve.json');
  try {
    await fs.writeFile(configPath, JSON.stringify({
      exe: engine, args, cwd: root, log: logPath + '.engine',
      tokenizer: source.tokenizer, model_name: source.model_name,
      arch: source.arch, shape_title: source.shape_title, _qwen4_split: source._qwen4_split === true,
      strict_model: true, host: '127.0.0.1', port, api_key: key, gpu: 0, gpus_asked: true,
      allowed_hosts: ['127.0.0.1', 'localhost'], drafting: source.drafting,
      effort: source.effort, thinking: source.thinking, reasoning_effort: source.reasoning_effort, vision,
    }), { mode: 0o600 });
    return {
      args: [cli, 'serve', '--config', configPath],
      cleanup: () => fs.rm(directory, { recursive: true, force: true }),
      model: source.model_name as string,
    };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
