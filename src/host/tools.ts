import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '../dsh-ambient.js';
import type { ComfyAgentToolName } from '../shared/index.js';
import type { HostToolsController } from './tools/common.js';
import { createWorkspaceTools } from './tools/workspace.js';
import { createQueueTools } from './tools/queue.js';
import { createLoraTrainingTools } from './tools/lora-training.js';
import { createPresetTools } from './tools/presets.js';
import { createEnvironmentTools } from './tools/environment.js';
import { createWorkflowTools } from './tools/workflow.js';
import { createGalleryTools } from './tools/gallery.js';
import { createBatchSweepTools } from './tools/batch-sweep.js';

export type { HostToolsController, HostToolsSettingsView } from './tools/common.js';

export const COMFY_AGENT_TOOL_NAMES: readonly ComfyAgentToolName[] = [
  'comfy_workspace_get',
  'comfy_workspace_patch',
  'comfy_preset_manage',
  'comfy_generate_submit',
  'comfy_queue_control',
  'comfy_lora_search',
  'comfy_train_prepare',
  'comfy_env_setup',
  'comfy_workflow_import',
  'comfy_gallery_manage',
  'comfy_batch_sweep',
  'comfy_storyboard_manage',
];

/**
 * Creates all 12 canonical DeepSeek Agent Tool definitions conforming strictly to
 * `@deepseek-ai/dsh-tools` JSON Schema subset, lossless JSON outputs, pure-text
 * `output.render`, structured `output.presentationMeta`, and cooperative `exec.signal`.
 */
export function createComfyAgentTools(controller: HostToolsController): readonly ToolDefinition[] {
  const { workspaceGetTool, workspacePatchTool } = createWorkspaceTools(controller);
  const { generateSubmitTool, queueControlTool } = createQueueTools(controller);
  const { loraSearchTool, trainPrepareTool } = createLoraTrainingTools(controller);
  const { presetManageTool } = createPresetTools(controller);
  const { envSetupTool } = createEnvironmentTools(controller);
  const { workflowImportTool } = createWorkflowTools(controller);
  const { galleryManageTool } = createGalleryTools(controller);
  const { batchSweepTool } = createBatchSweepTools(controller);
  return [
    workspaceGetTool,
    workspacePatchTool,
    presetManageTool,
    generateSubmitTool,
    queueControlTool,
    loraSearchTool,
    trainPrepareTool,
    envSetupTool,
    workflowImportTool,
    galleryManageTool,
    batchSweepTool,
    storyboardTool(controller),
  ];
}

/**
 * Registers all 12 Comfy Scratch Agent Tools on `ctx.tools` with automatic
 * lifecycle disposal via `ctx.effect`.
 */
export function registerComfyAgentTools(
  ctx: Context,
  controller: HostToolsController,
): readonly ToolDefinition[] {
  const definitions = createComfyAgentTools(controller);
  ctx.effect(() => {
    const disposers = definitions.map((def) => ctx.tools.register(def));
    return () => {
      for (const dispose of disposers) {
        dispose();
      }
    };
  }, 'comfy-scratch: agent tools');
  return definitions;
}

import { storyboardTool } from './tools/storyboard.js';
