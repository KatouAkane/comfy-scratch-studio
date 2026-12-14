import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { directorCanvas, editDirectorWorkspace, type DirectorEdit } from '../compiler/director.js';
import type { ScratchWorkspaceAst,CompileOutput } from '../shared/index.js';
import { isScratchWorkspaceCandidate } from './http-helpers.js';
import { renderOpenPoseSkeletonPng } from './pose-png-renderer.js';
import { writeFileAtomicallyWithinRealRoot } from './network-security.js';
import { directorParameters } from './director-schema.js';

export class StaleDirectorEdit extends Error {}
export function createDirectorHandler(host:{
  current:()=>ScratchWorkspaceAst;
  gated:(workspace:ScratchWorkspaceAst)=>ScratchWorkspaceAst;
  revision:()=>number;
  epoch:()=>number;
  input:()=>string;
  compile:(ws:ScratchWorkspaceAst)=>Promise<{workspace:ScratchWorkspaceAst;compiled:CompileOutput}>;
  commit:(ws:ScratchWorkspaceAst,compiled:CompileOutput,changedBlockIds:string[])=>number;
}) {
  return async function apply(args:Record<string,unknown>,signal?:AbortSignal,http=false) {
    const {action}=args;
    const edit:DirectorEdit=args;
    if ((action!==undefined && !directorParameters.action.enum.some(v=>v===action)) ||
      (action==='compose_openpose_skeleton'&&!edit.openposeSkeleton) ||
      (action==='align_regions_from_pose'&&!edit.regionAlignment) ||
      (action==='apply_camera_lighting'&&!edit.cameraLighting) ||
      (!edit.openposeSkeleton&&!edit.regionAlignment&&!edit.cameraLighting))
      throw new Error('请提供对应的导演板参数。');
    for (const value of [edit.openposeSkeleton,edit.regionAlignment,edit.cameraLighting])
      if (value!==undefined && (!value||typeof value!=='object'||Array.isArray(value))) throw new Error('导演板参数格式无效。');
    const rev=host.revision(),epoch=host.epoch();
    const check=()=>{
      signal?.throwIfAborted();
      if (rev!==host.revision()||epoch!==host.epoch()||(http && args.baseRevision!==undefined && args.baseRevision!==rev))
        throw new StaleDirectorEdit('工作区已更新，请重新打开导演板。');
    };
    check();
    if (http&&args.workspace!==undefined&&!isScratchWorkspaceCandidate(args.workspace)) throw new Error('工作区格式无效。');
    const ast=host.gated(http&&isScratchWorkspaceCandidate(args.workspace)?args.workspace:host.current());
    const openposeAsset=edit.openposeSkeleton?'openpose_'+randomUUID()+'.png':undefined;
    const updated=editDirectorWorkspace(ast,edit,openposeAsset);
    if (openposeAsset && edit.openposeSkeleton) {
      const data=renderOpenPoseSkeletonPng({...directorCanvas(ast),figures:edit.openposeSkeleton.figures});
      const input=host.input();
      await writeFileAtomicallyWithinRealRoot({rootDir:path.dirname(input),targetPath:path.join(input,openposeAsset),data});
      check();
    }
    const {workspace,compiled}=await host.compile(updated.workspace);
    check();
    // The editor records one undo step and uses its versioned PUT. Direct HTTP and tools commit here.
    const workspaceRevision=http&&args.prepareOnly===true?rev:host.commit(workspace,compiled,updated.changedBlockIds);
    return {...updated,ok:true,workspace,compiled,workspaceRevision,gateMode:workspace.gateMode,openposeAsset,submittedToQueue:false};
  };
}
