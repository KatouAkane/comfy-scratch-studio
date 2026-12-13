import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  areArchitecturesCompatible,
  inferWorkspaceChainArch,
  type LoraCandidateCard,
  type LoraSourceId,
  type ModelArch,
} from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface LoraSearchDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

const SOURCE_LABELS: Readonly<Record<LoraSourceId, { readonly name: string; readonly regionZh: string }>> = {
  modelscope: { name: 'ModelScope 魔搭', regionZh: '国内直连' },
  liblib: { name: 'LiblibAI 哩布', regionZh: '国内直连' },
  civitai: { name: 'Civitai', regionZh: '海外源' },
  huggingface: { name: 'HuggingFace', regionZh: '海外源' },
};

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '体积待确认';
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

function resolveCoverSrc(
  candidate: LoraCandidateCard,
  resolveUrl: (rawUrl: string) => string,
): string | null {
  const raw = candidate.coverUrl.trim();
  if (!raw) return null;
  if (raw.startsWith('data:') || raw.startsWith('blob:')) {
    return raw;
  }
  if (raw.startsWith('comfy-scratch/') || raw.startsWith('/')) {
    return resolveUrl(raw);
  }
  if (/^https?:\/\//i.test(raw)) {
    return resolveUrl(`comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(candidate.candidateId)}`);
  }
  return null;
}

function LoraCoverThumb({
  candidate,
  resolveUrl,
  large = false,
}: {
  readonly candidate: LoraCandidateCard;
  readonly resolveUrl: (rawUrl: string) => string;
  readonly large?: boolean;
}): React.ReactElement {
  const [failed, setFailed] = useState(false);
  const src = useMemo(() => resolveCoverSrc(candidate, resolveUrl), [candidate, resolveUrl]);

  useEffect(() => {
    setFailed(false);
  }, [candidate.candidateId, src]);

  const sourceMeta = SOURCE_LABELS[candidate.source];
  const isDomestic = candidate.source === 'modelscope' || candidate.source === 'liblib';

  return (
    <div
      className={`cs-lora-cover ${large ? 'cs-lora-cover--lg' : ''} cs-lora-cover--${candidate.arch}`}
    >
      {src && !failed ? (
        <img
          src={src}
          alt={`${candidate.title} 封面预览`}
          className="cs-lora-cover-img"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="cs-lora-cover-fallback" aria-hidden="true">
          <span className="cs-lora-cover-glyph">◈</span>
          <span className="cs-lora-cover-arch cs-mono">
            {candidate.arch === 'flux' ? 'FLUX.1' : candidate.arch === 'krea2'
              ? 'KREA 2'
              : candidate.arch === 'illustrious'
                ? 'ILLUSTRIOUS'
                : 'LORA'}
          </span>
        </div>
      )}
      <span className={`cs-lora-source-tag ${isDomestic ? 'cs-lora-source-tag--cn' : 'cs-lora-source-tag--intl'}`}>
        {sourceMeta.name}
      </span>
      <span className="cs-lora-ext-tag cs-mono" title="仅允许 .safetensors 白名单格式">
        ✓ .safetensors
      </span>
    </div>
  );
}

/**
 * Multi-source LoRA discovery & manual confirmation drawer
 * (PROJECT_RULES.md §4.1, ARCHITECTURE.md §6, DESIGN_TOKENS.md §5.2).
 */
