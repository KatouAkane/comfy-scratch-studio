import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildVerifiedEntrypointTrustRecord,
  buildVerifiedExtensionTrustRecord,
  buildVerifiedInterpreterTrustRecord,
  OFFICIAL_COMFY_RELEASE_SHA256,
  OFFICIAL_COMFY_RELEASE_VERSION,
  type AuthenticodeSignatureInfo,
  type ExecutionTrustContext,
  type ManagedInstallTrustRecord,
  type TrustRecordSourceKind,
  type VerifiedEntrypointTrustRecord,
  type VerifiedExtensionTrustRecord,
  type VerifiedInterpreterTrustRecord,
  upsertVerifiedEntrypointTrustRecord,
  upsertVerifiedExtensionTrustRecord,
  upsertVerifiedInterpreterTrustRecord,
} from '../../src/host/env-security.js';

/**
 * Builds a minimal, structurally valid Windows PE32+ executable or DLL buffer with a real
 * `.rdata` section and PE Import Directory listing `importDlls` (for deterministic W3-01 tests).
 */
export function buildSyntheticPeBinary(options: {
  readonly isDll?: boolean;
  readonly importDlls?: readonly string[];
  readonly utf16Markers?: readonly string[];
} = {}): Buffer {
  const isDll = options.isDll === true;
  const importDlls = options.importDlls ?? [];
  const utf16Markers = options.utf16Markers ?? [];

  const peOff = 0x80;
  const optSize = 240; // PE32+ optional header with 16 data directories
  const secOff = peOff + 24 + optSize;
  const rawRdataOff = 0x200;
  const rdataVa = 0x2000;

  // Layout inside `.rdata`:
  // [0..importTableSize): IMAGE_IMPORT_DESCRIPTOR[N + 1] (20 bytes each, last all-zero)
  // [importTableSize..]: NUL-terminated ASCII DLL names + UTF-16LE markers
  const descriptorCount = importDlls.length > 0 ? importDlls.length + 1 : 0;
  const descriptorBytes = descriptorCount * 20;
  const nameBuffers = importDlls.map((dll) => Buffer.from(`${dll}\0`, 'ascii'));
  const utf16Buffers = utf16Markers.map((s) => Buffer.from(`${s}\0`, 'utf16le'));

  let rdataPayloadSize = descriptorBytes;
  const nameOffsets: number[] = [];
  for (const nb of nameBuffers) {
    nameOffsets.push(rdataPayloadSize);
    rdataPayloadSize += nb.length;
  }
  if (rdataPayloadSize % 2 !== 0) rdataPayloadSize += 1;
  const utf16Offsets: number[] = [];
  for (const ub of utf16Buffers) {
    utf16Offsets.push(rdataPayloadSize);
    rdataPayloadSize += ub.length;
  }
  const rdataRawSize = Math.max(0x200, Math.ceil(rdataPayloadSize / 0x200) * 0x200);
  const totalSize = rawRdataOff + rdataRawSize;
  const buf = Buffer.alloc(totalSize);

  // DOS header
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(peOff, 0x3c);

  // PE signature + COFF header
  buf.write('PE\0\0', peOff, 'ascii');
  buf.writeUInt16LE(0x8664, peOff + 4); // AMD64
  buf.writeUInt16LE(1, peOff + 6); // 1 section (.rdata)
  buf.writeUInt16LE(optSize, peOff + 20);
  const characteristics = isDll ? 0x2002 : 0x0002; // IMAGE_FILE_EXECUTABLE_IMAGE | (IMAGE_FILE_DLL)
  buf.writeUInt16LE(characteristics, peOff + 22);

  // PE32+ Optional Header
  const optOff = peOff + 24;
  buf.writeUInt16LE(0x20b, optOff); // PE32+
  buf.writeUInt32LE(16, optOff + 108); // NumberOfRvaAndSizes
  if (importDlls.length > 0) {
    buf.writeUInt32LE(rdataVa, optOff + 112 + 8); // DataDirectory[1].VirtualAddress (Import Table)
    buf.writeUInt32LE(descriptorBytes, optOff + 112 + 12); // DataDirectory[1].Size
  }

  // Section Header: .rdata
  buf.write('.rdata\0\0', secOff, 'ascii');
  buf.writeUInt32LE(rdataRawSize, secOff + 8); // VirtualSize
  buf.writeUInt32LE(rdataVa, secOff + 12); // VirtualAddress
  buf.writeUInt32LE(rdataRawSize, secOff + 16); // SizeOfRawData
  buf.writeUInt32LE(rawRdataOff, secOff + 20); // PointerToRawData

  // Populate Import Directory + strings
  for (let i = 0; i < importDlls.length; i += 1) {
    const dOff = rawRdataOff + i * 20;
    buf.writeUInt32LE(rdataVa + nameOffsets[i]!, dOff + 12); // Name RVA
    buf.writeUInt32LE(rdataVa + descriptorBytes, dOff + 16); // FirstThunk non-zero
    nameBuffers[i]!.copy(buf, rawRdataOff + nameOffsets[i]!);
  }
  for (let i = 0; i < utf16Buffers.length; i += 1) {
    utf16Buffers[i]!.copy(buf, rawRdataOff + utf16Offsets[i]!);
  }

  return buf;
}

