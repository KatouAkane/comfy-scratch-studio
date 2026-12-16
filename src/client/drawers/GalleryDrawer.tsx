import React, { useEffect, useMemo, useState } from 'react';
import { HARDWARE_TIER_PRESETS, type GalleryArtworkRecord } from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface GalleryDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

// Render only the pages near the drawer viewport. The small placeholder keeps
// the last measured height so scrolling back does not collapse the scroll range.
const PAGE_SIZE = 8;
function ArtworkPage({ entries, start, render, all }: {
  entries: readonly GalleryArtworkRecord[];
  start: number;
  render: (entry: GalleryArtworkRecord) => React.ReactElement;
  all: boolean;
}) {
  const page = React.useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(start === 0);
  const [focused, setFocused] = useState(false);
  const [height, setHeight] = useState(0);
  const mounted = all || near || focused;
  useEffect(() => {
    const node = page.current;
    if (!node || all) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const observer = new IntersectionObserver(records => {
      const current = records[records.length - 1];
      if (!current) return;
      if (!current.isIntersecting && node.querySelector('[data-gallery-entry]')) {
        setHeight(Math.ceil(node.getBoundingClientRect().height));
      }
      setNear(current.isIntersecting);
    }, { root: node.closest('.cs-gallery-body'), rootMargin: '720px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [all]);
  return <div ref={page} className="cs-gallery-grid" style={{gridColumn:'1 / -1', minWidth:0}}
    role="group" tabIndex={mounted ? -1 : 0} aria-label={`第 ${start+1} 至 ${start+entries.length} 件作品`}
    onFocusCapture={() => setFocused(true)}
    onBlurCapture={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
    {mounted ? entries.map(render) : <div aria-hidden="true"
      style={{gridColumn:'1 / -1', height: height || entries.length * 380}}
      />}
  </div>;
}

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return '';
  }
}

/**
 * T015 §11.1: Persistent Artwork Gallery Drawer (`<ComfyUI-Shared>/gallery/`).
 *
 * - Survives sandbox restarts and DSH restarts.
 * - Supports search, architecture filter, starred-only filter, star/unstar (exempt from 200 cap),
 *   one-click recipe restore (with optional Seed lock, never auto-running), pin as A/B anchor A,
 *   send to Img2Img / ControlNet / Inpaint Mask Painter, and asset-reclaiming deletion.
 */
export function GalleryDrawer({
  store,
  snapshot,
}: GalleryDrawerProps): React.ReactElement | null {
  const gallery = snapshot.gallery;
  const [showAll, setShowAll] = useState(false);
  const [dark,setDark]=useState(false);
  const [indices,pick]=useState<Record<string,number>>({});
  const [tolerance,setTolerance]=useState(28);
  const [lpi,setLpi]=useState(45);
  const [preserveLineArt,protectLines]=useState(true);
  const [strength,setStrength]=useState(.85);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function derive(entryId:string,action:string) {
    setBusy(true);
    setMessage('正在处理…');
    try {
      await store.studioAction('gallery/postprocess',{entryId,action,imageIndex:indices[entryId]??0,
        tolerance,defringeStrength:strength,screentoneLpi:lpi,preserveLineArt});
      await store.refreshGallery();
      setMessage('衍生作品已入库');
    } catch(e){ setMessage(String(e)); }
    finally {setBusy(false);}
  }
  const [lockSeedOnRestore, setLockSeedOnRestore] = useState(true);

  useEffect(() => {
    if (!gallery.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !snapshot.inpaintModal.open) {
        e.preventDefault();
        e.stopPropagation();
        store.closeGalleryDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [gallery.open, snapshot.inpaintModal.open, store]);

  const filteredEntries = useMemo(() => {
    const q = gallery.query.trim().toLowerCase();
    return gallery.entries.filter((entry) => {
      if (gallery.starredOnly && !entry.starred) return false;
      if (gallery.archFilter !== 'all' && entry.arch !== gallery.archFilter) return false;
      if (q) {
        const hay = [
          entry.entryId,
          entry.jobId,
          entry.titleZh,
          entry.positivePromptPreview,
          entry.baseModelName,
          String(entry.seed),
          ...entry.loraNames,
        ]
          .join('\n')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [gallery.entries, gallery.query, gallery.archFilter, gallery.starredOnly]);

  if (!gallery.open) return null;

  const starredCount = gallery.entries.filter((e) => e.starred).length;

  const handlePreviewOnStage = (entry: GalleryArtworkRecord): void => {
    store.selectGalleryArtworkOnStage(entry.entryId,indices[entry.entryId]??0);
    store.closeGalleryDrawer();
  };

  const handlePinAnchorA = (entry: GalleryArtworkRecord): void => {
    const imgUrl = entry.imageUrls[indices[entry.entryId]??0];
    if (!imgUrl) return;
    const isAlreadyPinned = snapshot.stageCompare.pinnedAnchorA?.sourceId === entry.entryId;
    if (isAlreadyPinned) {
      store.clearCompareAnchorA();
    } else {
      store.pinCompareAnchorA({
        sourceId: entry.entryId,
        labelZh: `A · #${entry.seed}`,
        imageUrl: imgUrl,
      });
    }
  };

  const handleOpenInpaint = (entry: GalleryArtworkRecord): void => {
    if (!entry.imageUrls[0]) return;
    void store.sendImageToInpaintRefine({ origin: 'gallery', entryId: entry.entryId, imageIndex:indices[entry.entryId]??0 });
  };

  const canSendToConversation =
    snapshot.hostCapabilities.supportsChatBridge &&
    typeof store.getRuntimeBridge().sendPathToConversation === 'function';

  const handleSendEntryToConversation = (entry: GalleryArtworkRecord): void => {
    const tierInfo = HARDWARE_TIER_PRESETS[entry.tier];
    void store.sendArtworkToConversation({
      title: entry.titleZh,
      imageUrl: entry.imageUrls[indices[entry.entryId]??0] ?? null,
      workspaceId: entry.workspaceId ?? entry.workspaceSnapshot?.workspaceId ?? null,
      seed: entry.seed,
      arch: entry.arch,
      tier: tierInfo?.labelZh ?? entry.tier,
      totalSteps: entry.totalSteps,
      baseModelName: entry.baseModelName,
      loraNames: entry.loraNames,
      positivePromptPreview: entry.positivePromptPreview,
    });
  };

  return (
    <div
      className="cs-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="持久化作品画廊"
      data-gallery-drawer="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          store.closeGalleryDrawer();
        }
      }}
    >
      <aside className="cs-drawer-panel cs-gallery-drawer">
        <header className="cs-drawer-header">
          <div className="cs-drawer-title-group">
            <span className="cs-drawer-icon cs-drawer-icon--gallery" aria-hidden="true">
              <UiIcon name="gallery" size={16} />
            </span>
            <div>
              <h3>作品画廊</h3>
              <p className="cs-drawer-sub">
                持久化保存于 ComfyUI-Shared/gallery · 共 {gallery.entries.length} 件（星标 {starredCount} 件永久免淘汰）
              </p>
            </div>
          </div>
          <div className="cs-gallery-head-actions">
            <button
              type="button"
              className="cs-drawer-mini-btn"
              title="刷新画廊列表"
              disabled={gallery.isLoading}
              onClick={() => void store.refreshGallery()}
            >
              <UiIcon name="refresh" size={13} />
            </button>
            <button
              type="button"
              className="cs-drawer-close"
              aria-label="关闭作品画廊"
              onClick={() => store.closeGalleryDrawer()}
            >
              <UiIcon name="close" size={14} />
            </button>
          </div>
        </header>

        {/* Filter & Search Bar */}
        <div className="cs-gallery-controls">
          <div className="cs-gallery-search-wrap">
            <UiIcon name="search" size={13} className="cs-gallery-search-icon" />
            <input
              type="search"
              className="cs-gallery-search-input"
              placeholder="搜索标题、提示词、模型名、LoRA 或 Seed…"
              value={gallery.query}
              data-gallery-search="true"
              onChange={(e) => store.setGalleryFilter({ query: e.target.value })}
            />
          </div>

          <div className="cs-gallery-filter-row">
            <div className="cs-gallery-arch-pills" role="group" aria-label="架构筛选">
              {(['all', 'krea2', 'illustrious', 'flux'] as const).map((arch) => (
                <button
                  key={arch}
                  type="button"
                  data-gallery-arch-filter={arch}
                  aria-pressed={gallery.archFilter === arch}
                  className={`cs-gallery-chip ${
                    gallery.archFilter === arch ? 'cs-gallery-chip--active' : ''
                  }`}
                  onClick={() => store.setGalleryFilter({ archFilter: arch })}
                >
                  {arch === 'all' ? '全部' : arch === 'krea2' ? 'Krea 2' : arch === 'flux' ? 'Flux' : 'Illustrious'}
                </button>
              ))}
            </div>

            <button
              type="button"
              data-gallery-starred-filter="true"
              aria-pressed={gallery.starredOnly}
              className={`cs-gallery-chip cs-gallery-chip--star ${
                gallery.starredOnly ? 'cs-gallery-chip--active' : ''
              }`}
              onClick={() => store.setGalleryFilter({ starredOnly: !gallery.starredOnly })}
            >
              <UiIcon name={gallery.starredOnly ? 'star-filled' : 'star'} size={12} />
              <span>仅看星标</span>
            </button>

            <label className="cs-gallery-lock-seed" title="恢复配方时将采样器锁定为原图 Seed（不自动触发出图）">
              <input
                type="checkbox"
                checked={lockSeedOnRestore}
                onChange={(e) => setLockSeedOnRestore(e.target.checked)}
              />
              <span>恢复时锁定 Seed</span>
            </label>
          </div>
        </div>

        {gallery.lastErrorZh && (
          <div className="cs-gallery-error" role="alert">
            <UiIcon name="alert" size={13} />
            <span>{gallery.lastErrorZh}</span>
          </div>
        )}

        {/* Artwork Grid */}
        <div className="cs-drawer-body cs-gallery-body">
          {filteredEntries.length === 0 ? (
            <div className="cs-gallery-empty">
              <UiIcon name="gallery" size={26} />
              <strong>{gallery.entries.length === 0 ? '画廊还没有持久化作品' : '没有符合筛选条件的作品'}</strong>
              <p>
                {gallery.entries.length === 0
                  ? '每次出图完成后将自动固化副本与完整积木配方，重启软件或清空仿真器后也不会丢失。'
                  : '可尝试清空搜索词或切换架构 / 星标筛选条件。'}
              </p>
            </div>
          ) : (
            <div className="cs-gallery-grid" data-gallery-grid="true">
              <div className="cs-w4 cs-proof-controls cs-mono">
                <button type="button" aria-pressed={dark} onClick={()=>setDark(!dark)}>
                  验白边 · {dark?'#0B0D12 深暗底':'棋盘格'}
                </button>
                <label>容差 {tolerance}<input type="range" min={8} max={96} value={tolerance} onChange={e=>setTolerance(+e.target.value)}/></label>
                <label>去溢色 {strength.toFixed(2)}<input type="range" min={0} max={1} step={.05} value={strength} onChange={e=>setStrength(+e.target.value)}/></label>
                <label>{lpi} LPI<input type="range" min={25} max={90} value={lpi} onChange={e=>setLpi(+e.target.value)}/></label>
                <label><input type="checkbox" checked={preserveLineArt} onChange={e=>protectLines(e.target.checked)}/>保护线稿</label>
                {filteredEntries.length > PAGE_SIZE && <button type="button" aria-pressed={showAll}
                  onClick={() => setShowAll(old => !old)}>{showAll ? '按需显示作品' : '显示全部作品'}</button>}
                <output>{message}</output>
              </div>
              {Array.from({length: Math.ceil(filteredEntries.length / PAGE_SIZE)}, (_, page) => (
                <ArtworkPage key={page} start={page * PAGE_SIZE} all={showAll}
                  entries={filteredEntries.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)}
                  render={(entry) => {
                const index=indices[entry.entryId]??0;
                const thumbUrl = store.resolveAssetUrl(entry.imageUrls[index] ?? '');
                const isPinnedA = snapshot.stageCompare.pinnedAnchorA?.sourceId === entry.entryId;
                const tierInfo = HARDWARE_TIER_PRESETS[entry.tier];
                return (
                  <article
                    key={entry.entryId}
                    className={`cs-gallery-card ${entry.starred ? 'cs-gallery-card--starred' : ''}`}
                    data-gallery-entry={entry.entryId}
                  >
                    <div className="cs-gallery-thumb-wrap" data-proof={dark?'dark':'grid'}>
                      <button
                        type="button"
                        className="cs-gallery-thumb-btn"
                        title="在预览舞台查看大图"
                        onClick={() => handlePreviewOnStage(entry)}
                      >
                        {thumbUrl ? (
                          <img src={thumbUrl} alt={entry.titleZh} className="cs-gallery-thumb" loading="lazy" />
                        ) : (
                          <span className="cs-gallery-thumb-empty">
                            <UiIcon name="image" size={20} />
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        className={`cs-gallery-star-btn ${entry.starred ? 'cs-gallery-star-btn--on' : ''}`}
                        data-gallery-action="star"
                        aria-label={entry.starred ? '取消星标收藏' : '设为星标收藏'}
                        aria-pressed={entry.starred}
                        title={entry.starred ? '取消星标' : '星标收藏（免淘汰）'}
                        onClick={() => void store.toggleGalleryStar(entry.entryId, !entry.starred)}
                      >
                        <UiIcon name={entry.starred ? 'star-filled' : 'star'} size={13} />
                      </button>

                      <div className="cs-gallery-thumb-badges">
                        <span className={`cs-gallery-arch-badge cs-gallery-arch-badge--${entry.arch}`}>
                          {entry.arch === 'krea2' ? 'KREA 2' : 'ILLUSTRIOUS'}
                        </span>
                        {entry.beforeReferenceImageUrl && (
                          <span className="cs-gallery-ref-badge" title="带原参考图，可一键原图/成图卷帘对比">
                            <UiIcon name="split" size={10} />
                            可对比原图
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="cs-gallery-card-body">
                      <div className="cs-gallery-card-title-row">
                        <strong className="cs-gallery-card-title" title={entry.titleZh}>
                          {entry.titleZh}
                        </strong>
                        <span className="cs-gallery-card-time cs-mono">
                          {formatShortTime(entry.createdAt)}
                        </span>
                      </div>

                      <div className="cs-gallery-meta-row cs-mono">
                        <span>#{entry.seed}</span>
                        <span>·</span>
                        <span>{tierInfo?.labelZh ?? entry.tier}</span>
                        <span>·</span>
                        <span>{entry.totalSteps} 步</span>
                      </div>

                      {entry.positivePromptPreview && (
                        <p className="cs-gallery-prompt" title={entry.positivePromptPreview}>
                          {entry.positivePromptPreview}
                        </p>
                      )}

                      <div className="cs-gallery-actions">
                        <button
                          type="button"
                          className={`cs-gallery-act-btn ${isPinnedA ? 'cs-gallery-act-btn--active' : ''}`}
                          data-gallery-action="pin-a"
                          title="钉选为舞台 A/B 卷帘对比基准 A"
                          onClick={() => handlePinAnchorA(entry)}
                        >
                          <UiIcon name="pin" size={11} />
                          <span>{isPinnedA ? '已钉为 A' : '钉为基准 A'}</span>
                        </button>

                        <button
                          type="button"
                          className="cs-gallery-act-btn"
                          data-gallery-action="restore"
                          title="恢复原积木配方到画布（严禁静默出图）"
                          onClick={() => {
                            void store.restoreGalleryEntry(entry.entryId, lockSeedOnRestore).then((ok) => {
                              if (ok) store.closeGalleryDrawer();
                            });
                          }}
                        >
                          <UiIcon name="restore" size={11} />
                          <span>恢复配方</span>
                        </button>

                        <button
                          type="button"
                          className="cs-gallery-act-btn"
                          data-gallery-action="send-img2img"
                          title="送入图生图参考底图（自动解除互斥冲突）"
                          onClick={() => {
                            void store.sendGalleryEntryToInput(entry.entryId, 'img2img',index).then((ok) => {
                              if (ok) store.closeGalleryDrawer();
                            });
                          }}
                        >
                          <UiIcon name="image" size={11} />
                          <span>垫图</span>
                        </button>

                        <button
                          type="button"
                          className="cs-gallery-act-btn"
                          data-gallery-action="send-controlnet"
                          title="送入 ControlNet 精准控图"
                          onClick={() => {
                            void store.sendGalleryEntryToInput(entry.entryId, 'controlnet',index).then((ok) => {
                              if (ok) store.closeGalleryDrawer();
                            });
                          }}
                        >
                          <UiIcon name="layers" size={11} />
                          <span>控图</span>
                        </button>

                        <button
                          type="button"
                          className="cs-gallery-act-btn cs-gallery-act-btn--accent"
                          data-gallery-action="open-inpaint"
                          title="局部精修：载入原图与配方并打开涂抹板（不自动出图）"
                          onClick={() => handleOpenInpaint(entry)}
                        >
                          <UiIcon name="brush" size={11} />
                          <span>局部重绘 · 送入套索涂抹微调</span>
                        </button>

                        {entry.imageUrls.length>1 && <select className="cs-gallery-act-btn cs-mono" aria-label="选择验边图片"
                          value={index} onChange={e=>pick({...indices,[entry.entryId]:+e.target.value})}>
                          {entry.imageUrls.map((url,i)=><option key={url} value={i}>第 {i+1} 张</option>)}
                        </select>}
                        <button type="button" className="cs-gallery-act-btn" disabled={busy}
                          onClick={()=>void derive(entry.entryId,'extract_clean_cutout')}>净底去白边抠图</button>
                        <button type="button" className="cs-gallery-act-btn cs-mono" disabled={busy}
                          onClick={()=>void derive(entry.entryId,'render_manga_screentone')}>45° 黑白网点</button>
                        {canSendToConversation && (
                          <button
                            type="button"
                            className="cs-gallery-act-btn"
                            data-gallery-action="send-to-chat"
                            title="仅发送纯文本作品路径、Seed 与配方摘要至当前对话（不传大图字节）"
                            onClick={() => handleSendEntryToConversation(entry)}
                          >
                            <UiIcon name="send" size={11} />
                            <span>发给对话</span>
                          </button>
                        )}

                        <button
                          type="button"
                          className="cs-gallery-act-btn cs-gallery-act-btn--danger"
                          data-gallery-action="delete"
                          aria-label="删除作品"
                          title="删除画廊记录并清理无引用资产"
                          onClick={() => void store.deleteGalleryEntry(entry.entryId)}
                        >
                          <UiIcon name="trash" size={11} />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              }} />
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
