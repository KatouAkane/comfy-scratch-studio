import type { ContentBlock, ToolDefinition } from '../../dsh-ambient.js';
import type { StoryboardTab } from '../../shared/types.js';
import { bubbleStyles, templates } from '../../shared/comic-layout.js';
import {
  asRecord,
  sanitizeAngleBracketsForToolText,
  throwIfAborted,
  type HostToolsController,
} from './common.js';

const string = { type: 'string' };
const ids = { type: 'array', items: string };
const number = {type:'number'};
const fraction = {...number,description:'格内归一化坐标或尺寸，范围 0 至 1'};
const speechBubble = {
  type:'object', additionalProperties:false,
  required:['style','panelIndex','x','y','width','height','text'],
  properties:{style:{type:'string',enum:[...bubbleStyles]},panelIndex:{type:'integer',description:'从 0 开始的格索引'},
    x:fraction,y:fraction,width:fraction,height:fraction,tailX:fraction,tailY:fraction,text:string}
};
export const actions = {
  'create-character-sheet-tabs':'create_character_sheet_tabs','compose-character-sheet':'compose_character_sheet',
  'export-comic-layout':'export_comic_layout','align-bpm-timeline':'align_bpm_timeline',
  list: 'list_tabs', create: 'create_tab', switch: 'switch_tab', 'update-meta': 'update_tab_meta',
  duplicate: 'duplicate_tab', close: 'close_tab', 'run-batch': 'run_batch',
  'import-character-card': 'import_character_card', 'export-project-asset': 'export_project_asset',
  'import-visual-dna': 'import_visual_dna', 'export-ecosystem': 'export_ecosystem_asset'
};
export function storyboardTool(controller: HostToolsController): ToolDefinition {
  return {
    name: 'comfy_storyboard_manage',
    description: '管理分镜与串行批跑、导入角色设定卡 JSON、创建锁脸视图、拼合角色原画卡、导出漫格对白和 BPM 剪辑时间轴。工具不能代替用户审批。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: Object.values(actions) }, tabId: string, shotCode: string, titleZh: string, notesZh: string,
        presetId: string, blank: { type: 'boolean' }, workflowJson: string, tabIds: ids, targetQueue: { type: 'string', enum: ['normal', 'idle'] },
        entryIds:ids,characterName:string,identityTags:ids,outfitTags:ids,referenceImagePath:string,lockWeight:number,
        arch:{type:'string',enum:['illustrious','krea2','flux']},
        views:{type:'array',items:{type:'string',enum:['front_full','back_full','side_portrait','expressions_4']}},
        layoutTemplate:{type:'string',enum:[...templates]},speechBubbles:{type:'array',items:speechBubble,maxItems:24},
        outputFormat:{type:'string',enum:['svg','html']},
        bpm:{...number,description:'每分钟 30 至 240 拍'},timeSignature:{type:'string',enum:['4/4','3/4','6/8']},
        fps:{type:'number',enum:[8,12,16,24]},beatsPerShot:number,shotBeats:{type:'array',items:number},
        beatGridJson:string,beatJsonPath:string,audioPath:string,applyToTabs:{type:'boolean'},
        exportFormats:{type:'array',items:{type:'string',enum:['srt','csv','json']}},
        characterCardPath: string, visualDnaPath: string, characterIds: ids, outfitKey: string, propIds: ids, combineMultiCharacterRegional: { type: 'boolean' },
        targetPreset: { type: 'string', enum: ['generic_project','illustrated_book','video_storyboard'] },
        subfolderSlug: string, targetProjectDir: string, targetPlugin: { type: 'string', enum: ['bunko_illustrator', 'flow_video_director'] },
        entryId: string, shotSlug: string, volumeSlug: string, includeWorkspaces: { type: 'boolean' }
      }
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: string,
          status: string,
          activeTabId: string,
          tabs: { type: 'array', items: { type: 'object' } },
          files: { type: 'array', items: string },
          entryId:string,createdTabIds:ids,paletteHex:ids,
          characterCard:{type:'object',additionalProperties:false,properties:{
            schemaVersion:number,id:string,name:string,engine:string,identityTags:ids,paletteHex:ids,
            referenceImage:string,views:ids
          }},
          timeline:{type:'array',items:{type:'object',additionalProperties:false,properties:{
            tabId:string,titleZh:string,shotCode:string,notesZh:string,tier:string,bpm:number,timeSignature:string,
            fps:number,beats:number,startSec:number,endSec:number,durationSec:number,frameCount:number,label:string,text:string
          }}},
        },
        required: ['ok'],
      },
      render(rawArgs, rawVal): ContentBlock[] {
        const a = asRecord(rawArgs);
        const r = asRecord(rawVal);
        const lines = [
          `Storyboard (${sanitizeAngleBracketsForToolText(String(a.action ?? 'list_tabs'))}): ok=${String(r.ok === true)}${r.status ? `, status=${sanitizeAngleBracketsForToolText(String(r.status))}` : ''}`,
        ];
        if (Array.isArray(r.tabs)) {
          for (const item of r.tabs.slice(0, 24)) {
            const t = asRecord(item);
            const active = t.tabId === r.activeTabId ? '*' : ' ';
            lines.push(
              `- [${active}] ${sanitizeAngleBracketsForToolText(String(t.shotCode ?? ''))} (${String(t.tabId ?? '')}): ${sanitizeAngleBracketsForToolText(String(t.titleZh ?? ''))} | status=${String(t.status ?? 'draft')}${t.lastGalleryEntryId ? ` | entry=${String(t.lastGalleryEntryId)}` : ''}`,
            );
          }
        }
        if (Array.isArray(r.files) && r.files.length > 0) {
          lines.push(`Exported (${r.files.length}): ${r.files.map((f) => sanitizeAngleBracketsForToolText(String(f))).join(', ')}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta: (_, v) => ({ toolKind: 'storyboard', status: asRecord(v).status }),
    },
    isConcurrencySafe: () => false,
    async execute(raw, exec) {
      throwIfAborted(exec.signal);
      if (!controller.storyboard) throw Error('分镜服务未挂载');
      const args = asRecord(raw);
      const res = (await controller.storyboard.execute(args, 'agent_tool', exec.signal)) as Record<string, unknown>;
      if (args.includeWorkspaces === true || !Array.isArray(res.tabs)) {
        return { action: String(args.action ?? ''), ...res };
      }
      const lightTabs = (res.tabs as StoryboardTab[]).map(({ workspace, ...rest }) => ({
        ...rest,
        workspaceId: workspace.workspaceId,
        gateMode: workspace.gateMode,
        blockCount: Object.keys(workspace.blocks).length,
      }));
      return { action: String(args.action ?? ''), ...res, tabs: lightTabs };
    }
  };
}