export function buildSyntheticPosixElfBinary(): Buffer {
  const buf = Buffer.alloc(256);
  buf[0] = 0x7f;
  buf[1] = 0x45; // E
  buf[2] = 0x4c; // L
  buf[3] = 0x46; // F
  return buf;
}

export interface MockTrustedComfyLayout {
  readonly packageRoot: string;
  readonly comfyCodeDir: string;
  readonly sharedDir: string;
  readonly pythonExecPath: string;
  readonly mainPyPath: string;
  readonly basePythonExecPath?: string;
  readonly dshHome?: string;
  readonly hostStateDir?: string;
  readonly trustRecord: VerifiedEntrypointTrustRecord;
  readonly interpreterTrustRecord: VerifiedInterpreterTrustRecord;
  readonly trustRecords: readonly ManagedInstallTrustRecord[];
  readonly trustContext: ExecutionTrustContext;
}

/**
 * Materializes an isolated DSH bundled Python runtime inside `dshHome` so bootstrap & venv tests
 * exercise the real unbypassed W3R-01 DSH host runtime trust anchor without touching host `%USERPROFILE%/.dsh`.
 */
export async function createIsolatedDshPythonRuntime(dshHome: string): Promise<{
  readonly dshHome: string;
  readonly basePythonDir: string;
  readonly basePythonExecPath: string;
  readonly venvLauncherTemplatePath: string;
  readonly pythonDllPath?: string;
}> {
  const root = path.resolve(dshHome);
  const basePythonDir = path.join(root, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'python');
  if (process.platform === 'win32') {
    await mkdir(path.join(basePythonDir, 'Lib', 'venv', 'scripts', 'nt'), { recursive: true });
    const basePythonExecPath = path.join(basePythonDir, 'python.exe');
    const pythonDllPath = path.join(basePythonDir, 'python312.dll');
    const venvLauncherTemplatePath = path.join(
      basePythonDir,
      'Lib',
      'venv',
      'scripts',
      'nt',
      'python.exe',
    );
    await writeFile(
      basePythonExecPath,
      buildSyntheticPeBinary({ importDlls: ['python312.dll', 'KERNEL32.dll'] }),
    );
    await writeFile(pythonDllPath, buildSyntheticPeBinary({ isDll: true }));
    await writeFile(path.join(basePythonDir, 'Lib', 'os.py'), '# stdlib os\n', 'utf8');
    await writeFile(
      venvLauncherTemplatePath,
      buildSyntheticPeBinary({
        importDlls: ['VERSION.dll', 'KERNEL32.dll'],
        utf16Markers: ['Python Software Foundation', 'pyvenv.cfg'],
      }),
    );
    return {
      dshHome: root,
      basePythonDir,
      basePythonExecPath,
      venvLauncherTemplatePath,
      pythonDllPath,
    };
  }
  const binDir = path.join(basePythonDir, 'bin');
  await mkdir(binDir, { recursive: true });
  await mkdir(path.join(basePythonDir, 'lib', 'python3.12'), { recursive: true });
  const basePythonExecPath = path.join(binDir, 'python3');
  await writeFile(basePythonExecPath, buildSyntheticPosixElfBinary());
  return {
    dshHome: root,
    basePythonDir: binDir,
    basePythonExecPath,
    venvLauncherTemplatePath: basePythonExecPath,
  };
}

/**
 * Materializes a complete local ComfyUI + CPython layout under `rootDir` AND establishes
 * an independent Host-private trust anchor (`trustRecord` + `trustContext`, optionally persisted
 * into `hostStateDir` outside the install tree) so ProcessManager / Host / CustomNodeManager tests
 * exercise the real unbypassed W3-01 / W3R-01 independent trust verification path.
 */
