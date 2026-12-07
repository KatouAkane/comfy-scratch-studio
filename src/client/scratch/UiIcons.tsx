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
  | 'chevron-down'
  | 'chevron-up'
  | 'chevron-right'
  | 'close'
  | 'plus'
  | 'minus'
  | 'undo'
  | 'redo'
  | 'pip'
  | 'popout'
  | 'fullscreen'
  | 'search'
  | 'lora'
  | 'magnet'
  | 'alert'
  | 'ban'
  | 'check'
  | 'wrench'
  | 'sparkle'
  | 'info'
  | 'image'
  | 'globe'
  | 'refresh'
  | 'copy'
  | 'layers'
  | 'gallery'
  | 'star'
  | 'star-filled'
  | 'split'
  | 'brush'
  | 'eraser'
  | 'invert'
  | 'trash'
  | 'pin'
  | 'restore'
  | 'stop'
  | 'table'
  | 'help'
  | 'graduation'
  | 'trending'
  | 'wand'
  | 'edit'
  | 'send';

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

    case 'chevron-up':
      return (
        <svg {...common}>
          <path d="M4.2 9.8L8 6l3.8 3.8" />
        </svg>
      );

    case 'chevron-right':
      return (
        <svg {...common}>
          <path d="M6.2 4.2L10 8l-3.8 3.8" />
        </svg>
      );

    case 'close':
      return (
        <svg {...common}>
          <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
        </svg>
      );

    case 'plus':
      return (
        <svg {...common}>
          <path d="M8 3.2v9.6M3.2 8h9.6" />
        </svg>
      );

    case 'minus':
      return (
        <svg {...common}>
          <path d="M3.2 8h9.6" />
        </svg>
      );

    case 'undo':
      return (
        <svg {...common}>
          <path d="M5.4 3.6L2.6 6.4l2.8 2.8" />
          <path d="M2.8 6.4h6.6a3.6 3.6 0 0 1 0 7.2H6.6" />
        </svg>
      );

    case 'redo':
      return (
        <svg {...common}>
          <path d="M10.6 3.6l2.8 2.8-2.8 2.8" />
          <path d="M13.2 6.4H6.6a3.6 3.6 0 0 0 0 7.2h2.8" />
        </svg>
      );

    case 'pip':
      return (
        <svg {...common}>
          <rect x="1.8" y="3" width="12.4" height="10" rx="1.8" />
          <rect x="8.2" y="8" width="4.2" height="3.2" rx="0.8" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'popout':
      return (
        <svg {...common}>
          <path d="M9.4 2.6h4v4M13.2 2.8L8 8" />
          <path d="M11.6 9.4v2.8a1.2 1.2 0 0 1-1.2 1.2H3.8a1.2 1.2 0 0 1-1.2-1.2V5.6a1.2 1.2 0 0 1 1.2-1.2h2.8" />
        </svg>
      );

    case 'fullscreen':
      return (
        <svg {...common}>
          <path d="M2.6 6V2.6H6M10 2.6h3.4V6M13.4 10v3.4H10M6 13.4H2.6V10" />
        </svg>
      );

    case 'search':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="4.4" />
          <path d="M10.3 10.3l3.3 3.3" />
        </svg>
      );

    case 'lora':
      return (
        <svg {...common}>
          <path d="M8 1.8L13.6 8 8 14.2 2.4 8 8 1.8Z" />
          <path d="M8 5.2L10.6 8 8 10.8 5.4 8 8 5.2Z" />
        </svg>
      );

    case 'magnet':
      return (
        <svg {...common}>
          <path d="M3.2 2.6v5a4.8 4.8 0 0 0 9.6 0v-5" />
          <path d="M3.2 5.2h2.6M10.2 5.2h2.6M5.8 2.6v5a2.2 2.2 0 0 0 4.4 0v-5" />
        </svg>
      );

    case 'alert':
      return (
        <svg {...common}>
          <path d="M8 2.2l6 10.6H2L8 2.2Z" />
          <path d="M8 6.4v3" />
          <circle cx="8" cy="11.1" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'ban':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M3.9 3.9l8.2 8.2" />
        </svg>
      );

    case 'check':
      return (
        <svg {...common}>
          <path d="M3 8.4l3.2 3.2L13 4.6" />
        </svg>
      );

    case 'wrench':
      return (
        <svg {...common}>
          <path d="M10.4 2.4a3.4 3.4 0 0 0-3.2 4.6L2.6 11.6a1.3 1.3 0 0 0 1.8 1.8L9 8.8a3.4 3.4 0 0 0 4.6-3.2l-2 2-2.2-.4-.4-2.2 2-2Z" />
        </svg>
      );

    case 'sparkle':
      return (
        <svg {...common}>
          <path d="M8 1.8l1.4 4.1 4.1 1.4-4.1 1.4L8 12.8 6.6 8.7 2.5 7.3l4.1-1.4L8 1.8Z" />
          <path d="M12.6 11.2v2.6M11.3 12.5h2.6" />
        </svg>
      );

    case 'info':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 7.2v3.8" />
          <circle cx="8" cy="5" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'image':
      return (
        <svg {...common}>
          <rect x="2" y="2.8" width="12" height="10.4" rx="1.8" />
          <circle cx="5.6" cy="6.2" r="1.1" />
          <path d="M2.4 11.6l3.4-3.2 2.4 2.2 2.2-2 3.4 3.2" />
        </svg>
      );

    case 'globe':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M2.4 8h11.2M8 2.2c1.6 1.6 2.4 3.6 2.4 5.8S9.6 12.2 8 13.8C6.4 12.2 5.6 10.2 5.6 8S6.4 3.8 8 2.2Z" />
        </svg>
      );

    case 'refresh':
      return (
        <svg {...common}>
          <path d="M13 4.6v3h-3" />
          <path d="M12.6 7.4A4.8 4.8 0 1 0 11.4 11.6" />
        </svg>
      );

    case 'copy':
      return (
        <svg {...common}>
          <rect x="5.4" y="5.4" width="8" height="8" rx="1.4" />
          <path d="M10.6 5.4V3.8a1.2 1.2 0 0 0-1.2-1.2H3.8a1.2 1.2 0 0 0-1.2 1.2v5.6a1.2 1.2 0 0 0 1.2 1.2h1.6" />
        </svg>
      );

    case 'layers':
      return (
        <svg {...common}>
          <path d="M8 2.2l5.8 3L8 8.2l-5.8-3L8 2.2Z" />
          <path d="M2.2 8.2L8 11.2l5.8-3M2.2 11.2L8 14.2l5.8-3" />
        </svg>
      );

    case 'gallery':
      return (
        <svg {...common}>
          <rect x="2" y="2.5" width="5.2" height="5.2" rx="1.2" />
          <rect x="8.8" y="2.5" width="5.2" height="5.2" rx="1.2" />
          <rect x="2" y="8.8" width="5.2" height="4.8" rx="1.2" />
          <rect x="8.8" y="8.8" width="5.2" height="4.8" rx="1.2" />
        </svg>
      );

    case 'star':
      return (
        <svg {...common}>
          <path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2Z" />
        </svg>
      );

    case 'star-filled':
      return (
        <svg {...common}>
          <path
            d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2Z"
            fill="currentColor"
          />
        </svg>
      );

    case 'split':
      return (
        <svg {...common}>
          <path d="M8 2.2v11.6" />
          <path d="M5.2 5.4L2.6 8l2.6 2.6" />
          <path d="M10.8 5.4L13.4 8l-2.6 2.6" />
        </svg>
      );

    case 'brush':
      return (
        <svg {...common}>
          <path d="M11.6 2.6l1.8 1.8-5.4 5.4-2.2.4.4-2.2 5.4-5.4Z" />
          <path d="M5.8 10.2c-1.4.2-2.2 1.2-2.6 2.6 1.6.2 3-.3 3.6-1.6" />
        </svg>
      );

    case 'eraser':
      return (
        <svg {...common}>
          <path d="M6.4 13.2H13.6" />
          <path d="M9.6 3.2l3.4 3.4-5.4 5.4H4.2L2.6 10.4l7-7.2Z" />
        </svg>
      );

    case 'invert':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.6" />
          <path d="M8 2.4a5.6 5.6 0 0 1 0 11.2V2.4Z" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'trash':
      return (
        <svg {...common}>
          <path d="M3 4.4h10M6.2 4.4V3.1a.9.9 0 0 1 .9-.9h1.8a.9.9 0 0 1 .9.9v1.3" />
          <path d="M4.4 4.4l.6 8.4a1.1 1.1 0 0 0 1.1 1h3.8a1.1 1.1 0 0 0 1.1-1l.6-8.4" />
        </svg>
      );

    case 'pin':
      return (
        <svg {...common}>
          <path d="M9.8 2.6l3.6 3.6-2.2 2.2.4 2.4-2.4-2.4-3.8 3.8-1-1 3.8-3.8-2.4-2.4 2.4.4 1.6-2.8Z" />
        </svg>
      );

    case 'restore':
      return (
        <svg {...common}>
          <path d="M3.2 4.6v3.2h3.2" />
          <path d="M3.5 7.8a5 5 0 1 1 1.2 4" />
          <path d="M8 5.2v3l2 1.2" />
        </svg>
      );

    case 'stop':
      return (
        <svg {...common}>
          <rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'table':
      return (
        <svg {...common}>
          <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="1.8" />
          <path d="M2.2 6.2h11.6M2.2 9.8h11.6M6.4 2.6v10.8M10.4 6.2v7.2" />
        </svg>
      );

    case 'help':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M6.3 6.3a1.8 1.8 0 0 1 3.5.5c0 1.2-1.8 1.5-1.8 2.6" />
          <circle cx="8" cy="11.4" r="0.55" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'graduation':
      return (
        <svg {...common}>
          <path d="M1.6 6.2L8 3.2l6.4 3L8 9.2 1.6 6.2Z" />
          <path d="M4.4 7.6v3c0 .9 1.6 1.9 3.6 1.9s3.6-1 3.6-1.9v-3" />
          <path d="M14.4 6.2v3.6" />
        </svg>
      );

    case 'trending':
      return (
        <svg {...common}>
          <path d="M1.8 11.6l4-4 2.8 2.8 5.2-5.2" />
          <path d="M10.4 5.2h3.4v3.4" />
        </svg>
      );

    case 'wand':
      return (
        <svg {...common}>
          <path d="M2.6 13.4l7.6-7.6M9 4.6l1.2 1.2" />
          <path d="M11.6 1.8v2.4M10.4 3h2.4M13.6 6.2v1.6M12.8 7h1.6M6.4 2.2v1.4M5.7 2.9h1.4" />
        </svg>
      );

    case 'edit':
      return (
        <svg {...common}>
          <path d="M10.6 2.6l2.8 2.8-7.6 7.6H3v-2.8l7.6-7.6Z" />
          <path d="M9.2 4l2.8 2.8" />
        </svg>
      );

    case 'send':
      return (
        <svg {...common}>
          <path d="M14 2.4L7.2 9.2" />
          <path d="M14 2.4l-4.2 11.2-2.6-4.4L2.8 6.6 14 2.4Z" />
        </svg>
      );
  }
}
