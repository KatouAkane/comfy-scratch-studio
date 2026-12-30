import React from 'react';

import {
  type BlockParamValue,
  type HardwareTierId,
  type ModelArch,
  type ScratchBlockNode,
} from '../../shared/index.js';

export interface RenderControlsArgs {
  readonly block: ScratchBlockNode;
  readonly chainArch: ModelArch;
  readonly effectiveArch: ModelArch;
  readonly currentTier: HardwareTierId;
  readonly promptAreaRef: React.RefObject<HTMLTextAreaElement>;
  readonly shouldFocusPrompt: boolean;
  readonly onPromptFocused: () => void;
  readonly onUpdateParam: (blockId: string, key: string, value: BlockParamValue) => void;
  readonly onSwitchTier: (tier: HardwareTierId) => void;
  readonly localLoras: readonly string[];
  readonly localModels?: {
    readonly checkpoints: readonly string[];
    readonly unetModels: readonly string[];
    readonly clipModels: readonly string[];
    readonly vaeModels: readonly string[];
    readonly upscaleModels: readonly string[];
    readonly controlnetModels?: readonly string[];
  };
  readonly installedCustomNodes?: readonly import('../../shared/index.js').InstalledCustomNodeStatus[];
  readonly onOpenLoraDrawer?: (arch: ModelArch) => void;
  readonly onOpenEnvModelsDrawer?: (category?: import('../../shared/index.js').BootstrapModelCategory) => void;
  readonly onOpenCustomNodesDrawer?: () => void;
  readonly onUploadReferenceImage?: (
    blockId: string,
    file: { readonly name: string; readonly dataBase64: string },
  ) => Promise<boolean> | void;
  readonly onOpenInpaintMaskModal?: (
    blockId: string,
    sourceImageUrl?: string | null,
    sourceFilename?: string,
  ) => void;
  readonly resolveUrl: (rawUrl: string) => string;
}
