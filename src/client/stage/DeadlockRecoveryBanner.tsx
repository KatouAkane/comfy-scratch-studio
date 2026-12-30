import React from 'react';
import { HARDWARE_TIER_PRESETS, type DeadlockRecoveryOffer } from '../../shared/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface DeadlockRecoveryBannerProps {
  readonly offer: DeadlockRecoveryOffer;
  readonly busy?: boolean;
  readonly gpuLabel?: string;
  readonly onRetryDowngrade: (jobId: string) => void;
  readonly onRetrySameTier: (jobId: string) => void;
  readonly onDismiss?: (jobId: string) => void;
}

/**
 * Watchdog 10-minute silent deadlock 8s restart recovery card (DESIGN_TOKENS.md §5.2):
 * - Explicitly explains why the original Seed was NOT auto-requeued (prevents repeat HIP deadlock).
 * - Offers primary one-click "换新 Seed 并降一档安全重试" + secondary "仅换新 Seed 原档重试".
 */
export function DeadlockRecoveryBanner({
  offer,
  busy = false,
  gpuLabel,
  onRetryDowngrade,
  onRetrySameTier,
  onDismiss,
}: DeadlockRecoveryBannerProps): React.ReactElement {
  const recoveredSec = Math.max(1, Math.round(offer.recoveredInMs / 1000));
  const prevTierLabel = HARDWARE_TIER_PRESETS[offer.previousTier].labelZh;
  const nextTierLabel = HARDWARE_TIER_PRESETS[offer.downgradedTier].labelZh;
  const isAlreadyLowestTier = offer.previousTier === offer.downgradedTier;
  const displayGpu = gpuLabel?.trim() || 'RX 9070 XT';

  return (
    <section
      className="cs-deadlock-card"
      role="alert"
      aria-live="polite"
      data-deadlock-job={offer.jobId}
    >
      <div className="cs-deadlock-head">
        <div className="cs-deadlock-title-wrap">
          <span className="cs-deadlock-icon" aria-hidden="true">
            <UiIcon name="alert" size={15} />
          </span>
          <strong className="cs-deadlock-title">
            检测到 {displayGpu} 底层静默卡死，已自动重启后端（{recoveredSec}s 恢复就绪）
          </strong>
        </div>
        {onDismiss && (
          <button
            type="button"
            className="cs-deadlock-dismiss"
            title="暂时收起"
            aria-label="收起卡死恢复提示"
            onClick={() => onDismiss(offer.jobId)}
          >
            <UiIcon name="close" size={12} />
          </button>
        )}
      </div>

      <p className="cs-deadlock-desc">
        同一个 Seed 很可能在同一步再次卡住，因此没有自动重跑原 Seed（
        <span className="cs-mono cs-deadlock-forbidden">#{offer.forbiddenSeed}</span>）。
      </p>

      <div className="cs-deadlock-meta">
        <span className="cs-deadlock-chip cs-mono">
          新 Seed #{offer.suggestedSeed}
        </span>
        <span className="cs-deadlock-chip">
          {isAlreadyLowestTier
            ? `保持保底档：${nextTierLabel}`
            : `自动降档：${prevTierLabel} → ${nextTierLabel}`}
        </span>
        <span className="cs-deadlock-chip cs-deadlock-chip--vae">VAE 分块 512/64 已锁定</span>
      </div>

      <div className="cs-deadlock-actions">
        <button
          type="button"
          className="cs-deadlock-btn cs-deadlock-btn--primary"
          data-action="retry-deadlock-downgrade"
          disabled={busy}
          onClick={() => onRetryDowngrade(offer.jobId)}
        >
          <UiIcon name="dice" size={13} />
          换新 Seed 并降一档安全重试
        </button>
        <button
          type="button"
          className="cs-deadlock-btn cs-deadlock-btn--secondary"
          data-action="retry-deadlock-same-tier"
          disabled={busy}
          onClick={() => onRetrySameTier(offer.jobId)}
        >
          仅换新 Seed 原档重试
        </button>
      </div>
    </section>
  );
}
