import type { ContentBlock, ToolDefinition } from '../../dsh-ambient.js';
import type { StoryboardTab } from '../../shared/types.js';
import {
  asRecord,
  sanitizeAngleBracketsForToolText,
  throwIfAborted,
  type HostToolsController,
} from './common.js';

const string = { type: 'string' };
const ids = { type: 'array', items: string };
export const actions = {
  list: 'list_tabs', create: 'create_tab', switch: 'switch_tab', 'update-meta': 'update_tab_meta',
  duplicate: 'duplicate_tab', close: 'close_tab', 'run-batch': 'run_batch',
  'import-character-card': 'import_character_card', 'export-project-asset': 'export_project_asset',
  'import-visual-dna': 'import_visual_dna', 'export-ecosystem': 'export_ecosystem_asset'
};
export function storyboardTool(controller: HostToolsController): ToolDefinition {
  return {
    name: 'comfy_storyboard_manage',
    description: 'Manage storyboard tabs, preflight/run a serial batch, import 角色设定卡 JSON or export gallery artwork. Agent cannot approve generation.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: Object.values(actions) }, tabId: string, shotCode: string, titleZh: string, notesZh: string,
        presetId: string, blank: { type: 'boolean' }, workflowJson: string, tabIds: ids, targetQueue: { type: 'string', enum: ['normal', 'idle'] },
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
