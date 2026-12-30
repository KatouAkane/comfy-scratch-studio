import React from 'react';

// Local, non-interactive artwork. Never reused as an output, thumbnail or export.
export function PresetIllustration({ anime }: { readonly anime: boolean }) {
  return (
    <svg className="cs-scene" viewBox="0 0 320 204" role="img"
      aria-label={anime ? '天台晚霞插画示意' : '雨窗人像光影示意'}>
      <rect width="320" height="204" fill={anime ? '#7c8fce' : '#223548'} />
      {anime ? <>
        <path fill="#e1a0af" d="M0 54Q70 92 154 59T320 48V204H0Z" />
        <path fill="#ffc091" d="M0 87Q124 98 320 65V204H0Z" />
        <circle cx="222" cy="112" r="35" fill="#fff3c8" />
        <path fill="#ffe0bf" d="M6 37L100 30 69 39 156 36 82 44ZM160 76L262 55 250 65 317 61Z" />
        <path fill="#a57c9f" d="M0 147V121H30V139H54V110H72V128H93V163H178V141H220V153H270V120H297V135H320V204H0Z" />
        <path stroke="#4a496b" strokeWidth="4" d="M0 134H320M18 134V204M68 134V204M198 134V204M248 134V204M298 134V204" />
        <path fill="#393952" d="M98 204L118 133Q112 108 121 87Q123 57 148 68Q170 80 156 110L149 121 174 204Z" />
        <path fill="#393952" d="M140 68Q88 64 65 88T3 97Q41 118 82 95Q104 81 133 91Q96 126 63 118Q93 134 135 107Z" />
        <path fill="#f8dacf" d="M110 204L122 133 151 120 164 145 163 204Z" />
        <path fill="#a8455b" d="M119 122L153 113 153 122 97 149 51 142Z" />
      </> : <>
        <path fill="#425d70" d="M0 0H213L85 204H0Z" />
        {[22, 64, 115, 236, 265, 308, 15, 93, 253, 291].map((x, i) =>
          <circle key={x} cx={x} cy={36 + i * 39 % 150} r={6 + i % 4 * 5}
            fill={i % 3 ? '#f3ba82' : '#92c8d6'} opacity={0.34 + i % 3 * 0.2} />)}
        <path stroke="#192b3a" strokeWidth="7" d="M56 0V204M261 0V204M0 42H320" />
        <path fill="#e8ae7b" d="M88 204L112 160 153 140 142 90 165 46 199 49 210 71 209 90 220 108 209 111 202 130 180 133 177 154 231 204Z" />
        <path fill="#172635" d="M65 204Q91 154 143 135C94 82 128 22 180 32Q208 32 219 66L190 56Q202 90 177 108L167 143Q207 153 229 204Z" />
        <path fill="#73585b" d="M91 204L130 156 174 137 185 146 120 175Z" />
        {Array.from({ length: 26 }, (_, i) => (
          <path key={i} stroke="#b4d8e8" opacity=".42" strokeLinecap="round"
            d={'M' + (i * 73 % 320) + ' ' + (i * 31 % 198) + 'l-3 ' + (4 + i % 6 * 3)} />
        ))}
      </>}
    </svg>
  );
}