export function LoraSearchDrawer({
  store,
  snapshot,
}: LoraSearchDrawerProps): React.ReactElement | null {
  const { lora, workspace } = snapshot;
  const [local,setLocal] = useState(false);
  const [query,setQuery] = useState('');
  const [items,setItems] = useState<import('../../shared/types.js').LocalInspectItem[]>([]);
  const [notice,setNotice] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmMountChecked, setConfirmMountChecked] = useState(true);
  const [confirmStrength, setConfirmStrength] = useState(0.75);
  const [isConfirmSubmitting, setIsConfirmSubmitting] = useState(false);

  const chainArch = useMemo(() => inferWorkspaceChainArch(workspace), [workspace]);

  useEffect(()=>{
    if (!local || !lora.open) return;
    let live = true;
    setItems([]);
    setNotice('正在读取本机模型…');
    void store.inspectLocal(chainArch).then(data=>{
      if (live) { setItems(data); setNotice(data.length ? '' : '暂无本机模型'); }
    },error=>{ if(live) setNotice(String(error)); });
    return ()=>{live=false};
  },[store,chainArch,local,lora.open]);

  const confirmingCandidate = useMemo(
    () =>
      lora.confirmingCandidateId
        ? lora.candidates.find((c) => c.candidateId === lora.confirmingCandidateId) ?? null
        : null,
    [lora.candidates, lora.confirmingCandidateId],
  );

  const confirmingArchCompatible = useMemo(() => {
    if (!confirmingCandidate) return false;
    if (confirmingCandidate.incompatibleBase) return false;
    return areArchitecturesCompatible(
      confirmingCandidate.arch,
      ['krea2', 'illustrious', 'flux', 'universal'],
      chainArch,
    );
  }, [chainArch, confirmingCandidate]);

  useEffect(() => {
    if (confirmingCandidate) {
      setConfirmMountChecked(confirmingArchCompatible);
      setConfirmStrength(0.75);
    }
  }, [confirmingCandidate, confirmingArchCompatible]);

  // Escape closes confirmation modal first, then drawer
  useEffect(() => {
    if (!lora.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (lora.confirmingCandidateId) {
        store.openLoraConfirmTicket(null);
      } else {
        store.closeLoraDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lora.open, lora.confirmingCandidateId, store]);

  const handleCopyTriggers = useCallback((id: string, triggerWords: readonly string[]) => {
    const joined = triggerWords.join(', ');
    if (!joined) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(joined).catch(() => {});
    }
    setCopiedId(id);
    setTimeout(() => {
      setCopiedId((prev) => (prev === id ? null : prev));
    }, 1800);
  }, []);

  const handleSubmitSearch = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      void store.searchLoras();
    },
    [store],
  );

  const handleConfirmDownload = useCallback(async () => {
    if (!confirmingCandidate || isConfirmSubmitting) return;
    setIsConfirmSubmitting(true);
    try {
      await store.confirmAndDownloadLora(confirmingCandidate.candidateId, {
        mountToCanvas: confirmingArchCompatible && confirmMountChecked,
        strengthModel: confirmStrength,
      });
    } finally {
      setIsConfirmSubmitting(false);
    }
  }, [
    confirmingCandidate,
    isConfirmSubmitting,
    store,
    confirmingArchCompatible,
    confirmMountChecked,
    confirmStrength,
  ]);

  if (!lora.open) return null;

  const activeFilterArch: ModelArch =
    lora.archFilter === 'auto' ? chainArch : lora.archFilter;

  const localDisplayList =
    lora.localMatches.length > 0 ? lora.localMatches : lora.allLocalLoras;

  const trendingTimeLabel = (() => {
    if (!lora.trending.cachedAt) return null;
    const d = new Date(lora.trending.cachedAt);
    return Number.isNaN(d.getTime())
      ? null
      : d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  })();

  return (
    <div
      className="cs-lora-drawer-backdrop"
      role="presentation"
      data-lora-drawer-backdrop="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          store.closeLoraDrawer();
        }
      }}
    >
      <aside
        className="cs-lora-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="多源搜 LoRA 与封面确认下载抽屉"
        data-lora-drawer="true"
      >
        {/* 1. Drawer Header */}
        <header className="cs-lora-drawer-head">
          <div className="cs-lora-head-title-wrap">
            <div className="cs-lora-head-title-row">
              <span className="cs-lora-emblem" aria-hidden="true">
                <UiIcon name="lora" size={14} />
              </span>
              <h2 className="cs-lora-head-title">多源搜 LoRA</h2>
              <span className="cs-lora-safe-pill cs-mono" title="仅允许 .safetensors 白名单格式">
                ✓ 仅 .safetensors
              </span>
              <span className="cs-lora-lock-pill" title="下载 LoRA 始终需要你核对封面并确认，自动直出模式下也一样">
                <UiIcon name="lock" size={12} />
                人工确认
              </span>
            </div>
            <p className="cs-lora-head-sub">
              先检测网络连通性 · 确认后保存到 <code className="cs-mono">ComfyUI-Shared/models/loras</code> 并自动接入画布
            </p>
          </div>
          <button
            type="button"
            className="cs-icon-head-btn"
            data-action="close-lora-drawer"
            aria-label="关闭多源搜 LoRA 抽屉"
            onClick={() => store.closeLoraDrawer()}
          >
            <UiIcon name="close" size={12} />
          </button>
        </header>

        <div className="cs-w4" role="tablist">
          <button role="tab" aria-selected={!local} onClick={()=>setLocal(false)}>多源搜索</button>
          <button role="tab" aria-selected={local} onClick={()=>setLocal(true)}>本机已装自省</button>
        </div>
        {local ? <div className="cs-w4 cs-local-models">
          <input placeholder="按文件名或触发词过滤" value={query} onChange={e=>setQuery(e.target.value)}/>
          {notice}
          {items.filter(item=>[item.filename,...item.triggerWords].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
            .map(item=><LocalLoraItem key={item.filename} item={item} store={store} arch={chainArch}/>)}
        </div> : <>
        {/* 2. Search Bar & Filters */}
        <form className="cs-lora-search-section" onSubmit={handleSubmitSearch}>
          <div className="cs-lora-search-row">
            <input
              type="text"
              className="cs-lora-search-input"
              data-lora-search-input="true"
              aria-label="搜索 LoRA 关键词"
              placeholder="关键词，如 Kodak 500T / 细腻笔触"
              value={lora.query}
              onChange={(e) => store.setLoraQuery(e.target.value)}
            />
            <button
              type="submit"
              className="cs-lora-search-btn"
              data-action="lora-run-search"
              disabled={lora.isSearching}
            >
              {lora.isSearching ? (
                '检索中…'
              ) : (
                <>
                  <UiIcon name="search" size={12} />
                  搜索
                </>
              )}
            </button>
          </div>

          <div className="cs-lora-filter-row">
            <div className="cs-lora-filter-group" role="group" aria-label="目标底座筛选">
              {(
                [
                  { id: 'auto', label: `跟随画布 (${chainArch === 'flux' ? 'FLUX.1' : chainArch === 'krea2' ? 'Krea 2' : 'Illustrious'})` },
                  { id: 'krea2', label: 'Krea 2' },
                  { id: 'flux', label: 'FLUX.1' },
                  { id: 'illustrious', label: 'Illustrious' },
                  { id: 'universal', label: '全部底座' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-lora-arch-filter={opt.id}
                  aria-pressed={lora.archFilter === opt.id}
                  className={`cs-lora-chip-btn ${lora.archFilter === opt.id ? 'cs-lora-chip-btn--active' : ''}`}
                  onClick={() => store.setLoraArchFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="cs-lora-scope-group" role="group" aria-label="检索源范围">
              <button
                type="button"
                data-lora-scope="all"
                aria-pressed={!lora.domesticOnly}
                className={`cs-lora-chip-btn ${!lora.domesticOnly ? 'cs-lora-chip-btn--active' : ''}`}
                onClick={() => store.setLoraDomesticOnly(false, true)}
              >
                <UiIcon name="globe" size={12} />
                全网多源
              </button>
              <button
                type="button"
                data-lora-scope="domestic"
                aria-pressed={lora.domesticOnly}
                className={`cs-lora-chip-btn ${lora.domesticOnly ? 'cs-lora-chip-btn--domestic-active' : ''}`}
                onClick={() => store.setLoraDomesticOnly(true, true)}
              >
                仅国内源
              </button>
              <button
                type="button"
                className="cs-lora-chip-btn"
                data-action="lora-reprobe"
                disabled={lora.isProbing}
                title="重新检测各下载源与代理是否可连通（约 1.5 秒）"
                onClick={() => void store.probeLoraConnectivity(lora.domesticOnly)}
              >
                {lora.isProbing ? (
                  '检测中…'
                ) : (
                  <>
                    <UiIcon name="refresh" size={12} />
                    检测网络
                  </>
                )}
              </button>
            </div>
          </div>
        </form>

        {/* 3. 1500ms Preflight Connectivity Strip & Proxy Alert Banner */}
        <div className="cs-lora-body-scroll">
          {lora.proxyProbe && (
            <section className="cs-lora-probe-section" aria-label="下载源连通性检测结果">
              <div className="cs-lora-probe-pills">
                {(lora.proxyProbe.sources ?? []).map((src) => {
                  const meta = SOURCE_LABELS[src.source];
                  return (
                    <span
                      key={src.source}
                      data-probe-source={src.source}
                      data-probe-reachable={String(src.reachable)}
                      className={`cs-lora-probe-pill ${
                        src.reachable ? 'cs-lora-probe-pill--ok' : 'cs-lora-probe-pill--fail'
                      }`}
                      title={src.error ? `${meta.name}: ${src.error}` : `${meta.name} 已连通 (${src.latencyMs}ms)`}
                    >
                      <span className="cs-lora-probe-dot" aria-hidden="true" />
                      <span>{meta.name.split(' ')[0]}</span>
                      <span className="cs-mono">
                        {src.reachable ? `${src.latencyMs}ms` : '未连通'}
                      </span>
                    </span>
                  );
                })}
                {lora.domesticOnly && (
                  <span className="cs-lora-probe-pill cs-lora-probe-pill--cn">
                    已切换为仅国内源
                  </span>
                )}
              </div>

              {lora.proxyProbe.requiresProxyNotice && (
                <div
                  className="cs-lora-proxy-alert"
                  role="alert"
                  data-lora-proxy-alert="true"
                >
                  <div className="cs-lora-proxy-alert-text">
                    <strong>
                      <UiIcon name="alert" size={12} />
                      连接 Civitai / HuggingFace 需要开启代理
                    </strong>
                    <span>
                      {lora.proxyProbe.noticeZh ??
                        '暂时连不上海外源，可在插件设置中填写代理地址（proxyUrl），或直接改搜国内源。'}
                    </span>
                  </div>
                  <div className="cs-lora-proxy-alert-actions">
                    <button
                      type="button"
                      className="cs-lora-domestic-cta"
                      data-action="lora-switch-domestic"
                      onClick={() => void store.switchToDomesticOnlyAndSearch()}
                    >
                      <UiIcon name="globe" size={12} />
                      一键仅搜国内源（ModelScope / LiblibAI）
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {lora.lastErrorZh && (
            <div className="cs-lora-error-banner" role="alert">
              <UiIcon name="alert" size={12} /> {lora.lastErrorZh}
            </div>
          )}

          {/* 4. Local ComfyUI-Shared .safetensors Quick Mount Section */}
          {localDisplayList.length > 0 && (
            <section className="cs-lora-local-section" aria-label="本地已安装 LoRA">
              <div className="cs-lora-section-head">
                <strong>
                  <UiIcon name="folder" size={12} />
                  本地已有 LoRA ({localDisplayList.length})
                </strong>
                <span className="cs-lora-section-hint">点击即可接入当前积木画布</span>
              </div>
              <div className="cs-lora-local-list">
                {localDisplayList.slice(0, 8).map((relPath) => {
                  const lower = relPath.toLowerCase();
                  const inferredArch: ModelArch = lower.includes('flux') ? 'flux' : lower.includes('krea2')
                    ? 'krea2'
                    : lower.includes('illustrious')
                      ? 'illustrious'
                      : activeFilterArch;
                  const compat = areArchitecturesCompatible(
                    inferredArch,
                    ['krea2', 'illustrious', 'flux', 'universal'],
                    chainArch,
                  );
                  return (
                    <div key={relPath} className="cs-lora-local-row">
                      <div className="cs-lora-local-meta">
                        <span
                          className={`cs-lora-arch-mini cs-lora-arch-mini--${inferredArch}`}
                        >
                          {inferredArch === 'flux' ? 'FLUX.1' : inferredArch === 'krea2'
                            ? 'KREA 2'
                            : inferredArch === 'illustrious'
                              ? 'ILLU'
                              : '通用'}
                        </span>
                        <code className="cs-lora-local-name cs-mono" title={relPath}>
                          {relPath}
                        </code>
                      </div>
                      <button
                        type="button"
                        className="cs-lora-mount-btn"
                        disabled={!compat}
                        title={
                          compat
                            ? '立即挂载到当前 Scratch 画布'
                            : `底座不匹配：与当前 ${chainArch === 'flux' ? 'FLUX.1' : chainArch === 'krea2' ? 'Krea 2' : 'Illustrious'} 画布不兼容`
                        }
                        onClick={() =>
                          void store.mountLocalLora(relPath, {
                            arch: inferredArch,
                          })
                        }
                      >
                        {compat ? '＋ 挂载' : '底座不匹配'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 5. v0.2.3 Wave 2B: Trending character / style feed (metadata only, manual confirm) */}
          <section className="cs-lora-trending-section" aria-label="热门角色与画风速递" data-lora-trending="true">
            <div className="cs-lora-section-head cs-lora-trending-head">
              <strong>
                <UiIcon name="trending" size={12} />
                热门速递
              </strong>
              <div className="cs-lora-trending-tabs" role="tablist" aria-label="榜单分类">
                {(
                  [
                    { id: 'character', label: '角色榜' },
                    { id: 'style', label: '画风榜' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={lora.trending.category === tab.id}
                    data-lora-trending-tab={tab.id}
                    className={`cs-lora-trending-tab ${lora.trending.category === tab.id ? 'cs-lora-trending-tab--active' : ''}`}
                    onClick={() => store.setLoraTrendingCategory(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="cs-lora-chip-btn cs-lora-trending-refresh"
                data-action="lora-trending-refresh"
                disabled={lora.trending.isLoading}
                title="重新联网拉取榜单（平时 6 小时内读缓存，不重复联网）"
                onClick={() => void store.refreshLoraTrending({ force: true })}
              >
                <UiIcon name="refresh" size={12} />
                {lora.trending.isLoading ? '拉取中…' : '刷新'}
              </button>
            </div>
            <div className="cs-lora-trending-meta">
              {trendingTimeLabel ? `${lora.trending.fromCache ? '缓存于' : '更新于'} ${trendingTimeLabel} · ` : ''}
              只拉取封面与介绍，下载前仍需你核对封面并确认
            </div>
            {lora.trending.proxyRequiredNotice && (
              <div className="cs-lora-trending-proxy" role="note">
                <UiIcon name="globe" size={12} />
                海外源需要开启代理，当前优先展示 ModelScope / LiblibAI 国内源榜单
              </div>
            )}
            {lora.trending.lastErrorZh && (
              <div className="cs-lora-trending-error" role="alert">
                <UiIcon name="alert" size={12} />
                {lora.trending.lastErrorZh}
              </div>
            )}
            {lora.trending.candidates.length === 0 ? (
              <div className="cs-lora-trending-empty">
                {lora.trending.isLoading
                  ? '正在拉取热门榜单…'
                  : lora.trending.loadedKey
                    ? '暂时没有与当前画布底座匹配的热门 LoRA，可以点「刷新」或切换底座筛选'
                    : '打开抽屉后会自动拉取角色 / 画风热榜'}
              </div>
            ) : (
              <div className="cs-lora-trending-strip" role="list">
                {lora.trending.candidates.slice(0, 10).map((card, idx) => {
                  const live = lora.candidates.find((c) => c.candidateId === card.candidateId);
                  const state = live?.downloadState ?? card.downloadState ?? 'pending_confirmation';
                  const busy = state === 'downloading' || state === 'verifying';
                  const compatible = areArchitecturesCompatible(
                    card.arch,
                    ['krea2', 'illustrious', 'flux', 'universal'],
                    chainArch,
                  );
                  return (
                    <article
                      key={card.candidateId}
                      role="listitem"
                      className={`cs-lora-trend-card ${!compatible ? 'cs-lora-trend-card--warn' : ''}`}
                      data-lora-trending-card={card.candidateId}
                    >
                      <span className="cs-lora-trend-rank cs-mono" aria-label={`第 ${idx + 1} 名`}>
                        {idx + 1}
                      </span>
                      <LoraCoverThumb candidate={card} resolveUrl={(u) => store.resolveAssetUrl(u)} />
                      <div className="cs-lora-trend-info">
                        <h4 className="cs-lora-trend-title" title={card.title}>
                          {card.title}
                        </h4>
                        <div className="cs-lora-trend-badges">
                          <span className={`cs-lora-arch-badge cs-lora-arch-badge--${card.arch}`}>
                            {card.arch === 'flux' ? 'FLUX.1' : card.arch === 'krea2' ? 'KREA 2' : card.arch === 'illustrious' ? 'ILLUSTRIOUS' : '通用'}
                          </span>
                          <span className="cs-lora-size-chip cs-mono">{formatFileSize(card.sizeBytes)}</span>
                        </div>
                        {card.triggerWords.length > 0 && (
                          <div className="cs-lora-trend-triggers cs-mono" title={card.triggerWords.join(', ')}>
                            {card.triggerWords.slice(0, 2).join(', ')}
                          </div>
                        )}
                        <button
                          type="button"
                          className="cs-lora-trend-confirm"
                          data-action="lora-trending-confirm"
                          disabled={state === 'installed' || busy}
                          onClick={() => store.openTrendingConfirmTicket(card.candidateId)}
                        >
                          <UiIcon name={state === 'installed' ? 'check' : 'eye-check'} size={11} />
                          {state === 'installed' ? '已保存' : busy ? '下载中…' : '核对封面后下载'}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* 6. Multi-Source Remote Candidates (3:4 Cover + Base + Triggers + Size + Manual Confirm) */}
          <section className="cs-lora-results-section" aria-label="多源在线候选 LoRA">
            <div className="cs-lora-section-head">
              <strong>
                <UiIcon name="lora" size={12} />
                在线候选 ({lora.candidates.length})
              </strong>
              <span className="cs-lora-section-hint">
                {lora.searchedSources.length > 0
                  ? `来源：${lora.searchedSources.map((s) => SOURCE_LABELS[s].name.split(' ')[0]).join(' · ')}`
                  : '输入关键词后点击搜索，或点击「一键仅搜国内源」'}
              </span>
            </div>

            {lora.candidates.length === 0 && !lora.isSearching && (
              <div className="cs-lora-empty">
                <div className="cs-lora-empty-icon" aria-hidden="true">
                  {lora.searchedAt &&
                  (lora.proxyProbe?.domesticReachable === false || lora.sourceErrors.length > 0)
                    ? <UiIcon name="alert" size={22} />
                    : '◈'}
                </div>
                <p>
                  {!lora.searchedAt
                    ? '输入关键词搜索 ModelScope / LiblibAI / Civitai / HuggingFace，全部候选均需人工核对封面与底座后才会下载。'
                    : lora.proxyProbe?.domesticReachable === false ||
                        (lora.searchedSources.length === 0 && lora.sourceErrors.length > 0)
                      ? `无法连接下载源：${lora.sourceErrors.map((e) => `${e.source}: ${e.message}`).join('；') || '网络或本机代理异常'}。这并不代表没有匹配结果，请检查代理或 HTTPS 拦截设置。`
                      : lora.sourceErrors.length > 0
                        ? `部分下载源暂时不可用（${lora.sourceErrors.map((e) => e.source).join(' / ')}），其余来源没有找到匹配的 .safetensors。`
                        : '没有找到匹配的 .safetensors，试试更简短的关键词或切换底座筛选。'}
                </p>
                <div className="cs-lora-empty-actions">
                  <button
                    type="button"
                    className="cs-lora-search-btn"
                    onClick={() => void store.searchLoras({ query: lora.query || 'film' })}
                  >
                    <UiIcon name="search" size={12} />
                    搜索推荐 LoRA
                  </button>
                </div>
              </div>
            )}

            <div className="cs-lora-card-list">
              {lora.candidates.map((card) => {
                const progress = lora.downloadsByCandidateId[card.candidateId];
                const state = card.downloadState ?? 'pending_confirmation';
                const archCompatibleWithCanvas =
                  !card.incompatibleBase &&
                  areArchitecturesCompatible(
                    card.arch,
                    ['krea2', 'illustrious', 'flux', 'universal'],
                    chainArch,
                  );
                const pct =
                  progress && progress.totalBytes > 0
                    ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
                    : state === 'verifying'
                      ? 95
                      : 0;

                return (
                  <article
                    key={card.candidateId}
                    data-lora-candidate={card.candidateId}
                    data-lora-source={card.source}
                    data-lora-state={state}
                    className={`cs-lora-card ${!archCompatibleWithCanvas ? 'cs-lora-card--warn' : ''}`}
                  >
                    <LoraCoverThumb candidate={card} resolveUrl={(u) => store.resolveAssetUrl(u)} />

                    <div className="cs-lora-card-info">
                      <div className="cs-lora-card-top">
                        <h3 className="cs-lora-card-title" title={card.title}>
                          {card.title}
                        </h3>
                        <span className="cs-lora-size-chip cs-mono">
                          {formatFileSize(card.sizeBytes)}
                        </span>
                      </div>

                      <div className="cs-lora-badges-row">
                        {card.incompatibleBase ? (
                          <span
                            className="cs-lora-arch-badge cs-lora-arch-badge--incompat"
                            title={card.incompatibleReasonZh}
                          >
                            <UiIcon name="alert" size={10} /> 不兼容：{card.baseModelLabel ?? '其他底座'}
                          </span>
                        ) : (
                          <span className={`cs-lora-arch-badge cs-lora-arch-badge--${card.arch}`}>
                            {card.arch === 'flux' ? 'FLUX.1' : card.arch === 'krea2'
                              ? 'KREA 2 · 自然语言'
                              : card.arch === 'illustrious'
                                ? 'ILLUSTRIOUS · TAGS'
                                : card.baseModelLabel ?? 'UNIVERSAL'}
                          </span>
                        )}
                        {!card.incompatibleBase && !archCompatibleWithCanvas && (
                          <span className="cs-lora-arch-badge cs-lora-arch-badge--mismatch">
                            <UiIcon name="alert" size={10} /> 与当前画布底座不同
                          </span>
                        )}
                        {card.author && (
                          <span className="cs-lora-author">by {card.author}</span>
                        )}
                      </div>

                      {card.descriptionZh && (
                        <p className="cs-lora-card-desc">{card.descriptionZh}</p>
                      )}

                      {card.triggerWords.length > 0 && (
                        <div className="cs-lora-triggers-row">
                          <div className="cs-lora-trigger-chips">
                            {card.triggerWords.slice(0, 4).map((tw) => (
                              <span key={tw} className="cs-lora-trigger-chip cs-mono">
                                {tw}
                              </span>
                            ))}
                            {card.triggerWords.length > 4 && (
                              <span className="cs-lora-trigger-more">
                                +{card.triggerWords.length - 4}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="cs-lora-copy-btn"
                            data-action="copy-lora-triggers"
                            onClick={() => handleCopyTriggers(card.candidateId, card.triggerWords)}
                          >
                            {copiedId === card.candidateId ? (
                              '✓ 已复制'
                            ) : (
                              <>
                                <UiIcon name="copy" size={12} />
                                复制触发词
                              </>
                            )}
                          </button>
                        </div>
                      )}

                      {/* Progress or Action Footer */}
                      <div className="cs-lora-card-footer">
                        {(state === 'downloading' || state === 'verifying') && (
                          <div className="cs-lora-progress-wrap">
                            <div className="cs-lora-progress-head">
                              <span>
                                {state === 'verifying'
                                  ? '正在校验文件完整性…'
                                  : `下载中 (${pct}%)`}
                              </span>
                              <span className="cs-mono">
                                {formatFileSize(progress?.receivedBytes ?? 0)} /{' '}
                                {formatFileSize(progress?.totalBytes ?? card.sizeBytes)}
                              </span>
                            </div>
                            <div className="cs-lora-progress-track">
                              <div
                                className="cs-lora-progress-fill"
                                style={{ width: `${Math.max(8, pct)}%` }}
                              />
                            </div>
                          </div>
                        )}

                        {state === 'installed' && (
                          <div className="cs-lora-installed-row">
                            <span className="cs-lora-installed-badge">
                              ✓ 已保存
                            </span>
                            {card.installedRelPath && (
                              <code className="cs-lora-installed-path cs-mono">
                                {card.installedRelPath}
                              </code>
                            )}
                            {card.installedBlockId ? (
                              <span className="cs-lora-mounted-tag">
                                已接入画布 #{card.installedBlockId}
                              </span>
                            ) : (
                              card.installedRelPath &&
                              archCompatibleWithCanvas && (
                                <button
                                  type="button"
                                  className="cs-lora-mount-btn"
                                  onClick={() =>
                                    void store.mountLocalLora(card.installedRelPath!, {
                                      arch: card.arch,
                                      triggerWords: card.triggerWords,
                                    })
                                  }
                                >
                                  ＋ 接入画布
                                </button>
                              )
                            )}
                          </div>
                        )}

                        {(state === 'pending_confirmation' || state === 'failed') && (
                          <div className="cs-lora-action-row">
                            {state === 'failed' && card.downloadErrorZh && (
                              <span className="cs-lora-inline-err">{card.downloadErrorZh}</span>
                            )}
                            <button
                              type="button"
                              className={`cs-lora-confirm-open-btn ${
                                card.incompatibleBase ? 'cs-lora-confirm-open-btn--secondary' : ''
                              }`}
                              data-action="open-lora-confirm"
                              data-candidate-id={card.candidateId}
                              disabled={!card.confirmationToken}
                              onClick={() => store.openLoraConfirmTicket(card.candidateId)}
                            >
                              <UiIcon name="lock" size={12} />
                              核对封面并确认下载
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        </div>

        </>}
        {/* 6. Manual Confirmation Ticket Sheet (ALWAYS required, exempt from auto_run) */}
        {confirmingCandidate && (
          <div
            className="cs-lora-ticket-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="人工确认下载 LoRA 票据"
            data-lora-confirm-ticket="true"
          >
            <div className="cs-lora-ticket-card">
              <div className="cs-lora-ticket-head">
                <div>
                  <span className="cs-lora-lock-pill">
                    <UiIcon name="lock" size={12} />
                    人工确认下载票据 · 自动直出模式也需确认
                  </span>
                  <h3 className="cs-lora-ticket-title">{confirmingCandidate.title}</h3>
                </div>
                <button
                  type="button"
                  className="cs-icon-head-btn"
                  aria-label="关闭确认票据"
                  onClick={() => store.openLoraConfirmTicket(null)}
                >
                  <UiIcon name="close" size={12} />
                </button>
              </div>

              <div className="cs-lora-ticket-preview">
                <LoraCoverThumb candidate={confirmingCandidate} resolveUrl={(u) => store.resolveAssetUrl(u)} large />
                <div className="cs-lora-ticket-grid">
                  <div className="cs-lora-ticket-cell">
                    <span className="cs-lora-ticket-label">来源站点</span>
                    <strong>{SOURCE_LABELS[confirmingCandidate.source].name}</strong>
                  </div>
                  <div className="cs-lora-ticket-cell">
                    <span className="cs-lora-ticket-label">目标底座</span>
                    <strong className={confirmingCandidate.incompatibleBase ? 'cs-lora-text-err' : ''}>
                      {confirmingCandidate.baseModelLabel ?? confirmingCandidate.arch}
                    </strong>
                  </div>
                  <div className="cs-lora-ticket-cell">
                    <span className="cs-lora-ticket-label">文件体积</span>
                    <strong className="cs-mono">
                      {formatFileSize(confirmingCandidate.sizeBytes)}
                    </strong>
                  </div>
                  <div className="cs-lora-ticket-cell">
                    <span className="cs-lora-ticket-label">安全校验</span>
                    <strong className="cs-lora-text-ok cs-mono">
                      ✓ .safetensors {confirmingCandidate.sha256 ? '· SHA-256' : '· 头部校验'}
                    </strong>
                  </div>
                </div>
              </div>

              <div className="cs-lora-ticket-path-box">
                <span className="cs-lora-ticket-label" title="先下载为临时 .part 文件，校验通过后再重命名，避免半截文件">
                  保存位置（校验通过后才会写入）
                </span>
                <code className="cs-mono">
                  ComfyUI-Shared/models/loras/{confirmingCandidate.arch}/
                  {confirmingCandidate.filename ?? 'lora.safetensors'}
                </code>
              </div>

              {confirmingCandidate.triggerWords.length > 0 && (
                <div className="cs-lora-ticket-triggers">
                  <div className="cs-lora-ticket-triggers-head">
                    <span className="cs-lora-ticket-label">
                      触发词 ({confirmingCandidate.triggerWords.length})
                    </span>
                    <button
                      type="button"
                      className="cs-lora-copy-btn"
                      onClick={() =>
                        handleCopyTriggers(
                          `ticket-${confirmingCandidate.candidateId}`,
                          confirmingCandidate.triggerWords,
                        )
                      }
                    >
                      {copiedId === `ticket-${confirmingCandidate.candidateId}` ? (
                        '✓ 已复制'
                      ) : (
                        <>
                          <UiIcon name="copy" size={12} />
                          一键复制
                        </>
                      )}
                    </button>
                  </div>
                  <div className="cs-lora-trigger-chips">
                    {confirmingCandidate.triggerWords.map((tw) => (
                      <span key={tw} className="cs-lora-trigger-chip cs-mono">
                        {tw}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {confirmingArchCompatible ? (
                <div className="cs-lora-ticket-mount-opts">
                  <label className="cs-lora-ticket-check">
                    <input
                      type="checkbox"
                      checked={confirmMountChecked}
                      onChange={(e) => setConfirmMountChecked(e.target.checked)}
                    />
                    <span>下载完成后自动接入当前画布，并把触发词加到提示词前</span>
                  </label>
                  {confirmMountChecked && (
                    <label className="cs-lora-ticket-weight">
                      <span>初始权重 {confirmStrength.toFixed(2)}</span>
                      <input
                        type="range"
                        min={0.1}
                        max={1.4}
                        step={0.05}
                        value={confirmStrength}
                        onChange={(e) => setConfirmStrength(Number(e.target.value))}
                      />
                    </label>
                  )}
                </div>
              ) : (
                <div className="cs-lora-ticket-incompat-warn" role="alert">
                  <UiIcon name="alert" size={12} />{' '}
                  {confirmingCandidate.incompatibleReasonZh ??
                    `底座不匹配：该 LoRA 与当前 ${chainArch === 'flux' ? 'FLUX.1' : chainArch === 'krea2' ? 'Krea 2' : 'Illustrious'} 画布底座不同。确认后只会保存到 ComfyUI-Shared/models/loras/${confirmingCandidate.arch}/，不会改动当前积木链。`}
                </div>
              )}

              <div className="cs-lora-ticket-actions">
                <button
                  type="button"
                  className="cs-lora-ticket-cancel"
                  disabled={isConfirmSubmitting}
                  onClick={() => store.openLoraConfirmTicket(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="cs-lora-ticket-submit"
                  data-action="confirm-lora-download"
                  disabled={isConfirmSubmitting}
                  onClick={() => void handleConfirmDownload()}
                >
                  {isConfirmSubmitting ? (
                    '正在下载并校验…'
                  ) : (
                    <>
                      <UiIcon name="download" size={12} />
                      {confirmingArchCompatible && confirmMountChecked
                        ? '确认下载并接入画布'
                        : '确认下载到 ComfyUI-Shared'}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}

export function LocalLoraItem({item,store,arch}:{
  item:import('../../shared/types.js').LocalInspectItem;store:LoraSearchDrawerProps['store'];arch:import('../../shared/types.js').ModelArch
}) {
  const compatible = item.compatibleWithActiveArch && (item.detectedArch===arch || item.detectedArch==='universal')
    && /\.safetensors$/i.test(item.filename);
  return <article className="cs-quest">
    {item.previewUrl && <img src={store.resolveAssetUrl(item.previewUrl)} width="72" alt="本机预览"/>}
    <div>{item.filename} · {item.detectedArch} · {compatible?'兼容':'底座不兼容，无法挂载'} {item.messageZh}
      <div>{item.triggerWords.map(word=><button key={word} title="复制触发词"
        onClick={()=>void navigator.clipboard.writeText(word).catch(err=>store.notifyStatus(String(err)))}>{word}</button>)}</div>
      <button disabled={!compatible} onClick={()=>void store.mountInspected(item,arch)}>一键挂载并带入触发词</button>
    </div>
  </article>;
}
