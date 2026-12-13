import {
  inferWorkspaceChainArch,
  type LoraCandidateCard,
  type LoraSearchSourceError,
  type LoraSourceId,
  type ModelArch,
  type ProxyProbeStatus,
  type TrainingCloudProviderId,
  type TrainingDatasetSourceKind,
  type TrainingSessionSnapshot,
  type TrainingTargetMode,
} from '../../shared/index.js';
import type { LoraTrendingTab, TrainingDrawerTab } from './studio-types.js';
import { pickDownloadState } from './refine-hints.js';
import { WorkspaceStore } from './workspace-store.js';

export class LoraTrainingStore extends WorkspaceStore {
  openLoraDrawer(options?: {
    readonly query?: string;
    readonly archFilter?: ModelArch | 'auto';
    readonly autoProbe?: boolean;
  }): void {
    this.lora = {
      ...this.lora,
      open: true,
      unreadAgentPushCount: 0,
      lastErrorZh: null,
      ...(options?.query !== undefined ? { query: options.query } : {}),
      ...(options?.archFilter !== undefined ? { archFilter: options.archFilter } : {}),
    };
    this.emit();

    if (this.lora.allLocalLoras.length === 0 && this.transport.fetchLocalModels) {
      void this.transport
        .fetchLocalModels()
        .then((res) => {
          if (res.ok && Array.isArray(res.catalog?.loras)) {
            this.lora = { ...this.lora, allLocalLoras: res.catalog.loras };
            this.emit();
          }
        })
        .catch(() => {});
    }

    if (options?.autoProbe !== false && !this.lora.proxyProbe && !this.lora.isProbing) {
      void this.probeLoraConnectivity(this.lora.domesticOnly);
    }

    const currentScope = this.computeLoraTrendingScope();
    if (this.lora.trending.loadedKey !== currentScope.key) {
      this.loraTrendingReqSeq += 1;
      this.lora = {
        ...this.lora,
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: [],
          loadedKey: null,
          expiresAt: null,
          lastErrorZh: null,
        },
      };
      this.emit();
      void this.refreshLoraTrending();
    } else if (!this.isTrendingCacheFresh(currentScope.key, this.now()) && !this.lora.trending.isLoading) {
      void this.refreshLoraTrending();
    }
  }

  /* ------------------------------------------------------------------------ */
  /* v0.2.3 Wave 2B: 热门角色 / 画风榜单（GET /api/lora/trending）            */
  /* ------------------------------------------------------------------------ */

  protected computeLoraTrendingScope(): {
    readonly arch: ModelArch;
    readonly category: LoraTrendingTab;
    readonly domesticOnly: boolean;
    readonly key: string;
  } {
    const arch: ModelArch =
      this.lora.archFilter === 'auto' ? inferWorkspaceChainArch(this.workspace) : this.lora.archFilter;
    const category = this.lora.trending.category;
    const domesticOnly = this.lora.domesticOnly;
    return {
      arch,
      category,
      domesticOnly,
      key: `${arch}:${category}:${domesticOnly ? 'cn' : 'all'}`,
    };
  }

  /**
   * W3R-10: When `archFilter === 'auto'` and the workspace's derived model arch changes
   * (preset switch, restore, undo/redo, SSE update), immediately invalidate stale trending cards,
   * clear any stuck `isLoading` flag, and reload immediately if the LoRA drawer is open.
   */
  protected reconcileLoraTrendingForWorkspaceArchChange(prevArch: ModelArch): void {
    if (this.lora.archFilter !== 'auto') return;
    const nextArch = inferWorkspaceChainArch(this.workspace);
    if (nextArch === prevArch) return;

    const nextScope = this.computeLoraTrendingScope();
    const hadLoadedOrLoading =
      this.lora.trending.loadedKey !== null ||
      this.lora.trending.candidates.length > 0 ||
      this.lora.trending.isLoading;
    if (!hadLoadedOrLoading && !this.lora.open) return;

    if (this.lora.trending.loadedKey !== nextScope.key || this.lora.trending.isLoading) {
      this.loraTrendingReqSeq += 1;
      const confirmingStaleTrending =
        this.lora.confirmingCandidateId !== null &&
        this.lora.trending.candidates.some(
          (c) => c.candidateId === this.lora.confirmingCandidateId,
        );
      this.lora = {
        ...this.lora,
        ...(confirmingStaleTrending ? { confirmingCandidateId: null } : {}),
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: [],
          loadedKey: null,
          expiresAt: null,
          lastErrorZh: null,
        },
      };
      if (this.lora.open) {
        void this.refreshLoraTrending();
      }
    }
  }

  /**
   * W3R-15: Missing or unparseable `ticketExpiresAt` MUST be treated as expired so
   * stale/incomplete confirmation payloads trigger automatic ticket renewal.
   */
  protected isTrendingTicketFresh(card: LoraCandidateCard, nowMs: number): boolean {
    if (!card.confirmationToken) return false;
    if (typeof card.ticketExpiresAt !== 'string' || !card.ticketExpiresAt.trim()) {
      return false;
    }
    const expMs = Date.parse(card.ticketExpiresAt);
    return Number.isFinite(expMs) && expMs > nowMs + 15_000;
  }

  protected isTrendingCacheFresh(expectedKey: string, nowMs: number): boolean {
    const { trending } = this.lora;
    if (trending.loadedKey !== expectedKey || trending.candidates.length === 0) return false;
    if (trending.expiresAt) {
      const feedExpMs = Date.parse(trending.expiresAt);
      if (!Number.isFinite(feedExpMs) || feedExpMs <= nowMs + 15_000) return false;
    }
    // W3-11 / W3R-15: Any card with a confirmation token whose ticket is expired OR missing/unparseable TTL
    // invalidates the cached trending feed so Host renews tickets before confirmation.
    const anyTicketExpired = trending.candidates.some(
      (c) => Boolean(c.confirmationToken) && !this.isTrendingTicketFresh(c, nowMs),
    );
    return !anyTicketExpired;
  }

  setLoraTrendingCategory(category: LoraTrendingTab): void {
    if (this.lora.trending.category === category) return;
    this.loraTrendingReqSeq += 1;
    this.lora = {
      ...this.lora,
      trending: {
        ...this.lora.trending,
        category,
        isLoading: false,
        candidates: [],
        loadedKey: null,
        expiresAt: null,
        lastErrorZh: null,
      },
    };
    this.emit();
    void this.refreshLoraTrending();
  }

  async refreshLoraTrending(options?: { readonly force?: boolean }): Promise<boolean> {
    const fetchTrending = this.transport.fetchLoraTrending;
    if (!fetchTrending) return false;
    const scope = this.computeLoraTrendingScope();
    const { arch, category, domesticOnly, key } = scope;
    if (!options?.force && this.isTrendingCacheFresh(key, this.now())) {
      return true;
    }
    const reqSeq = ++this.loraTrendingReqSeq;
    const scopeChanged = this.lora.trending.loadedKey !== key;
    this.lora = {
      ...this.lora,
      trending: {
        ...this.lora.trending,
        isLoading: true,
        ...(scopeChanged ? { candidates: [], loadedKey: null, expiresAt: null } : {}),
        lastErrorZh: null,
      },
    };
    this.emit();
    try {
      const res = await fetchTrending({ arch, category, domesticOnly, refresh: options?.force === true });
      // W3-07 / W3R-10: Drop stale responses unless BOTH request sequence AND full (arch/category/domestic) scope match!
      // If reqSeq is still latest yet scope drifted without launching a newer request, never leave isLoading stuck true!
      if (reqSeq !== this.loraTrendingReqSeq) {
        return false;
      }
      if (this.computeLoraTrendingScope().key !== key) {
        if (this.lora.trending.isLoading) {
          this.lora = {
            ...this.lora,
            trending: { ...this.lora.trending, isLoading: false, candidates: [], loadedKey: null },
          };
          this.emit();
        }
        return false;
      }
      if (!res.ok) {
        this.lora = {
          ...this.lora,
          trending: {
            ...this.lora.trending,
            isLoading: false,
            loadedKey: key,
            lastErrorZh: res.error ?? '热门榜单暂时读不到，稍后点「刷新」再试',
          },
        };
        this.emit();
        return false;
      }
      const sourceErrors: LoraSearchSourceError[] = Object.entries(res.sourceErrors ?? {})
        .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
        .map(([source, message]) => ({ source: source as LoraSourceId, message }));
      this.lora = {
        ...this.lora,
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: (res.candidates ?? []).filter((c) => !c.incompatibleBase),
          fromCache: res.fromCache === true,
          cachedAt: res.cachedAt ?? null,
          expiresAt: res.expiresAt ?? null,
          proxyRequiredNotice: res.proxyRequiredNotice === true,
          searchedSources: res.searchedSources ?? [],
          sourceErrors,
          loadedKey: key,
          lastErrorZh: null,
        },
      };
      this.emit();
      return true;
    } catch {
      // W3-07 / W3R-10: Error path MUST also verify request sequence + full scope and clear stuck loading!
      if (reqSeq !== this.loraTrendingReqSeq) {
        return false;
      }
      if (this.computeLoraTrendingScope().key !== key) {
        if (this.lora.trending.isLoading) {
          this.lora = {
            ...this.lora,
            trending: { ...this.lora.trending, isLoading: false, candidates: [], loadedKey: null },
          };
          this.emit();
        }
        return false;
      }
      this.lora = {
        ...this.lora,
        trending: {
          ...this.lora.trending,
          isLoading: false,
          loadedKey: key,
          lastErrorZh: '离线预览模式无法读取热门榜单',
        },
      };
      this.emit();
      return false;
    }
  }

  /**
   * Moves a trending card into the confirmable candidate list and opens the cover
   * confirmation ticket — trending never bypasses manual `.safetensors` confirmation.
   * W3-11 / W3R-10 / W3R-15: Verifies current scope key AND fresh parseable ticket TTL,
   * automatically renewing trending metadata on drift or expiration.
   */
  openTrendingConfirmTicket(candidateId: string): boolean {
    const currentScope = this.computeLoraTrendingScope();
    if (this.lora.trending.loadedKey !== currentScope.key) {
      this.loraTrendingReqSeq += 1;
      this.lora = {
        ...this.lora,
        confirmingCandidateId: null,
        lastErrorZh: '当前画布底座架构或筛选已切换，正在按新架构刷新热门榜单，请稍候重新核对确认',
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: [],
          loadedKey: null,
          expiresAt: null,
        },
      };
      this.emit();
      void this.refreshLoraTrending({ force: false });
      return false;
    }
    const card = this.lora.trending.candidates.find((c) => c.candidateId === candidateId);
    if (!card || !card.confirmationToken) {
      this.lora = { ...this.lora, lastErrorZh: '这张榜单卡片的确认票据已过期，请点「刷新」后再试' };
      this.emit();
      return false;
    }
    if (!this.isTrendingTicketFresh(card, this.now())) {
      this.lora = {
        ...this.lora,
        lastErrorZh: '这张榜单卡片的确认票据已过期或缺少有效期，正在自动续签元数据并刷新卡片，请稍候重新核对确认',
      };
      this.emit();
      void this.refreshLoraTrending({ force: false });
      return false;
    }
    const exists = this.lora.candidates.some((c) => c.candidateId === candidateId);
    this.lora = {
      ...this.lora,
      candidates: exists
        ? this.lora.candidates.map((c) => (c.candidateId === candidateId ? { ...card, ...pickDownloadState(c) } : c))
        : [card, ...this.lora.candidates],
      confirmingCandidateId: candidateId,
      lastErrorZh: null,
    };
    this.emit();
    return true;
  }

  closeLoraDrawer(): void {
    if (!this.lora.open && this.lora.confirmingCandidateId === null) return;
    this.lora = {
      ...this.lora,
      open: false,
      confirmingCandidateId: null,
    };
    this.emit();
  }

  setLoraQuery(query: string): void {
    if (this.lora.query === query) return;
    this.lora = { ...this.lora, query };
    this.emit();
  }

  setLoraArchFilter(archFilter: ModelArch | 'auto'): void {
    if (this.lora.archFilter === archFilter) return;
    this.loraTrendingReqSeq += 1;
    this.lora = {
      ...this.lora,
      archFilter,
      trending: {
        ...this.lora.trending,
        isLoading: false,
        candidates: [],
        loadedKey: null,
        expiresAt: null,
        lastErrorZh: null,
      },
    };
    this.emit();
    if (this.lora.open) void this.refreshLoraTrending();
  }

  setLoraDomesticOnly(domesticOnly: boolean, rerunSearch = false): void {
    const changed = this.lora.domesticOnly !== domesticOnly;
    if (changed) this.loraTrendingReqSeq += 1;
    this.lora = {
      ...this.lora,
      domesticOnly,
      lastErrorZh: null,
      ...(changed
        ? {
            trending: {
              ...this.lora.trending,
              isLoading: false,
              candidates: [],
              loadedKey: null,
              expiresAt: null,
              lastErrorZh: null,
            },
          }
        : {}),
    };
    this.emit();
    if (rerunSearch) {
      void this.searchLoras({ domesticOnly });
    }
    if (this.lora.open) void this.refreshLoraTrending();
  }

  openLoraConfirmTicket(candidateId: string | null): void {
    this.lora = {
      ...this.lora,
      confirmingCandidateId: candidateId,
      lastErrorZh: null,
    };
    this.emit();
  }

  async probeLoraConnectivity(domesticOnly = this.lora.domesticOnly): Promise<ProxyProbeStatus | null> {
    if (!this.transport.probeLoraConnectivity) return null;
    this.lora = { ...this.lora, isProbing: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.probeLoraConnectivity(domesticOnly);
      if (res.ok && res.proxyProbe) {
        this.lora = {
          ...this.lora,
          isProbing: false,
          proxyProbe: res.proxyProbe,
        };
        this.emit();
        return res.proxyProbe;
      }
      this.lora = {
        ...this.lora,
        isProbing: false,
        lastErrorZh: res.error ?? '连通性探测未成功',
      };
      this.emit();
      return null;
    } catch {
      this.lora = {
        ...this.lora,
        isProbing: false,
        lastErrorZh: '离线预览模式无法执行 Host 连通性探测',
      };
      this.emit();
      return null;
    }
  }

  async searchLoras(overrides?: {
    readonly query?: string;
    readonly archFilter?: ModelArch | 'auto';
    readonly domesticOnly?: boolean;
  }): Promise<boolean> {
    const query = overrides?.query ?? this.lora.query;
    const archFilter = overrides?.archFilter ?? this.lora.archFilter;
    const domesticOnly = overrides?.domesticOnly ?? this.lora.domesticOnly;
    const effectiveArch: ModelArch =
      archFilter === 'auto' ? inferWorkspaceChainArch(this.workspace) : archFilter;

    this.lora = {
      ...this.lora,
      query,
      archFilter,
      domesticOnly,
      isSearching: true,
      lastErrorZh: null,
      confirmingCandidateId: null,
    };
    this.emit();

    if (!this.transport.searchLoras) {
      this.lora = { ...this.lora, isSearching: false };
      this.emit();
      return false;
    }

    try {
      const res = await this.transport.searchLoras({
        query,
        arch: effectiveArch,
        domesticOnly,
      });
      if (res.ok) {
        this.lora = {
          ...this.lora,
          isSearching: false,
          proxyProbe: res.proxyProbe ?? this.lora.proxyProbe,
          localMatches: res.localMatches ?? [],
          candidates: res.candidates ?? [],
          searchedSources: res.searchedSources ?? [],
          sourceErrors: res.sourceErrors ?? [],
          searchedAt: res.searchedAt ?? new Date().toISOString(),
          lastErrorZh: null,
        };
        this.emit();
        return true;
      }
      this.lora = {
        ...this.lora,
        isSearching: false,
        lastErrorZh: res.error ?? '检索候选 LoRA 失败',
      };
      this.emit();
      return false;
    } catch {
      this.lora = {
        ...this.lora,
        isSearching: false,
        lastErrorZh: '当前处于离线模式，无法联系 Host 执行多源搜 LoRA',
      };
      this.emit();
      return false;
    }
  }

  async switchToDomesticOnlyAndSearch(): Promise<boolean> {
    return await this.searchLoras({ domesticOnly: true });
  }

  async confirmAndDownloadLora(
    candidateId: string,
    options?: { readonly mountToCanvas?: boolean; readonly strengthModel?: number },
  ): Promise<boolean> {
    const candidate = this.lora.candidates.find((c) => c.candidateId === candidateId);
    if (!candidate || !candidate.confirmationToken) {
      this.lora = {
        ...this.lora,
        lastErrorZh: '缺少有效人工确认票据，请重新搜索 LoRA。',
      };
      this.emit();
      return false;
    }
    if (!this.transport.confirmDownloadLora) {
      return false;
    }

    const mountToCanvas = options?.mountToCanvas !== false;
    this.lora = {
      ...this.lora,
      lastErrorZh: null,
      candidates: this.lora.candidates.map((c) =>
        c.candidateId === candidateId ? { ...c, downloadState: 'downloading' } : c,
      ),
    };
    this.emit();

    try {
      const res = await this.transport.confirmDownloadLora({
        candidateId,
        confirmationToken: candidate.confirmationToken,
        userConfirmed: true,
        mountToCanvas,
        ...(options?.strengthModel !== undefined ? { strengthModel: options.strengthModel } : {}),
      });

      if (res.ok) {
        const nextCandidates = this.lora.candidates.map((c) =>
          c.candidateId === candidateId
            ? {
                ...c,
                downloadState: 'installed' as const,
                installedRelPath: res.relativeLoraPath,
                ...(res.mountedBlockId ? { installedBlockId: res.mountedBlockId } : {}),
              }
            : c,
        );
        this.lora = {
          ...this.lora,
          candidates: nextCandidates,
          allLocalLoras: res.localLoras,
          localMatches: res.localLoras.includes(res.relativeLoraPath)
            ? [...new Set([res.relativeLoraPath, ...this.lora.localMatches])]
            : this.lora.localMatches,
          confirmingCandidateId: null,
          lastErrorZh: null,
        };

        if (res.workspace && res.mountedToCanvas) {
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: `挂载 LoRA「${candidate.title}」`,
              timestamp: Date.now(),
            },
          ];
          this.future = [];
          this.adoptAuthoritativeWorkspace(res.workspace, {
            ...(res.compiled ? { compiled: res.compiled } : {}),
            workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
          });
          this.dirtyFromPreset = true;
          if (res.mountedBlockId) {
            this.selectedBlockId = res.mountedBlockId;
            this.flashHighlight([res.mountedBlockId]);
          }
          this.showUndoToast(`已下载 .safetensors 并回挂画布：${res.relativeLoraPath}`);
        } else if (res.mountRejectedReasonZh) {
          this.flashStatus(res.mountRejectedReasonZh);
        } else {
          this.flashStatus(`已原子落盘至 ComfyUI-Shared：${res.relativeLoraPath}`);
        }

        this.emit();
        return true;
      }

      const errorZh = res.error ?? 'LoRA 下载或校验未通过';
      this.lora = {
        ...this.lora,
        confirmingCandidateId: null,
        lastErrorZh: errorZh,
        candidates: this.lora.candidates.map((c) =>
          c.candidateId === candidateId
            ? { ...c, downloadState: 'failed', downloadErrorZh: errorZh }
            : c,
        ),
      };
      this.flashStatus(errorZh);
      this.emit();
      return false;
    } catch {
      const errorZh = '连接 Host 下载服务失败，请检查网络或代理设置';
      this.lora = {
        ...this.lora,
        confirmingCandidateId: null,
        lastErrorZh: errorZh,
        candidates: this.lora.candidates.map((c) =>
          c.candidateId === candidateId
            ? { ...c, downloadState: 'failed', downloadErrorZh: errorZh }
            : c,
        ),
      };
      this.emit();
      return false;
    }
  }

  async mountLocalLora(
    loraName: string,
    options?: {
      readonly arch?: ModelArch;
      readonly triggerWords?: readonly string[];
      readonly strengthModel?: number;
    },
  ): Promise<boolean> {
    const targetArch = options?.arch ?? inferWorkspaceChainArch(this.workspace);
    if (this.transport.mountLocalLora) {
      try {
        const res = await this.transport.mountLocalLora({
          loraName,
          arch: targetArch,
          ...(options?.triggerWords ? { triggerWords: options.triggerWords } : {}),
          ...(options?.strengthModel !== undefined ? { strengthModel: options.strengthModel } : {}),
        });
        if (res.ok && res.workspace) {
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: `挂载本地 LoRA「${loraName}」`,
              timestamp: Date.now(),
            },
          ];
          this.future = [];
          this.adoptAuthoritativeWorkspace(res.workspace, {
            workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
          });
          this.dirtyFromPreset = true;
          if (res.blockId) {
            this.selectedBlockId = res.blockId;
            this.flashHighlight([res.blockId]);
          }
          this.showUndoToast(`已挂载本地 LoRA：${loraName}`);
          this.emit();
          return true;
        }
        if (res.error) {
          this.lora = { ...this.lora, lastErrorZh: res.error };
          this.flashStatus(res.error);
          this.emit();
        }
        return false;
      } catch {
        // Fall back to local canvas update below when offline
      }
    }

    const existingLora = Object.values(this.workspace.blocks).find(
      (b) => b.kind === 'lora_stack_item',
    );
    if (existingLora) {
      this.updateBlockParam(existingLora.id, 'loraName', loraName);
      if (options?.triggerWords) {
        this.updateBlockParam(existingLora.id, 'triggerWords', options.triggerWords);
      }
      this.flashHighlight([existingLora.id]);
      this.flashStatus(`已挂载本地 LoRA：${loraName}`);
      return true;
    }
    return false;
  }

  // ==================== T007: Cloud-First ai-toolkit LoRA Training Drawer ====================

  openTrainingDrawer(options?: { readonly tab?: TrainingDrawerTab }): void {
    const inferredTab: TrainingDrawerTab =
      options?.tab ??
      (this.training.session &&
      (this.training.session.status === 'training_running' ||
        this.training.session.status === 'cancelling' ||
        this.training.session.status === 'uploading_dataset' ||
        this.training.session.status === 'downloading_artifact' ||
        this.training.session.status === 'verifying_safetensors' ||
        this.training.session.status === 'completed')
        ? 'progress'
        : this.training.session?.gridConfirmed
          ? 'approval'
          : 'dataset');

    this.training = {
      ...this.training,
      open: true,
      activeTab: inferredTab,
      unreadAgentDraftCount: 0,
      lastErrorZh: null,
    };
    this.emit();

    if (!this.training.session) {
      void this.hydrateOrInitTrainingSession();
    }
  }

  closeTrainingDrawer(): void {
    if (!this.training.open) return;
    this.training = {
      ...this.training,
      open: false,
    };
    this.emit();
  }

  setTrainingTab(tab: TrainingDrawerTab): void {
    if (this.training.activeTab === tab) return;
    this.training = {
      ...this.training,
      activeTab: tab,
      lastErrorZh: null,
    };
    this.emit();
  }

  protected async hydrateOrInitTrainingSession(): Promise<TrainingSessionSnapshot | null> {
    this.training = { ...this.training, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      if (this.transport.fetchTrainingState) {
        const stateRes = await this.transport.fetchTrainingState();
        if (stateRes.ok && stateRes.session) {
          this.training = {
            ...this.training,
            isLoading: false,
            session: stateRes.session,
            lastErrorZh: null,
          };
          this.emit();
          return stateRes.session;
        }
      }
      if (this.transport.upsertTrainingSession) {
        const chainArch = inferWorkspaceChainArch(this.workspace);
        const baseArch: Exclude<ModelArch, 'universal'> =
          chainArch === 'illustrious' ? 'illustrious' : 'krea2';
        const initRes = await this.transport.upsertTrainingSession({ baseArch });
        if (initRes.ok && initRes.session) {
          this.training = {
            ...this.training,
            isLoading: false,
            session: initRes.session,
            lastErrorZh: null,
          };
          this.emit();
          return initRes.session;
        }
        this.training = {
          ...this.training,
          isLoading: false,
          lastErrorZh: initRes.error ?? '初始化炼丹会话失败',
        };
        this.emit();
        return null;
      }
    } catch {
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: '离线模式无法连接 Host 初始化炼丹会话',
      };
      this.emit();
      return null;
    }
    this.training = { ...this.training, isLoading: false };
    this.emit();
    return null;
  }

  async updateTrainingSession(patch: {
    readonly baseArch?: Exclude<ModelArch, 'universal'>;
    readonly triggerWord?: string;
    readonly loraSlug?: string;
    readonly targetMode?: TrainingTargetMode;
    readonly cloudProviderId?: TrainingCloudProviderId;
    readonly customWorkerUrl?: string;
    readonly steps?: number;
    readonly loraRank?: number;
    readonly learningRate?: number;
    readonly createNew?: boolean;
  }): Promise<TrainingSessionSnapshot | null> {
    if (!this.transport.upsertTrainingSession) return null;
    this.training = { ...this.training, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      const { createNew, ...rest } = patch;
      const res = await this.transport.upsertTrainingSession({
        ...(!createNew && this.training.session?.sessionId
          ? { sessionId: this.training.session.sessionId }
          : {}),
        ...rest,
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isLoading: false,
          session: res.session,
          ...(createNew ? { activeTab: 'dataset' as const } : {}),
          lastErrorZh: null,
        };
        this.emit();
        return res.session;
      }
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: res.error ?? '更新炼丹参数失败',
      };
      this.emit();
      return null;
    } catch {
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: '更新炼丹参数请求失败',
      };
      this.emit();
      return null;
    }
  }

  async importTrainingDataset(params: {
    readonly mode: TrainingDatasetSourceKind;
    readonly files?: readonly {
      readonly filename: string;
      readonly dataUrl?: string;
      readonly base64?: string;
      readonly caption?: string;
    }[];
    readonly folderPath?: string;
    readonly query?: string;
    readonly count?: number;
  }): Promise<boolean> {
    if (!this.transport.importTrainingDataset) return false;
    this.training = { ...this.training, isImporting: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.importTrainingDataset({
        ...(this.training.session?.sessionId ? { sessionId: this.training.session.sessionId } : {}),
        ...params,
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isImporting: false,
          session: res.session,
          lastErrorZh: null,
        };
        this.flashStatus(`已导入 ${res.addedCount ?? 0} 张图集素材，当前保留 ${res.session.includedCount} 张`);
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isImporting: false,
        lastErrorZh: res.error ?? '导入图集失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isImporting: false,
        lastErrorZh: '导入图集网络请求异常',
      };
      this.emit();
      return false;
    }
  }

  async curateTrainingDataset(params: {
    readonly action:
      | 'toggle_include'
      | 'update_caption'
      | 'remove_image'
      | 'include_all'
      | 'batch_sync_trigger';
    readonly imageId?: string;
    readonly included?: boolean;
    readonly caption?: string;
    readonly captionVerified?: boolean;
  }): Promise<boolean> {
    if (!this.transport.curateTrainingDataset) return false;
    try {
      const res = await this.transport.curateTrainingDataset({
        ...(this.training.session?.sessionId ? { sessionId: this.training.session.sessionId } : {}),
        ...params,
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          session: res.session,
          lastErrorZh: null,
        };
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        lastErrorZh: res.error ?? '更新筛选网格失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        lastErrorZh: '筛选网格同步失败',
      };
      this.emit();
      return false;
    }
  }

  async confirmTrainingDatasetGrid(): Promise<boolean> {
    if (!this.transport.confirmTrainingGrid) return false;
    this.training = { ...this.training, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.confirmTrainingGrid(this.training.session?.sessionId);
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isLoading: false,
          session: res.session,
          activeTab: 'approval',
          lastErrorZh: null,
        };
        this.flashStatus(`已确认 ${res.session.includedCount} 张筛选图集，请核对费用与风险审批单`);
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: res.error ?? '确认筛选网格失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: '确认筛选网格请求失败',
      };
      this.emit();
      return false;
    }
  }

  async approveAndStartTraining(options?: {
    readonly acknowledgedLocalRisk?: boolean;
  }): Promise<boolean> {
    const session = this.training.session;
    if (!session || !session.ticket.confirmationToken) {
      this.training = {
        ...this.training,
        lastErrorZh: '请先在图集网格确认素材以生成人工审批票据。',
      };
      this.emit();
      return false;
    }
    if (!this.transport.approveTraining) return false;

    this.training = { ...this.training, isSubmittingApproval: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.approveTraining({
        sessionId: session.sessionId,
        ticketId: session.ticket.ticketId,
        confirmationToken: session.ticket.confirmationToken,
        userApproved: true,
        ...(options?.acknowledgedLocalRisk ? { acknowledgedLocalRisk: true } : {}),
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isSubmittingApproval: false,
          session: res.session,
          activeTab: 'progress',
          lastErrorZh: null,
        };
        this.flashStatus('已通过人工审批并启动云端 ai-toolkit 训练');
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isSubmittingApproval: false,
        lastErrorZh: res.error ?? '炼丹审批未通过',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isSubmittingApproval: false,
        lastErrorZh: '发送炼丹人工审批请求失败',
      };
      this.emit();
      return false;
    }
  }

  async cancelTrainingJob(): Promise<boolean> {
    if (!this.transport.cancelTraining || !this.training.session) return false;
    try {
      const res = await this.transport.cancelTraining(this.training.session.sessionId);
      if (res.session) {
        const nextErr =
          !res.ok
            ? (res.error ?? res.session.errorZh ?? '远端取消失败，远端 GPU 可能仍在计费，系统将继续轮询直至远端确认终态')
            : (res.session.errorZh ?? null);
        this.training = {
          ...this.training,
          session: res.session,
          lastErrorZh: nextErr,
        };
        if (res.session.status === 'cancelled') {
          this.flashStatus('远端已确认中止云端炼丹任务');
        } else if (res.session.status === 'cancelling') {
          this.flashStatus(
            nextErr ?? '已发送远端中止指令，正在轮询等待远端确认停止计费…',
          );
        } else if (res.session.status === 'completed') {
          this.flashStatus('取消与远端完成并发，远端已完成训练并产出权重');
        }
        this.emit();
        return res.ok;
      }
      if (!res.ok) {
        const errMsg = res.error ?? '远端取消请求失败，请检查云端控制台状态';
        this.training = { ...this.training, lastErrorZh: errMsg };
        this.flashStatus(errMsg);
        this.emit();
      }
      return false;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '远端取消请求网络异常';
      this.training = { ...this.training, lastErrorZh: errMsg };
      this.flashStatus(errMsg);
      this.emit();
      return false;
    }
  }

  async buildTrainingVerificationCanvas(strengthModel = 0.8): Promise<boolean> {
    const activeSession = this.training.session;
    if (!this.transport.buildTrainingVerificationCanvas || !activeSession) return false;
    const sessionId = activeSession.sessionId;
    this.training = { ...this.training, isBuildingCanvas: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.buildTrainingVerificationCanvas({
        sessionId,
        strengthModel,
      });
      if (res.ok) {
        this.past = [
          ...this.past.slice(-(this.maxUndo - 1)),
          {
            workspace: this.workspace,
            labelZh: `一键生成炼丹验收画布「${res.triggerWord}」`,
            timestamp: Date.now(),
          },
        ];
        this.future = [];
        this.adoptAuthoritativeWorkspace(res.workspace, {
          compiled: res.compiled,
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
        this.dirtyFromPreset = true;
        this.selectedBlockId = res.mountedBlockId;
        this.flashHighlight([res.mountedBlockId, res.promptBlockId].filter(Boolean));
        this.training = {
          ...this.training,
          isBuildingCanvas: false,
          open: false,
          ...(res.session ? { session: res.session } : {}),
          lastErrorZh: null,
        };
        this.showUndoToast(res.summaryZh);
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isBuildingCanvas: false,
        lastErrorZh: res.error ?? '生成验收画布失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isBuildingCanvas: false,
        lastErrorZh: '生成炼丹验收画布请求异常',
      };
      this.emit();
      return false;
    }
  }

}