export async function createMockTrustedComfyLayout(
  rootDir: string,
  options?: {
    readonly codeDir?: string;
    readonly sharedDir?: string;
    readonly layoutKind?: 'akibanzu' | 'venv';
    readonly hostStateDir?: string;
    readonly dshHome?: string;
    readonly sourceKind?: TrustRecordSourceKind;
    readonly signWithPublisher?: string;
  },
): Promise<MockTrustedComfyLayout> {
  const packageRoot = path.resolve(rootDir);
  const comfyCodeDir = options?.codeDir
    ? path.resolve(options.codeDir)
    : path.join(packageRoot, 'ComfyUI');
  const sharedDir = options?.sharedDir
    ? path.resolve(options.sharedDir)
    : path.join(packageRoot, 'ComfyUI-Shared');

  await mkdir(path.join(comfyCodeDir, 'comfy'), { recursive: true });
  await mkdir(path.join(sharedDir, 'models', 'checkpoints'), { recursive: true });

  const mainPyPath = path.join(comfyCodeDir, 'main.py');
  await writeFile(
    mainPyPath,
    'import folder_paths\nimport server\nimport execution\nimport nodes\nfrom comfy import options\nprint("ComfyUI ready")\n',
    'utf8',
  );
  await writeFile(path.join(comfyCodeDir, 'folder_paths.py'), '# folder_paths\n', 'utf8');
  await writeFile(path.join(comfyCodeDir, 'server.py'), '# server\n', 'utf8');
  await writeFile(path.join(comfyCodeDir, 'execution.py'), '# execution\n', 'utf8');
  await writeFile(path.join(comfyCodeDir, 'nodes.py'), '# nodes\n', 'utf8');
  await writeFile(path.join(comfyCodeDir, 'comfy', '__init__.py'), '# comfy\n', 'utf8');

  let pythonExecPath: string;
  let basePythonExecPath: string | undefined;
  const signedPathShaMap = new Map<string, string>();
  const publisher = options?.signWithPublisher ?? 'Python Software Foundation';
  const recordSigned = (filePath: string, buf: Buffer) => {
    const norm = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    signedPathShaMap.set(norm, createHash('sha256').update(buf).digest('hex'));
  };

  if (process.platform === 'win32') {
    if (options?.layoutKind === 'venv') {
      const baseHome = options?.dshHome
        ? (await createIsolatedDshPythonRuntime(options.dshHome)).basePythonDir
        : path.join(packageRoot, 'python_base');
      const baseExeBuf = buildSyntheticPeBinary({ importDlls: ['python312.dll', 'KERNEL32.dll'] });
      const dllBuf = buildSyntheticPeBinary({ isDll: true });
      const launcherBuf = buildSyntheticPeBinary({
        importDlls: ['VERSION.dll', 'KERNEL32.dll'],
        utf16Markers: ['Python Software Foundation', 'pyvenv.cfg'],
      });
      if (!options?.dshHome) {
        await mkdir(path.join(baseHome, 'Lib', 'venv', 'scripts', 'nt'), { recursive: true });
        await writeFile(path.join(baseHome, 'python.exe'), baseExeBuf);
        await writeFile(path.join(baseHome, 'python312.dll'), dllBuf);
        await writeFile(path.join(baseHome, 'Lib', 'os.py'), '# stdlib os\n', 'utf8');
        await writeFile(path.join(baseHome, 'Lib', 'venv', 'scripts', 'nt', 'python.exe'), launcherBuf);
        recordSigned(path.join(baseHome, 'python.exe'), baseExeBuf);
        recordSigned(path.join(baseHome, 'python312.dll'), dllBuf);
      }
      basePythonExecPath = path.join(baseHome, 'python.exe');

      const venvDir = path.join(packageRoot, '.venv');
      await mkdir(path.join(venvDir, 'Scripts'), { recursive: true });
      await writeFile(path.join(venvDir, 'pyvenv.cfg'), `home = ${baseHome}\nversion = 3.12.10\n`, 'utf8');
      pythonExecPath = path.join(venvDir, 'Scripts', 'python.exe');
      await writeFile(pythonExecPath, launcherBuf);
      recordSigned(pythonExecPath, launcherBuf);
    } else {
      const pyDir = path.join(path.dirname(comfyCodeDir), 'python');
      await mkdir(path.join(pyDir, 'Lib'), { recursive: true });
      pythonExecPath = path.join(pyDir, 'python.exe');
      const exeBuf = buildSyntheticPeBinary({ importDlls: ['python312.dll', 'KERNEL32.dll'] });
      const dllBuf = buildSyntheticPeBinary({ isDll: true });
      await writeFile(pythonExecPath, exeBuf);
      await writeFile(path.join(pyDir, 'python312.dll'), dllBuf);
      await writeFile(path.join(pyDir, 'Lib', 'os.py'), '# stdlib os\n', 'utf8');
      recordSigned(pythonExecPath, exeBuf);
      recordSigned(path.join(pyDir, 'python312.dll'), dllBuf);
    }
  } else {
    const venvDir = path.join(path.dirname(comfyCodeDir), '.venv');
    await mkdir(path.join(venvDir, 'bin'), { recursive: true });
    await mkdir(path.join(venvDir, 'lib', 'python3.12'), { recursive: true });
    await writeFile(path.join(venvDir, 'pyvenv.cfg'), 'home = /usr/bin\n', 'utf8');
    pythonExecPath = path.join(venvDir, 'bin', 'python');
    await writeFile(pythonExecPath, buildSyntheticPosixElfBinary());
  }

  const resolvedSourceKind = options?.sourceKind ?? 'bootstrap_managed';
  const interpreterTrustRecord = await buildVerifiedInterpreterTrustRecord({
    sourceKind: resolvedSourceKind,
    installRootDir: packageRoot,
    comfyCodeDir,
    pythonExecPath,
    ...(basePythonExecPath ? { basePythonExecPath } : {}),
  });
  const trustRecord = await buildVerifiedEntrypointTrustRecord({
    sourceKind: resolvedSourceKind,
    installRootDir: packageRoot,
    comfyCodeDir,
    ...(resolvedSourceKind === 'bootstrap_managed'
      ? {
          releaseVersion: OFFICIAL_COMFY_RELEASE_VERSION,
          releaseArchiveSha256: OFFICIAL_COMFY_RELEASE_SHA256,
          releaseVerificationKind: 'pinned_official_release' as const,
        }
      : {
          releaseVerificationKind:
            resolvedSourceKind === 'host_static_config'
              ? ('host_static_enrolled' as const)
              : resolvedSourceKind === 'os_registered_distro'
                ? ('os_distro_enrolled' as const)
                : ('operator_enrolled' as const),
        }),
    installState: 'completed',
  });
  const extSourceKind =
    resolvedSourceKind === 'host_static_config'
      ? ('host_static_config' as const)
      : resolvedSourceKind === 'os_registered_distro'
        ? ('os_registered_distro' as const)
        : ('operator_enrolled' as const);
  const preExistingExtensions: VerifiedExtensionTrustRecord[] = [];
  const customNodesDir = path.join(comfyCodeDir, 'custom_nodes');
  if (existsSync(customNodesDir)) {
    const cnEntries = await readdir(customNodesDir, { withFileTypes: true });
    for (const entry of cnEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) continue;
      const extRec = await buildVerifiedExtensionTrustRecord({
        sourceKind: extSourceKind,
        installRootDir: packageRoot,
        comfyCodeDir,
        extensionDirName: entry.name,
      });
      if (options?.hostStateDir) {
        await upsertVerifiedExtensionTrustRecord(options.hostStateDir, extRec);
      }
      preExistingExtensions.push(extRec);
    }
  }
  const trustRecords: readonly ManagedInstallTrustRecord[] = [
    interpreterTrustRecord,
    trustRecord,
    ...preExistingExtensions,
  ];

  if (options?.hostStateDir) {
    await upsertVerifiedInterpreterTrustRecord(options.hostStateDir, interpreterTrustRecord);
    await upsertVerifiedEntrypointTrustRecord(options.hostStateDir, trustRecord);
  }

  const verifyAuthenticode = async (filePath: string): Promise<AuthenticodeSignatureInfo> => {
    const norm = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    const expectedSha = signedPathShaMap.get(norm);
    if (!expectedSha) {
      return { status: 'NotSigned', subject: '' };
    }
    const { readFile } = await import('node:fs/promises');
    const actualSha = createHash('sha256').update(await readFile(filePath)).digest('hex');
    if (actualSha !== expectedSha) {
      return { status: 'HashMismatch', subject: `CN=${publisher}` };
    }
    return { status: 'Valid', subject: `CN=${publisher}, O=${publisher}` };
  };

  const trustContext: ExecutionTrustContext = {
    ...(options?.dshHome ? { dshHome: options.dshHome } : {}),
    ...(options?.hostStateDir ? { hostStateDir: options.hostStateDir } : {}),
    trustRecords,
    verifyAuthenticode,
    disableOsDistroDiscovery: true,
  };

  return {
    packageRoot,
    comfyCodeDir,
    sharedDir,
    pythonExecPath,
    mainPyPath,
    ...(basePythonExecPath ? { basePythonExecPath } : {}),
    ...(options?.dshHome ? { dshHome: options.dshHome } : {}),
    ...(options?.hostStateDir ? { hostStateDir: options.hostStateDir } : {}),
    trustRecord,
    interpreterTrustRecord,
    trustRecords,
    trustContext,
  };
}
