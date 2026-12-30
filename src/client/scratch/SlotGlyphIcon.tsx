import React from 'react';
import type { BlockModuleCategory, UnifiedSlotType } from '../../shared/index.js';

export interface SlotGlyphIconProps {
  readonly slotType: UnifiedSlotType | 'HAT_CROWN';
  readonly size?: number;
  readonly className?: string;
}

/**
 * Vector SVG geometric slot glyphs aligned with `docs/DESIGN_TOKENS.md §2`:
 * - MODEL_PIPE: ◆ Diamond
 * - LORA_CHAIN: ◈ Faceted LoRA Capsule
 * - CONDITIONING_TEXT: ● Circle
 * - LATENT_TENSOR: ▣ Rounded Square
 * - VAE_UNIFIED: ⬡ Emerald Regular Hexagon (unified across all VAE nodes/sockets)
 * - IMAGE_PIXELS: ▲ Trapezoid / Triangle
 * - MASK_ALPHA: ◐ Split Half-Circle Mask
 * - HAT_CROWN: ⌒ Asymmetric Hat Arch
 */
export function SlotGlyphIcon({
  slotType,
  size = 14,
  className,
}: SlotGlyphIconProps): React.ReactElement {
  switch (slotType) {
    case 'VAE_UNIFIED':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <polygon
            points="8,1.2 14,4.6 14,11.4 8,14.8 2,11.4 2,4.6"
            fill="currentColor"
            fillOpacity="0.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <polygon points="8,4.7 10.9,6.4 10.9,9.6 8,11.3 5.1,9.6 5.1,6.4" fill="currentColor" />
        </svg>
      );

    case 'MODEL_PIPE':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <polygon
            points="8,1.4 14.6,8 8,14.6 1.4,8"
            fill="currentColor"
            fillOpacity="0.28"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <polygon points="8,4.8 11.2,8 8,11.2 4.8,8" fill="currentColor" />
        </svg>
      );

    case 'LORA_CHAIN':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <polygon
            points="5,2 11,2 14.8,8 11,14 5,14 1.2,8"
            fill="currentColor"
            fillOpacity="0.25"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="2.2" fill="currentColor" />
        </svg>
      );

    case 'CONDITIONING_TEXT':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <circle
            cx="8"
            cy="8"
            r="5.8"
            fill="currentColor"
            fillOpacity="0.25"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <circle cx="8" cy="8" r="2.5" fill="currentColor" />
        </svg>
      );

    case 'LATENT_TENSOR':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <rect
            x="2.2"
            y="2.2"
            width="11.6"
            height="11.6"
            rx="2.6"
            fill="currentColor"
            fillOpacity="0.24"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <rect x="5.4" y="5.4" width="5.2" height="5.2" rx="1.1" fill="currentColor" />
        </svg>
      );

    case 'IMAGE_PIXELS':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <polygon
            points="4.6,2.4 11.4,2.4 14.4,13.4 1.6,13.4"
            fill="currentColor"
            fillOpacity="0.26"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="9.2" r="2" fill="currentColor" />
        </svg>
      );

    case 'MASK_ALPHA':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <circle
            cx="8"
            cy="8"
            r="5.8"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path d="M 8 2.2 A 5.8 5.8 0 0 0 8 13.8 Z" fill="currentColor" />
        </svg>
      );

    case 'HAT_CROWN':
    default:
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          <path
            d="M 1.8 11.5 L 1.8 7.5 Q 1.8 3.2 6.8 3.2 C 9.8 3.2 11.2 6 14.2 6 L 14.2 11.5 Z"
            fill="currentColor"
            fillOpacity="0.3"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

export function categoryToGlyphType(category: BlockModuleCategory): UnifiedSlotType | 'HAT_CROWN' {
  switch (category) {
    case 'preset_hat':
      return 'HAT_CROWN';
    case 'model':
      return 'MODEL_PIPE';
    case 'lora':
      return 'LORA_CHAIN';
    case 'conditioning':
      return 'CONDITIONING_TEXT';
    case 'sampler':
      return 'LATENT_TENSOR';
    case 'vae':
      return 'VAE_UNIFIED';
    case 'image_io':
      return 'IMAGE_PIXELS';
  }
}
