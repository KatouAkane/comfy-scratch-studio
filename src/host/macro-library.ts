import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { type CustomMacroRecord, type ScratchWorkspaceAst, CURATED_BASE_MODEL_PACKS } from '../shared/index.js';
import { packContiguousBlocksIntoMacro, unpackMacroGroupInWorkspace, macroInstance, readMacroPayload } from '../compiler/macro-expander.js';
import { exportCsrecipeJson, importCsrecipeJson } from '../compiler/csrecipe-codec.js';
import { readFileWithinRealRoot, withCrossProcessFileLock, writeFileAtomicallyWithinRealRoot } from './network-security.js';
import type { PresetLibraryOptions } from './preset-library.js';

export const MAX_CUSTOM_MACROS = 64;

async function identity(dir:string) {
  const stat = await lstat(dir,{bigint:true});
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dir,await realpath(dir))) throw Error('拒绝目录重定向');
  return [stat.dev,stat.ino].join('/');
}

export class MacroLibrary {
  constructor(private options:PresetLibraryOptions) {}
  private async transact(change?: (list:CustomMacroRecord[])=>CustomMacroRecord[]) {
    const rootDir = await this.options.resolveSharedDir();
    if (!rootDir || !path.isAbsolute(rootDir)) throw Error('共享目录无效');
    const dir = path.join(rootDir,'templates');
    const targetPath = path.join(dir,'custom-macros.json');
    // Always re-read under the lock. No stale cache can survive a failed commit or directory swap.
    return withCrossProcessFileLock(rootDir,targetPath+'.lock', async () => {
      const before = [await identity(rootDir),await identity(dir)].join(':');
      const read = await readFileWithinRealRoot(rootDir,targetPath,{maxBytes:32*1024*1024});
      const data = read ? JSON.parse(read.bytes.toString()) : {schemaVersion:1,macros:[]};
      if (data.schemaVersion !== 1 || !Array.isArray(data.macros)) throw Error('组合积木库无效');
      const macros: CustomMacroRecord[] = change ? change(data.macros) : data.macros;
      if (macros.length > MAX_CUSTOM_MACROS) throw Error('最多保存 64 个组合积木');
      for (const item of macros) readMacroPayload(macroInstance(item,'check'));
      if (before !== [await identity(rootDir),await identity(dir)].join(':')) throw Error('组合积木目录已变更');
      if (change) {
        const payload = JSON.stringify({schemaVersion:1,macros});
        if (Buffer.byteLength(payload)>32*1024*1024) throw Error('组合积木库过大');
        await (this.options.persistFileAtomically ?? writeFileAtomicallyWithinRealRoot)({rootDir,targetPath,data:payload});
      }
      return macros;
    });
  }
  listMacros() { return this.transact(); }
  saveMacro(m:CustomMacroRecord) { return this.transact(list=>[m,...list.filter(x=>x.macroId!==m.macroId)]); }
  deleteMacro(id:string) { return this.transact(list=>list.filter(x=>x.macroId!==id)); }
}

export const macroRoutes = {
  'macros':'list_macros','macros/save':'save_macro','macros/unpack':'unpack_macro','macros/delete':'delete_macro',
  'presets/export-csrecipe':'export_csrecipe','presets/import-csrecipe':'import_csrecipe',
};

export function macroActions(ctx:{
  root:()=>string; nodes:()=>Promise<readonly string[]>; current:()=>ScratchWorkspaceAst;
  publish:(records:CustomMacroRecord[])=>void; apply:(ws:ScratchWorkspaceAst)=>void;
}) {
  const library = new MacroLibrary({resolveSharedDir:ctx.root});
  return async (args:Record<string,unknown>, signal?:AbortSignal):Promise<Record<string,unknown>> => {
    const current = ctx.current();
    const ws = (args.workspace as ScratchWorkspaceAst | undefined) ?? current;
    const rootDir = ctx.root();
    let workspace:ScratchWorkspaceAst | undefined;
    let customMacros:CustomMacroRecord[] | undefined;
    const result:Record<string,unknown> = {};
    signal?.throwIfAborted();
    switch(args.action) {
      case 'list_macros': return { customMacros:await library.listMacros() };
      case 'save_macro': {
        const packed = packContiguousBlocksIntoMacro(ws,args as unknown as Parameters<typeof packContiguousBlocksIntoMacro>[1]);
        customMacros = await library.saveMacro(packed.macro);
        result.savedMacro = packed.macro;
        workspace = packed.workspace;
        break;
      }
      case 'delete_macro': customMacros = await library.deleteMacro(String(args.macroId)); break;
      case 'unpack_macro': workspace = unpackMacroGroupInWorkspace(ws,String(args.macroBlockId)); break;
      case 'export_csrecipe': {
        const json = exportCsrecipeJson(ws,{thumbnailDataUrl:args.thumbnailDataUrl as string|undefined});
        if (args.outputPath) {
          const targetPath = path.resolve(rootDir,String(args.outputPath));
          if (!targetPath.endsWith('.csrecipe.json')) throw Error('需要 .csrecipe.json 文件名');
          await writeFileAtomicallyWithinRealRoot({rootDir,targetPath,data:json});
        }
        return {csrecipeJson:json};
      }
      case 'import_csrecipe': {
        const installedModelPacks:string[] = [];
        for (const p of CURATED_BASE_MODEL_PACKS) {
          const files = await Promise.all(p.files.map(f=>lstat(path.join(rootDir,'models',f.subfolder,f.filename))
            .then(s=>s.isFile(), (e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT') return false; throw e;})));
          if (files.every(Boolean)) installedModelPacks.push(p.packId);
        }
        const imported = importCsrecipeJson(String(args.csrecipeJson),{installedModelPacks,installedCustomNodes:await ctx.nodes()});
        workspace = imported.workspace;
        result.dependencyReport = imported.dependencyReport;
        break;
      }
      default: throw Error('未知配方操作');
    }
    if (customMacros) ctx.publish(customMacros);
    signal?.throwIfAborted();
    if (workspace) {
      if (current !== ctx.current()) throw Error('画布已变更，请重试');
      if (args.previewOnly !== true || args.action === 'import_csrecipe') ctx.apply(workspace);
    }
    return { ...result, customMacros, workspace };
  };
}
