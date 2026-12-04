import React from 'react';

export type UiIconName =
  | 'eye-check'
  | 'bolt'
  | 'lock'
  | 'cpu'
  | 'flask'
  | 'sliders'
  | 'broom'
  | 'moon'
  | 'play'
  | 'clock'
  | 'grid'
  | 'upload'
  | 'download'
  | 'dice'
  | 'shield'
  | 'folder'
  | 'puzzle'
  | 'activity'
  | 'compress'
  | 'expand'
  | 'chevron-down';

export interface UiIconProps {
  readonly name: UiIconName;
  readonly size?: number;
  readonly className?: string;
}

/**
 * Crisp monochrome linear SVG icon set inheriting `currentColor` for Light & Dark themes.
 * Replaces multi-colored system emojis across high-frequency toolbar, block, and drawer controls.
 */
export function UiIcon({ name, size = 14, className }: UiIconProps): React.ReactElement {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
    className: className ? `cs-ui-icon ${className}` : 'cs-ui-icon',
  };

  switch (name) {
    case 'eye-check':
      return (
        <svg {...common}>
          <path d="M1.5 8C2.9 5 5.3 3.5 8 3.5S13.1 5 14.5 8C13.1 11 10.7 12.5 8 12.5S2.9 11 1.5 8Z" />
          <circle cx="8" cy="8" r="2.1" />
        </svg>
      );

    case 'bolt':
      return (
        <svg {...common}>
          <path d="M8.8 1.8L3.6 8.8H8L7.2 14.2L12.4 7.2H8L8.8 1.8Z" />
        </svg>
      );

    case 'lock':
      return (
        <svg {...common}>
          <rect x="3.5" y="7.2" width="9" height="6.5" rx="1.6" />
          <path d="M5.5 7.2V5.2a2.5 2.5 0 0 1 5 0v2" />
        </svg>
      );

    case 'cpu':
      return (
        <svg {...common}>
          <rect x="4" y="4" width="8" height="8" rx="1.6" />
          <rect x="6.3" y="6.3" width="3.4" height="3.4" rx="0.6" />
          <path d="M6 1.8V4M10 1.8V4M6 12v2.2M10 12v2.2M1.8 6H4M1.8 10H4M12 6h2.2M12 10h2.2" />
        </svg>
      );

    case 'flask':
      return (
        <svg {...common}>
          <path d="M6 2.2h4M6.8 2.2v3.4L3.4 12a1.4 1.4 0 0 0 1.2 2h6.8a1.4 1.4 0 0 0 1.2-2L9.2 5.6V2.2" />
          <path d="M4.8 10.4h6.4" />
        </svg>
      );

    case 'sliders':
      return (
        <svg {...common}>
          <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
          <circle cx="5.5" cy="4.5" r="1.4" fill="var(--cs-surface-card, currentColor)" />
          <circle cx="10.5" cy="8" r="1.4" fill="var(--cs-surface-card, currentColor)" />
          <circle cx="6.8" cy="11.5" r="1.4" fill="var(--cs-surface-card, currentColor)" />
        </svg>
      );

    case 'broom':
      return (
        <svg {...common}>
          <path d="M9.5 2.5L13.5 6.5M5.2 6.8l4 4L5.6 14H2.4v-3.2l2.8-4Z" />
          <path d="M8.8 5.2l2-2" />
        </svg>
      );

    case 'moon':
      return (
        <svg {...common}>
          <path d="M12.8 10.2A5.2 5.2 0 0 1 5.8 3.2a5.3 5.3 0 1 0 7 7Z" />
        </svg>
      );

    case 'play':
      return (
        <svg {...common}>
          <polygon points="4.2,2.8 13.2,8 4.2,13.2" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'clock':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.6" />
          <path d="M8 4.8V8l2.3 1.5" />
        </svg>
      );

    case 'grid':
      return (
        <svg {...common}>
          <rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1" />
          <rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1" />
          <rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1" />
          <rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1" />
        </svg>
      );

    case 'upload':
      return (
        <svg {...common}>
          <path d="M8 10.8V3.2M5.2 5.8L8 3l2.8 2.8" />
          <path d="M2.8 10.8v1.8a1.2 1.2 0 0 0 1.2 1.2h8a1.2 1.2 0 0 0 1.2-1.2v-1.8" />
        </svg>
      );

    case 'download':
      return (
        <svg {...common}>
          <path d="M8 3v7.6M5.2 8L8 10.8 10.8 8" />
          <path d="M2.8 11.2v1.6A1.2 1.2 0 0 0 4 14h8a1.2 1.2 0 0 0 1.2-1.2v-1.6" />
        </svg>
      );

    case 'dice':
      return (
        <svg {...common}>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2.2" />
          <circle cx="5.6" cy="5.6" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="10.4" cy="10.4" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'shield':
      return (
        <svg {...common}>
          <path d="M8 1.8L13.2 3.8v3.8c0 3.4-2.2 5.6-5.2 6.8-3-1.2-5.2-3.4-5.2-6.8V3.8L8 1.8Z" />
          <path d="M5.8 8.1l1.5 1.5 3-3.1" />
        </svg>
      );

    case 'folder':
      return (
        <svg {...common}>
          <path d="M2.2 4.4A1.2 1.2 0 0 1 3.4 3.2h3.1l1.4 1.6h4.7a1.2 1.2 0 0 1 1.2 1.2v5.8a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.4Z" />
        </svg>
      );

    case 'puzzle':
      return (
        <svg {...common}>
          <path d="M6.4 3.4a1.6 1.6 0 1 1 3.2 0v.8h2.2a1 1 0 0 1 1 1v2.2h-.8a1.5 1.5 0 1 0 0 3h.8v2.2a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1h2.2v-.8Z" />
        </svg>
      );

    case 'activity':
      return (
        <svg {...common}>
          <path d="M1.8 8h2.6l1.8-4.2 3.2 8.4 1.8-4.2h3" />
        </svg>
      );

    case 'compress':
      return (
        <svg {...common}>
          <path d="M4 2.5v3.2H1.8M12 2.5v3.2h2.2M4 13.5v-3.2H1.8M12 13.5v-3.2h2.2" />
          <path d="M3.5 8h9" />
        </svg>
      );

    case 'expand':
      return (
        <svg {...common}>
          <path d="M2.5 5.5V2.5h3M13.5 5.5V2.5h-3M2.5 10.5v3h3M13.5 10.5v3h-3" />
        </svg>
      );

    case 'chevron-down':
      return (
        <svg {...common}>
          <path d="M4.2 6.2L8 10l3.8-3.8" />
        </svg>
      );
  }
}
