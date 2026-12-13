import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ModelArch,
  TrainingCloudProviderId,
  TrainingDatasetImage,
  TrainingJobStatus,
} from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot, TrainingDrawerTab } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface TrainingStudioDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

const PROVIDER_OPTIONS: readonly {
  readonly id: TrainingCloudProviderId;
  readonly shortLabel: string;
  readonly badgeZh: string;
}[] = [
  { id: 'runpod', shortLabel: 'RunPod RTX 4090', badgeZh: '海外 · USD' },
  { id: 'autodl', shortLabel: 'AutoDL 4090D', badgeZh: '国内直连 · CNY' },
  { id: 'modal', shortLabel: 'Modal A100', badgeZh: '高显存提速' },
  { id: 'custom_worker', shortLabel: '自定义 Worker', badgeZh: '自托管' },
];

const STEP_PRESETS_BY_ARCH: Readonly<Record<Exclude<ModelArch, 'universal'>, readonly number[]>> = {
  flux: [800, 1200, 1600, 2400],
  krea2: [800, 1200, 1600, 2400],
  illustrious: [1000, 1600, 2400, 3200],
};

const RANK_PRESETS: readonly number[] = [16, 32, 64];

function formatBytesGb(bytes: number | undefined, decimals = 2): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 GB';
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(decimals)} GB`;
}

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatCurrencyAmount(currency: string, amount: number | undefined): string {
  const num = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  return currency === 'CNY' ? `¥${num.toFixed(2)}` : `$${num.toFixed(2)}`;
}

function formatStatusLabelZh(status: TrainingJobStatus): string {
  switch (status) {
    case 'draft_curation':
      return '待筛选图集';
    case 'grid_confirmed':
      return '图集已确认';
    case 'awaiting_manual_approval':
      return '待人工审批';
    case 'uploading_dataset':
      return '上传图集与配置…';
    case 'training_running':
      return '云端 ai-toolkit 训练中';
    case 'cancelling':
      return '取消待远端确认…';
    case 'downloading_artifact':
      return '回传产物权重…';
    case 'verifying_safetensors':
      return '校验 .safetensors 头部与哈希…';
    case 'completed':
      return '校验落盘完成';
    case 'failed':
      return '任务失败 / 已阻断';
    case 'cancelled':
      return '已手动取消';
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error(`读取本地图片失败：${file.name}`));
    reader.readAsDataURL(file);
  });
}

function DatasetImageCard({
  image,
  baseArch,
  disabled,
  resolveUrl,
  onToggleInclude,
  onSaveCaption,
  onRemove,
}: {
  readonly image: TrainingDatasetImage;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly disabled: boolean;
  readonly resolveUrl: (rawUrl: string) => string;
  readonly onToggleInclude: (imageId: string, included: boolean) => void;
  readonly onSaveCaption: (imageId: string, caption: string) => void;
  readonly onRemove: (imageId: string) => void;
}): React.ReactElement {
  const [draftCaption, setDraftCaption] = useState(image.caption);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setDraftCaption(image.caption);
  }, [image.caption]);

  const dirty = draftCaption.trim() !== image.caption.trim();

  return (
    <article
      className={`cs-train-img-card ${image.included ? 'cs-train-img-card--included' : 'cs-train-img-card--excluded'}`}
      data-train-image-id={image.imageId}
      data-included={image.included ? 'true' : 'false'}
    >
      <div className="cs-train-img-thumb-wrap">
        {!imgFailed ? (
          <img
            src={resolveUrl(image.previewUrl)}
            alt={image.filename}
            className="cs-train-img-thumb"
            loading="lazy"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div className="cs-train-img-fallback" aria-hidden="true">
            <UiIcon name="image" size={18} />
            <span className="cs-mono">{image.aspectLabel}</span>
          </div>
        )}
        <span className={`cs-train-src-pill cs-train-src-pill--${image.source}`}>
          {image.sourceLabelZh}
        </span>
        <span className="cs-train-res-pill cs-mono">
          {image.width}×{image.height}
        </span>
      </div>

      <div className="cs-train-img-meta-row">
        <label className="cs-train-include-check">
          <input
            id={`cs-train-include-${image.imageId}`}
            name={`train-include-${image.imageId}`}
            type="checkbox"
            checked={image.included}
            disabled={disabled}
            onChange={(e) => onToggleInclude(image.imageId, e.target.checked)}
          />
          <span>{image.included ? '保留' : '已剔除'}</span>
        </label>
        <div className="cs-train-img-meta-right">
          {image.captionVerified && (
            <span className="cs-train-verified-tag" title="打标已人工校对">
              ✓ 已校对
            </span>
          )}
          <button
            type="button"
            className="cs-train-del-btn"
            disabled={disabled}
            title="从当前图集移除"
            aria-label={`移除 ${image.filename}`}
            onClick={() => onRemove(image.imageId)}
          >
            <UiIcon name="close" size={12} />
          </button>
        </div>
      </div>

      <div className="cs-train-crop-hint" title={image.cropPreviewHintZh}>
        {image.cropPreviewHintZh}
      </div>

      {image.qualityWarningZh && (
        <div className="cs-train-quality-warn"><UiIcon name="alert" size={11} /> {image.qualityWarningZh}</div>
      )}

      <div className="cs-train-caption-box">
        <textarea
          id={`cs-train-caption-${image.imageId}`}
          name={`train-caption-${image.imageId}`}
          className="cs-train-caption-input"
          rows={2}
          disabled={disabled}
          value={draftCaption}
          aria-label={`${image.filename} Caption 打标`}
          placeholder={
            baseArch !== 'illustrious'
              ? '自然语言光影与主体描述（含触发词）…'
              : 'Danbooru 英文逗号标签（含触发词）…'
          }
          onChange={(e) => setDraftCaption(e.target.value)}
          onBlur={() => {
            if (dirty && !disabled) {
              onSaveCaption(image.imageId, draftCaption);
            }
          }}
        />
        {dirty && !disabled && (
          <button
            type="button"
            className="cs-train-caption-save"
            onClick={() => onSaveCaption(image.imageId, draftCaption)}
          >
            保存打标
          </button>
        )}
      </div>
    </article>
  );
}

/**
 * Cloud-first `ai-toolkit` LoRA Training Curation & Mandatory Approval Drawer
 * (PROJECT_RULES.md §4.2 & §4.3, ARCHITECTURE.md §7, DESIGN_TOKENS.md §5.2).
 */
export function TrainingStudioDrawer({
  store,
  snapshot,
}: TrainingStudioDrawerProps): React.ReactElement | null {
  const { training, workspace } = snapshot;
  const session = training.session;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [triggerDraft, setTriggerDraft] = useState('');
  const [folderPathDraft, setFolderPathDraft] = useState('');
  const [customWorkerDraft, setCustomWorkerDraft] = useState('');
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [acknowledgedLocalRisk, setAcknowledgedLocalRisk] = useState(false);
  const [copiedYaml, setCopiedYaml] = useState(false);

  useEffect(() => {
    if (session) {
      setTriggerDraft(session.triggerWord);
      setCustomWorkerDraft(session.customWorkerUrl);
      if (session.targetMode !== 'local_rocm_reserved') {
        setAcknowledgedLocalRisk(false);
      }
    }
  }, [session?.sessionId, session?.triggerWord, session?.customWorkerUrl, session?.targetMode]);

  useEffect(() => {
    if (!training.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        store.closeTrainingDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [training.open, store]);

  const handleLocalFileList = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      const imageFiles = Array.from(fileList).filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(f.name),
      );
      if (imageFiles.length === 0) return;
      const payloadFiles = await Promise.all(
        imageFiles.slice(0, 24).map(async (file) => ({
          filename: file.name,
          dataUrl: await readFileAsDataUrl(file),
        })),
      );
      await store.importTrainingDataset({
        mode: 'local_drop',
        files: payloadFiles,
      });
    },
    [store],
  );

  const handleCopyYaml = useCallback((yaml: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(yaml).catch(() => {});
    }
    setCopiedYaml(true);
    setTimeout(() => setCopiedYaml(false), 1800);
  }, []);

  const isRunning = Boolean(
    session &&
      (session.status === 'uploading_dataset' ||
        session.status === 'training_running' ||
        session.status === 'cancelling' ||
        session.status === 'downloading_artifact' ||
        session.status === 'verifying_safetensors'),
  );

  const progressPct = useMemo(() => {
    if (!session) return 0;
    if (session.status === 'completed') return 100;
    if (session.totalSteps <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((session.progressStep / session.totalSteps) * 100)));
  }, [session]);

  if (!training.open) return null;

  const activeTab: TrainingDrawerTab = training.activeTab;
  const ticket = session?.ticket;
  const cost = ticket?.cloudCostEstimate;
  const localRisk = ticket?.localRiskPrecheck;
  const isLocalMode = session?.targetMode === 'local_rocm_reserved';
  const canApprove = Boolean(
    session &&
      session.gridConfirmed &&
      session.includedCount > 0 &&
      ticket?.confirmationToken &&
      !isRunning &&
      !training.isSubmittingApproval &&
      (!isLocalMode || acknowledgedLocalRisk),
  );

  const includedCount = session?.includedCount ?? 0;
  const minRec = session?.recommendedMinImages ?? 20;
  const maxRec = session?.recommendedMaxImages ?? 40;
  const countStatusClass =
    includedCount >= minRec && includedCount <= maxRec
      ? 'cs-train-count--ideal'
      : includedCount > 0
        ? 'cs-train-count--warn'
        : 'cs-train-count--empty';

  return (
    <div
      className="cs-train-drawer-backdrop"
      role="presentation"
      data-training-drawer-backdrop="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          store.closeTrainingDrawer();
        }
      }}
    >
      <aside
        className="cs-train-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="云端 ai-toolkit 优先炼丹与审批抽屉"
        data-training-drawer="true"
        data-training-tab={activeTab}
      >
        {/* 1. Drawer Header */}
        <header className="cs-train-drawer-head">
          <div className="cs-train-head-title-wrap">
            <div className="cs-train-head-title-row">
              <span className="cs-train-emblem" aria-hidden="true">
                <UiIcon name="flask" size={14} />
              </span>
              <h2 className="cs-train-head-title">云端炼丹工坊</h2>
              <span className="cs-train-cloud-pill">ai-toolkit 云端优先</span>
              <span
                className="cs-train-lock-pill"
                title="启动训练始终需要你核对图集、费用与风险后手动审批，「自动直出」模式也不例外"
              >
                <UiIcon name="lock" size={12} />
                人工审批
              </span>
            </div>
            <p className="cs-train-head-sub">
              建议 20~40 张精选图 · 开训前检查显存与页文件 · 产物校验后自动保存
            </p>
          </div>
          <button
            type="button"
            className="cs-icon-head-btn"
            data-action="close-training-drawer"
            aria-label="关闭炼丹抽屉"
            onClick={() => store.closeTrainingDrawer()}
          >
            <UiIcon name="close" size={12} />
          </button>
        </header>

        {/* 2. Three-Stage Guided Stepper */}
        <nav className="cs-train-stepper" aria-label="炼丹三阶段流程">
          <button
            type="button"
            data-train-step="dataset"
            className={`cs-train-step-btn ${activeTab === 'dataset' ? 'cs-train-step-btn--active' : ''}`}
            onClick={() => store.setTrainingTab('dataset')}
          >
            <span className="cs-train-step-num">1</span>
            <span className="cs-train-step-text">图集与打标</span>
            <span className={`cs-train-step-badge ${countStatusClass}`}>{includedCount}张</span>
          </button>
          <button
            type="button"
            data-train-step="approval"
            className={`cs-train-step-btn ${activeTab === 'approval' ? 'cs-train-step-btn--active' : ''}`}
            onClick={() => store.setTrainingTab('approval')}
          >
            <span className="cs-train-step-num">2</span>
            <span className="cs-train-step-text">费用与风险审批</span>
            <span className="cs-train-step-badge">
              {session?.gridConfirmed ? '✓ 就绪' : '待确认'}
            </span>
          </button>
          <button
            type="button"
            data-train-step="progress"
            className={`cs-train-step-btn ${activeTab === 'progress' ? 'cs-train-step-btn--active' : ''}`}
            onClick={() => store.setTrainingTab('progress')}
          >
            <span className="cs-train-step-num">3</span>
            <span className="cs-train-step-text">训练与验收</span>
            <span className="cs-train-step-badge">
              {session?.status === 'completed'
                ? '✓ 完成'
                : isRunning
                  ? `${progressPct}%`
                  : '待启动'}
            </span>
          </button>
        </nav>

        <BundleExport key={session?.sessionId} store={store} confirmed={!!session?.gridConfirmed}/>
        {/* Error banner */}
        {training.lastErrorZh && (
          <div className="cs-train-error-bar" role="alert">
            <UiIcon name="alert" size={12} />
            <span>{training.lastErrorZh}</span>
          </div>
        )}

        {/* 3. Main Scrollable Stage Body */}
        <div className="cs-train-body">
          {!session ? (
            <div className="cs-train-empty-box">
              <p>{training.isLoading ? '正在初始化炼丹会话…' : '尚未创建炼丹会话。'}</p>
              <button
                type="button"
                className="cs-train-primary-btn"
                onClick={() => void store.updateTrainingSession({ createNew: true, baseArch: 'krea2' })}
              >
                <UiIcon name="plus" size={12} />
                新建云端炼丹会话
              </button>
            </div>
          ) : activeTab === 'dataset' ? (
            /* ==================== STAGE 1: DATASET CURATION & CAPTIONING ==================== */
            <section className="cs-train-stage" data-training-stage="dataset">
              {/* Target Base Arch + Trigger Word Config */}
              <div className="cs-train-config-card">
                <div className="cs-train-config-row">
                  <div className="cs-train-field-group">
                    <span className="cs-train-field-label">目标底座架构</span>
                    <div className="cs-train-arch-seg" role="group" aria-label="炼丹目标底座">
                      <button
                        type="button"
                        disabled={isRunning}
                        data-train-arch="krea2"
                        className={`cs-train-arch-btn ${session.baseArch === 'krea2' ? 'cs-train-arch-btn--krea2' : ''}`}
                        onClick={() => void store.updateTrainingSession({ baseArch: 'krea2' })}
                      >
                        Krea 2 · 自然语言
                      </button>
                      <button
                        type="button"
                        disabled={isRunning}
                        data-train-arch="illustrious"
                        className={`cs-train-arch-btn ${session.baseArch === 'illustrious' ? 'cs-train-arch-btn--illustrious' : ''}`}
                        onClick={() => void store.updateTrainingSession({ baseArch: 'illustrious' })}
                      >
                        Illustrious · 标签
                      </button>
                      <button type="button" disabled={isRunning} data-train-arch="flux"
                        className={`cs-train-arch-btn ${session.baseArch === 'flux' ? 'cs-train-arch-btn--krea2' : ''}`}
                        onClick={() => void store.updateTrainingSession({ baseArch: 'flux' })}>
                        FLUX.1
                      </button>
                    </div>
                  </div>

                  <div className="cs-train-field-group cs-train-field-group--grow">
                    <label className="cs-train-field-label" htmlFor="cs-train-trigger-input">
                      专属触发词 (Trigger Word)
                    </label>
                    <div className="cs-train-inline-input-row">
                      <input
                        id="cs-train-trigger-input"
                        name="train-trigger-word"
                        type="text"
                        className="cs-train-text-input cs-mono"
                        disabled={isRunning}
                        value={triggerDraft}
                        placeholder="如 cinema_neo_v1"
                        onChange={(e) => setTriggerDraft(e.target.value)}
                        onBlur={() => {
                          if (triggerDraft.trim() && triggerDraft.trim() !== session.triggerWord) {
                            void store.updateTrainingSession({ triggerWord: triggerDraft.trim() });
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="cs-train-mini-btn"
                        disabled={isRunning || session.images.length === 0}
                        title="把当前触发词统一写入所有图片的打标"
                        onClick={() =>
                          void (async () => {
                            if (triggerDraft.trim() && triggerDraft.trim() !== session.triggerWord) {
                              await store.updateTrainingSession({ triggerWord: triggerDraft.trim() });
                            }
                            await store.curateTrainingDataset({ action: 'batch_sync_trigger' });
                          })()
                        }
                      >
                        <UiIcon name="sparkle" size={12} />
                        同步打标
                      </button>
                    </div>
                  </div>
                </div>

                <div className="cs-train-slug-preview cs-mono">
                  保存位置：ComfyUI-Shared/models/loras/{session.baseArch}/{session.loraSlug}.safetensors
                </div>
              </div>

              {/* Multi-Source Ingestion Dropzone & Quick Collectors */}
              <div
                className={`cs-train-dropzone ${isDraggingOver ? 'cs-train-dropzone--over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!isRunning) setIsDraggingOver(true);
                }}
                onDragLeave={() => setIsDraggingOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(false);
                  if (!isRunning) {
                    void handleLocalFileList(e.dataTransfer.files);
                  }
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  hidden
                  onChange={(e) => {
                    void handleLocalFileList(e.target.files);
                    e.target.value = '';
                  }}
                />
                <div className="cs-train-drop-head">
                  <strong>添加训练图（建议 20~40 张高质量参考图）</strong>
                  <span className="cs-train-drop-hint">拖入本地 PNG / JPG / WebP，或一键联网补全</span>
                </div>
                <div className="cs-train-import-actions">
                  <button
                    type="button"
                    className="cs-train-source-btn"
                    disabled={isRunning || training.isImporting}
                    data-action="import-local-files"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <UiIcon name="upload" size={12} />
                    选择本地图片
                  </button>
                  <button
                    type="button"
                    className="cs-train-source-btn cs-train-source-btn--ai"
                    disabled={isRunning || training.isImporting}
                    data-action="import-ai-webref"
                    onClick={() =>
                      void store.importTrainingDataset({
                        mode: 'ai_web_ref',
                        query: triggerDraft.trim() || session.triggerWord,
                        count: 12,
                      })
                    }
                  >
                    {training.isImporting ? (
                      '采集中…'
                    ) : (
                      <>
                        <UiIcon name="globe" size={12} />
                        AI 联网参考图 (+12)
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    className="cs-train-source-btn cs-train-source-btn--synth"
                    disabled={isRunning || training.isImporting}
                    data-action="import-synth-multiview"
                    onClick={() =>
                      void store.importTrainingDataset({
                        mode: 'local_synth_multiview',
                        query: triggerDraft.trim() || session.triggerWord,
                        count: 8,
                      })
                    }
                  >
                    <UiIcon name="refresh" size={12} />
                    合成多角度补全 (+8)
                  </button>
                  <button
                    type="button"
                    className="cs-train-source-btn"
                    disabled={isRunning || training.isImporting}
                    onClick={() => setShowFolderInput((v) => !v)}
                  >
                    <UiIcon name="folder" size={12} />
                    本地目录
                  </button>
                </div>

                {showFolderInput && (
                  <div className="cs-train-folder-row">
                    <input
                      id="cs-train-folder-input"
                      name="train-folder-path"
                      type="text"
                      className="cs-train-text-input cs-mono"
                      value={folderPathDraft}
                      placeholder="图集目录（自动读取同名 .txt 打标）"
                      onChange={(e) => setFolderPathDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="cs-train-mini-btn"
                      disabled={isRunning || training.isImporting || !folderPathDraft.trim()}
                      onClick={() =>
                        void store.importTrainingDataset({
                          mode: 'local_folder',
                          folderPath: folderPathDraft.trim(),
                        })
                      }
                    >
                      扫描导入
                    </button>
                  </div>
                )}
              </div>

              {/* Dataset Progress & Target Range Bar */}
              <div className="cs-train-curation-bar">
                <div className="cs-train-curation-stats">
                  <span className={`cs-train-count-pill ${countStatusClass}`}>
                    已保留 {includedCount} / 共 {session.images.length} 张
                  </span>
                  <span className="cs-train-target-hint">
                    {includedCount === 0
                      ? '请先导入并勾选至少 1 张（建议 20~40 张）'
                      : includedCount < minRec
                        ? `距建议下限还差 ${minRec - includedCount} 张（仍可手动确认）`
                        : includedCount <= maxRec
                          ? '✓ 已在建议的 20~40 张范围内'
                          : '图片偏多，剔除重复角度可降低云端费用'}
                  </span>
                </div>
                {session.images.length > 0 && (
                  <div className="cs-train-curation-tools">
                    <button
                      type="button"
                      className="cs-train-mini-btn"
                      disabled={isRunning}
                      onClick={() =>
                        void store.curateTrainingDataset({ action: 'include_all', included: true })
                      }
                    >
                      全选保留
                    </button>
                  </div>
                )}
              </div>

              {/* Human Curation Grid */}
              {session.images.length === 0 ? (
                <div className="cs-train-grid-empty">
                  <p>
                    点击上方 <strong>「AI 联网参考图」</strong>、
                    <strong>「合成多角度补全」</strong> 或拖入本地图片，快速凑齐 20~40 张图并校对
                    {session.baseArch !== 'illustrious' ? '自然语言' : ' Danbooru 标签'} Caption。
                  </p>
                </div>
              ) : (
                <div className="cs-train-grid" data-training-curation-grid="true">
                  {session.images.map((img) => (
                    <DatasetImageCard
                      key={img.imageId}
                      image={img}
                      baseArch={session.baseArch}
                      disabled={isRunning}
                      resolveUrl={(u) => store.resolveAssetUrl(u)}
                      onToggleInclude={(imageId, included) =>
                        void store.curateTrainingDataset({
                          action: 'toggle_include',
                          imageId,
                          included,
                        })
                      }
                      onSaveCaption={(imageId, caption) =>
                        void store.curateTrainingDataset({
                          action: 'update_caption',
                          imageId,
                          caption,
                          captionVerified: true,
                        })
                      }
                      onRemove={(imageId) =>
                        void store.curateTrainingDataset({ action: 'remove_image', imageId })
                      }
                    />
                  ))}
                </div>
              )}
            </section>
          ) : activeTab === 'approval' ? (
            /* ==================== STAGE 2: APPROVAL SHEET + COST + HARDWARE PRECHECK ==================== */
            <section className="cs-train-stage" data-training-stage="approval">
              {/* Zero auto_run exemption notice */}
              <div className="cs-train-lock-banner" data-auto-run-guard="true">
                <span className="cs-train-lock-icon" aria-hidden="true">
                  <UiIcon name="lock" size={16} />
                </span>
                <div>
                  <strong>强制人工审批铁律（不受「自动直出」豁免）</strong>
                  <p>
                    {workspace.gateMode === 'auto_run'
                      ? '当前处于「自动直出」模式，但训练会产生云端费用或占用大量显存，仍需你核对下方信息与费用后手动审批。'
                      : '请核对目标底座、图片数量、预计耗时与云端费用，确认无误后手动审批开始训练。'}
                  </p>
                </div>
              </div>

              {!session.gridConfirmed && (
                <div className="cs-train-unconfirmed-banner">
                  <span><UiIcon name="alert" size={12} /> 图集尚未确认，确认后才能审批启动。</span>
                  <button
                    type="button"
                    className="cs-train-mini-btn"
                    onClick={() => store.setTrainingTab('dataset')}
                  >
                    ← 返回确认图集
                  </button>
                </div>
              )}

              {/* 4-Cell Key Metrics Grid (DESIGN_TOKENS.md §5.2) */}
              <div className="cs-train-metrics-grid" data-training-metrics-grid="true">
                <div className="cs-train-metric-cell">
                  <span className="cs-train-metric-label">目标底座</span>
                  <strong className="cs-train-metric-val">
                    {session.baseArch === 'flux' ? 'FLUX.1' : session.baseArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)'}
                  </strong>
                  <span className="cs-train-metric-sub cs-mono">{session.triggerWord}</span>
                </div>
                <div className="cs-train-metric-cell">
                  <span className="cs-train-metric-label">有效图片</span>
                  <strong className="cs-train-metric-val">{session.includedCount} 张</strong>
                  <span className="cs-train-metric-sub">
                    {session.gridConfirmed ? '✓ 图集已确认' : '待第 1 步确认'}
                  </span>
                </div>
                <div className="cs-train-metric-cell">
                  <span className="cs-train-metric-label">预计训练耗时</span>
                  <strong className="cs-train-metric-val">
                    约 {ticket?.estimatedMinutes ?? 28} 分钟
                  </strong>
                  <span className="cs-train-metric-sub cs-mono">
                    {session.steps} 步 · Rank {session.loraRank}
                  </span>
                </div>
                <div className="cs-train-metric-cell cs-train-metric-cell--cost">
                  <span className="cs-train-metric-label">云端预估费用</span>
                  <strong className="cs-train-metric-val cs-mono">
                    {formatCurrencyAmount(cost?.currency ?? 'USD', cost?.estimatedAmount)}
                    <span className="cs-train-currency-tag">{cost?.currency ?? 'USD'}</span>
                  </strong>
                  <span className="cs-train-metric-sub">{cost?.gpuSpec ?? 'RTX 4090 24GB'}</span>
                </div>
              </div>

              {/* Cloud Priority Adapter Panel */}
              <div
                className={`cs-train-cloud-panel ${!isLocalMode ? 'cs-train-cloud-panel--selected' : ''}`}
              >
                <div className="cs-train-panel-head">
                  <div>
                    <strong>
                      <UiIcon name="globe" size={12} />
                      云端 ai-toolkit 训练（推荐）
                    </strong>
                    <span className="cs-train-rec-tag">不占用本机显存与页文件</span>
                  </div>
                  {isLocalMode && (
                    <button
                      type="button"
                      className="cs-train-mini-btn cs-train-mini-btn--emerald"
                      onClick={() =>
                        void store.updateTrainingSession({ targetMode: 'cloud_ai_toolkit' })
                      }
                    >
                      切回云端优先
                    </button>
                  )}
                </div>

                <div className="cs-train-provider-grid">
                  {PROVIDER_OPTIONS.map((prov) => {
                    const selected = !isLocalMode && session.cloudProviderId === prov.id;
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        disabled={isRunning}
                        data-train-provider={prov.id}
                        className={`cs-train-provider-btn ${selected ? 'cs-train-provider-btn--active' : ''}`}
                        onClick={() =>
                          void store.updateTrainingSession({
                            targetMode: 'cloud_ai_toolkit',
                            cloudProviderId: prov.id,
                          })
                        }
                      >
                        <strong>{prov.shortLabel}</strong>
                        <span>{prov.badgeZh}</span>
                      </button>
                    );
                  })}
                </div>

                {session.cloudProviderId === 'custom_worker' && !isLocalMode && (
                  <div className="cs-train-folder-row">
                    <input
                      id="cs-train-custom-worker-url"
                      name="train-custom-worker-url"
                      type="url"
                      className="cs-train-text-input cs-mono"
                      value={customWorkerDraft}
                      placeholder="https://your-ai-toolkit-worker.example.com"
                      onChange={(e) => setCustomWorkerDraft(e.target.value)}
                      onBlur={() =>
                        void store.updateTrainingSession({ customWorkerUrl: customWorkerDraft.trim() })
                      }
                    />
                  </div>
                )}

                {/* Steps & Rank quick selectors */}
                <div className="cs-train-hyper-row">
                  <div className="cs-train-hyper-group">
                    <span className="cs-train-field-label">训练步数 Steps</span>
                    <div className="cs-train-chip-row">
                      {STEP_PRESETS_BY_ARCH[session.baseArch].map((st) => (
                        <button
                          key={st}
                          type="button"
                          disabled={isRunning}
                          className={`cs-train-chip-btn cs-mono ${session.steps === st ? 'cs-train-chip-btn--active' : ''}`}
                          onClick={() => void store.updateTrainingSession({ steps: st })}
                        >
                          {st}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="cs-train-hyper-group">
                    <span className="cs-train-field-label">LoRA Rank</span>
                    <div className="cs-train-chip-row">
                      {RANK_PRESETS.map((rk) => (
                        <button
                          key={rk}
                          type="button"
                          disabled={isRunning}
                          className={`cs-train-chip-btn cs-mono ${session.loraRank === rk ? 'cs-train-chip-btn--active' : ''}`}
                          onClick={() => void store.updateTrainingSession({ loraRank: rk })}
                        >
                          r{rk}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Itemized Cloud Cost Breakdown */}
                {cost && (
                  <div className="cs-train-cost-breakdown" data-cost-breakdown="true">
                    <div className="cs-train-cost-line">
                      <span>云端算力单价 ({cost.providerName})</span>
                      <span className="cs-mono">
                        {formatCurrencyAmount(cost.currency, cost.unitPricePerHour)} / 小时
                      </span>
                    </div>
                    <div className="cs-train-cost-line">
                      <span>预计训练计算费 ({ticket?.estimatedMinutes ?? 28} 分钟)</span>
                      <span className="cs-mono">
                        {formatCurrencyAmount(cost.currency, cost.computeAmount)}
                      </span>
                    </div>
                    <div className="cs-train-cost-line">
                      <span>临时存储与模型回传</span>
                      <span className="cs-mono">
                        {formatCurrencyAmount(cost.currency, cost.storageTransferAmount)}
                      </span>
                    </div>
                    <div className="cs-train-cost-line cs-train-cost-line--total">
                      <strong>预计总计费用</strong>
                      <strong className="cs-mono">
                        {formatCurrencyAmount(cost.currency, cost.estimatedAmount)} {cost.currency}
                      </strong>
                    </div>
                    {cost.billingNoteZh && (
                      <div className="cs-train-cost-note">{cost.billingNoteZh}</div>
                    )}
                  </div>
                )}

                {/* Collapsible ostris/ai-toolkit YAML preview */}
                <details className="cs-train-yaml-details">
                  <summary className="cs-train-yaml-summary">
                    <span>
                      <UiIcon name="layers" size={12} />
                      查看 ai-toolkit 训练配置（YAML）
                    </span>
                    <span className="cs-train-yaml-hint">点击展开</span>
                  </summary>
                  <div className="cs-train-yaml-toolbar">
                    <span className="cs-mono">train_config.yaml (ostris/ai-toolkit v1)</span>
                    <button
                      type="button"
                      className="cs-train-mini-btn"
                      onClick={() => handleCopyYaml(session.aiToolkitYaml)}
                    >
                      {copiedYaml ? '✓ 已复制' : '复制 YAML'}
                    </button>
                  </div>
                  <pre className="cs-train-yaml-pre cs-mono">{session.aiToolkitYaml}</pre>
                </details>
              </div>

              {/* Collapsed Local ROCm Reserved Accordion + RX 9070 XT 15.92GB + 8.7GB Pagefile Precheck */}
              <details
                className="cs-train-local-details"
                open={isLocalMode}
                data-local-risk-details="true"
              >
                <summary className="cs-train-local-summary">
                  <span>
                    <UiIcon name="cpu" size={12} />
                    高级：本机 ROCm 训练（RX 9070 XT 15.92GB 显存 + 8.7GB 页文件预检）
                  </span>
                  <span
                    className={`cs-train-risk-pill ${localRisk?.highOomRisk ? 'cs-train-risk-pill--critical' : 'cs-train-risk-pill--elevated'}`}
                  >
                    <UiIcon name="alert" size={11} />
                    {localRisk?.highOomRisk ? ' 显存不足风险高' : ' 显存/页文件负载高'}
                  </span>
                </summary>

                {localRisk && (
                  <div className="cs-train-local-body" data-local-risk-card="true">
                    <div className="cs-train-hw-meters">
                      <div className="cs-train-hw-row">
                        <span>RX 9070 XT 可用显存基线</span>
                        <strong className="cs-mono">
                          {formatBytesGb(localRisk.vramTotalBytes)} vs 峰值{' '}
                          {formatBytesGb(localRisk.estimatedPeakVramBytes, 1)}
                        </strong>
                      </div>
                      <div className="cs-train-meter-track">
                        <div
                          className={`cs-train-meter-fill ${localRisk.highOomRisk ? 'cs-train-meter-fill--danger' : 'cs-train-meter-fill--warn'}`}
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                ((localRisk.estimatedPeakVramBytes ?? localRisk.vramTotalBytes) /
                                  Math.max(1, localRisk.vramTotalBytes)) *
                                  100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>

                      <div className="cs-train-hw-row">
                        <span>预计溢出到页文件</span>
                        <strong className="cs-mono">
                          {formatBytesGb(localRisk.pagefileTotalBytes, 1)} vs 需求{' '}
                          {formatBytesGb(localRisk.estimatedPagefilePressureBytes, 1)}
                        </strong>
                      </div>
                      <div className="cs-train-meter-track">
                        <div
                          className={`cs-train-meter-fill ${localRisk.highOomRisk ? 'cs-train-meter-fill--danger' : 'cs-train-meter-fill--warn'}`}
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                ((localRisk.estimatedPagefilePressureBytes ?? 0) /
                                  Math.max(1, localRisk.pagefileTotalBytes)) *
                                  100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    </div>

                    <div
                      className={`cs-train-risk-alert ${localRisk.highOomRisk ? 'cs-train-risk-alert--critical' : 'cs-train-risk-alert--elevated'}`}
                    >
                      {localRisk.warningZh}
                    </div>

                    <div className="cs-train-local-actions">
                      <button
                        type="button"
                        className="cs-train-mini-btn cs-train-mini-btn--emerald"
                        onClick={() =>
                          void store.updateTrainingSession({ targetMode: 'cloud_ai_toolkit' })
                        }
                      >
                        <UiIcon name="shield" size={12} />
                        继续用云端训练（推荐）
                      </button>
                      <button
                        type="button"
                        data-action="select-local-rocm"
                        className={`cs-train-mini-btn ${isLocalMode ? 'cs-train-mini-btn--danger' : ''}`}
                        onClick={() =>
                          void store.updateTrainingSession({
                            targetMode: isLocalMode ? 'cloud_ai_toolkit' : 'local_rocm_reserved',
                          })
                        }
                      >
                        {isLocalMode ? '已选中本机预留模式' : '仍要选择本机预留模式'}
                      </button>
                    </div>

                    {isLocalMode && (
                      <label className="cs-train-risk-ack-check">
                        <input
                          id="cs-train-ack-local-risk"
                          name="train-ack-local-risk"
                          type="checkbox"
                          checked={acknowledgedLocalRisk}
                          onChange={(e) => setAcknowledgedLocalRisk(e.target.checked)}
                        />
                        <span>
                          我已了解 RX 9070 XT 15.92GB 显存与 8.7GB 页文件可能不足、训练易崩溃（OOM）的风险，仅导出配置与图集供本机 ROCm 自行训练。
                        </span>
                      </label>
                    )}
                  </div>
                )}
              </details>
            </section>
          ) : (
            /* ==================== STAGE 3: TRAINING PROGRESS + ARTIFACT VERIFY + ONE-CLICK CANVAS ==================== */
            <section className="cs-train-stage" data-training-stage="progress">
              <div className="cs-train-progress-card">
                <div className="cs-train-progress-head">
                  <div>
                    <span className={`cs-train-status-pill cs-train-status-pill--${session.status}`}>
                      {formatStatusLabelZh(session.status)}
                    </span>
                    <strong className="cs-train-progress-title">{session.title}</strong>
                  </div>
                  {isRunning && (
                    <button
                      type="button"
                      data-action="cancel-training-job"
                      className="cs-train-mini-btn cs-train-mini-btn--danger"
                      onClick={() => void store.cancelTrainingJob()}
                    >
                      {session.status === 'cancelling' ? '重试中止训练' : '中止训练'}
                    </button>
                  )}
                </div>

                {session.status === 'cancelling' && (
                  <div
                    className="cs-train-risk-alert cs-train-risk-alert--critical"
                    role="alert"
                    data-training-cancel-alert="true"
                  >
                    {session.errorZh ??
                      '已发送中止指令，正在等待云端确认停止计费（确认前不会显示为已取消）。'}
                  </div>
                )}

                <div className="cs-train-progress-bar-wrap">
                  <div className="cs-train-progress-track">
                    <div
                      className={`cs-train-progress-fill ${session.status === 'completed' ? 'cs-train-progress-fill--done' : session.status === 'failed' ? 'cs-train-progress-fill--err' : ''}`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <span className="cs-mono cs-train-progress-pct">{progressPct}%</span>
                </div>

                <div className="cs-train-telemetry-chips cs-mono">
                  <span>
                    Step {session.progressStep}/{session.totalSteps}
                  </span>
                  {session.currentLoss !== null && (
                    <span>Loss {session.currentLoss.toFixed(4)}</span>
                  )}
                  {session.etaSeconds !== null && session.etaSeconds > 0 && (
                    <span>ETA ~{Math.max(1, Math.round(session.etaSeconds / 60))}m</span>
                  )}
                  {session.remoteJobId && <span>Job {session.remoteJobId}</span>}
                </div>
              </div>

              {/* Verified .safetensors Artifact + One-Click Verification Canvas */}
              {session.status === 'completed' && session.artifact && (
                <div className="cs-train-artifact-card" data-training-artifact-card="true">
                  <div className="cs-train-artifact-head">
                    {session.artifact.superseded ? (
                      <span
                        className="cs-train-superseded-badge cs-mono"
                        data-artifact-superseded="true"
                      >
                        <UiIcon name="alert" size={11} /> 同名模型已被新训练结果替换（已失效）
                      </span>
                    ) : (
                      <span className="cs-train-safe-badge cs-mono">
                        ✓ .safetensors 格式与 SHA-256 校验通过
                      </span>
                    )}
                    <span className="cs-train-arch-mini">
                      {session.artifact.baseArch === 'flux' ? 'FLUX.1' : session.artifact.baseArch === 'krea2' ? 'KREA 2' : 'ILLUSTRIOUS'}
                    </span>
                  </div>

                  <div className="cs-train-artifact-path cs-mono">
                    ComfyUI-Shared/models/loras/{session.artifact.relativeLoraPath}
                  </div>

                  <div className="cs-train-artifact-meta cs-mono">
                    <span>体积：{formatBytesHuman(session.artifact.sizeBytes)}</span>
                    <span>SHA-256：{session.artifact.sha256.slice(0, 14)}…</span>
                    <span>触发词：{session.artifact.triggerWord}</span>
                  </div>

                  {session.artifact.superseded ? (
                    <div className="cs-train-superseded-note">
                      磁盘上的同名文件已被新会话（{session.artifact.supersededBySessionId ?? 'newer'}）覆盖。为避免误用旧模型，已禁止从此会话生成验收画布。
                    </div>
                  ) : null}

                  <button
                    type="button"
                    className="cs-train-verify-btn"
                    data-action="build-verification-canvas"
                    disabled={training.isBuildingCanvas || session.artifact.superseded === true}
                    onClick={() => void store.buildTrainingVerificationCanvas(0.8)}
                  >
                    {session.artifact.superseded ? (
                      '模型已被同名新文件替换，无法生成'
                    ) : training.isBuildingCanvas ? (
                      '正在组装验收画布…'
                    ) : (
                      <>
                        <UiIcon name="sparkle" size={12} />
                        一键生成含触发词验收画布（中档安全预设）
                      </>
                    )}
                  </button>
                </div>
              )}

              {/* Log Tail Console */}
              <div className="cs-train-log-wrap">
                <div className="cs-train-log-head">
                  <span>训练与安全校验日志</span>
                  <span className="cs-mono">{session.logTail.length} 行</span>
                </div>
                <pre className="cs-train-log-box cs-mono">
                  {session.logTail.length > 0
                    ? session.logTail.join('\n')
                    : '尚未启动云端训练。请先在第 1 步筛选图集并在第 2 步完成人工审批。'}
                </pre>
              </div>
            </section>
          )}
        </div>

        {/* 4. Sticky Bottom Action Bar */}
        {session && (
          <footer className="cs-train-footer">
            {activeTab === 'dataset' ? (
              <>
                <span className="cs-train-footer-note">
                  {session.gridConfirmed
                    ? '✓ 图集已确认，可以核对审批单了'
                    : '确认图集后进入审批单，需你手动批准才会开始训练'}
                </span>
                <button
                  type="button"
                  className="cs-train-primary-btn"
                  data-action="confirm-dataset-grid"
                  disabled={isRunning || training.isLoading || session.includedCount === 0}
                  onClick={() => void store.confirmTrainingDatasetGrid()}
                >
                  <UiIcon name="check" size={12} />
                  确认图集，下一步
                  <UiIcon name="chevron-right" size={12} />
                </button>
              </>
            ) : activeTab === 'approval' ? (
              <>
                <button
                  type="button"
                  className="cs-train-secondary-btn"
                  onClick={() => store.setTrainingTab('dataset')}
                >
                  ← 返回改图集
                </button>
                <button
                  type="button"
                  className={`cs-train-primary-btn ${isLocalMode ? 'cs-train-primary-btn--danger' : ''}`}
                  data-action="approve-start-training"
                  disabled={!canApprove}
                  onClick={() =>
                    void store.approveAndStartTraining({ acknowledgedLocalRisk })
                  }
                >
                  {training.isSubmittingApproval ? (
                    '正在提交审批…'
                  ) : isLocalMode ? (
                    <>
                      <UiIcon name="alert" size={12} />
                      已知风险 · 导出本机训练配置
                    </>
                  ) : (
                    <>
                      <UiIcon name="lock" size={12} />
                      {`批准并开始云端训练 (${formatCurrencyAmount(cost?.currency ?? 'USD', cost?.estimatedAmount)})`}
                    </>
                  )}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="cs-train-secondary-btn"
                  disabled={isRunning}
                  onClick={() =>
                    void store.updateTrainingSession({
                      createNew: true,
                      baseArch: session.baseArch,
                    })
                  }
                >
                  <UiIcon name="plus" size={12} />
                  新建下一炉炼丹
                </button>
                <button
                  type="button"
                  className="cs-train-secondary-btn"
                  onClick={() => store.closeTrainingDrawer()}
                >
                  关闭抽屉
                </button>
              </>
            )}
          </footer>
        )}
      </aside>
    </div>
  );
}

export function BundleExport({store,confirmed}:{store:TrainingStudioDrawerProps['store'];confirmed:boolean}) {
  const [bundle,setBundle]=useState<import('../../shared/types.js').ColabBundle>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  return <div className="cs-w4 cs-bundle">
    <button disabled={!confirmed || busy} onClick={async ()=>{
      setBusy(true);setMessage('');setBundle(undefined);
      try { setBundle(await store.exportColabBundle()); }
      catch(error) { setMessage(String(error)); }
      finally { setBusy(false); }
    }}>导出 Colab / AutoDL 免公网离线炼丹包 (.zip)</button>
    {!confirmed && '请先完成上方人工网格筛图确认'}
    {message}
    {confirmed && bundle && <div className="cs-mono">{bundle.localPath}
      <button onClick={()=>void navigator.clipboard.writeText(bundle.localPath).then(()=>setMessage('路径已复制'),e=>setMessage(String(e)))}>复制路径</button>
      {(bundle.sizeBytes/1048576).toFixed(2)} MB · SHA-256 {bundle.sha256.slice(0,16)}
      <details><summary>包内清单 · Colab 自动释放实例锁</summary>{bundle.files.join(' · ')}</details>
    </div>}
  </div>;
}
