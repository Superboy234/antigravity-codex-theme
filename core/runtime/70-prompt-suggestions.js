/**
 * Part 70: Claude Code-style Prompt Suggestions (Ghost Text + Tab/RightArrow Accept)
 */
  function cleanupPromptSuggestionsDom() {
    try {
      document.querySelectorAll('.ag-prompt-ghost-overlay').forEach((el) => {
        if (el.parentElement) el.parentElement.removeAttribute('data-ag-has-suggestion');
        el.remove();
      });
      document.querySelectorAll('[data-ag-has-suggestion]').forEach((el) => {
        el.removeAttribute('data-ag-has-suggestion');
      });
    } catch {}
    try {
      delete window.__ag_on_prompt_suggestion;
    } catch {
      window.__ag_on_prompt_suggestion = null;
    }
  }

  function clearPersistedPromptSuggestions() {
    try {
      delete window.__ag_ps_persist;
    } catch {
      window.__ag_ps_persist = null;
    }
  }

  function getPersistedPromptSuggestions(modelKey) {
    const existing = window.__ag_ps_persist;
    if (
      existing &&
      existing.modelKey === modelKey &&
      existing.suggestions instanceof Map &&
      existing.scopeSuggestions instanceof Map &&
      existing.dismissed instanceof Set &&
      existing.dismissedAssistants instanceof Set
    ) {
      return existing;
    }
    const fresh = {
      modelKey,
      suggestions: new Map(),
      scopeSuggestions: new Map(),
      dismissed: new Set(),
      dismissedAssistants: new Set()
    };
    window.__ag_ps_persist = fresh;
    return fresh;
  }

  function mountPromptSuggestions() {
    cleanupPromptSuggestionsDom();
    if (IS_SWARM_PLUGIN_FRAME || !ENABLED || !MODULES.promptSuggestions) {
      clearPersistedPromptSuggestions();
      return;
    }
    if (!document.body) return;
    (function initPromptSuggestions() {
      const OVERLAY_CLASS = 'ag-prompt-ghost-overlay';
      const HAS_SUGGESTION_ATTR = 'data-ag-has-suggestion';
      const CANCEL_BTN_SELECTOR =
        '[data-testid="input-cancel-button"], [data-tooltip-id="input-send-button-cancel-tooltip"], [aria-label^="Cancel ("], [aria-label^="取消生成"], [aria-label^="取消 ("]';
      const SIDE_CONTAINER_SELECTOR = '[data-testid="side-question-tab-content"]';
      const SIDE_COMPOSER_SELECTOR = '[data-testid="side-question-tab-composer"]';
      const SUBAGENT_CONTAINER_SELECTOR = '[data-media-drop-scope="subpane"]';
      const SUBAGENT_COMPOSER_SELECTOR = '[data-testid="subagent-tab-composer"]';
      const SUBAGENT_CONV_SELECTOR = '[data-testid="subagent-tab-conversation"]';
      const CONV_VIEW_SELECTOR = '[data-testid="conversation-view"]';
      const USER_MSG_SELECTOR = '[data-testid="user-message-content"], .agy-user-bubble';
      const MAX_DISMISSED_CACHE = 64;
      const MAX_SUGGESTION_CACHE = 64;
      const MAX_BG_GENERATING_CACHE = 32;
      const activeModelKey =
        typeof boot !== 'undefined' &&
        boot &&
        boot.userConfig &&
        typeof boot.userConfig.promptSuggestionModel === 'string'
          ? boot.userConfig.promptSuggestionModel.trim()
          : '';
      const persisted = getPersistedPromptSuggestions(activeModelKey);
      const ASSISTANT_MAX_CHARS = 1400;
      const ASSISTANT_HEAD_CHARS = 400;
      const ASSISTANT_TAIL_CHARS = 1000;
      const TRIVIAL_REPLY_MAX_CHARS = 24;
      const TRIVIAL_ACK_RE =
        /^(?:ok|okay|done|sure|got it|understood|noted|thanks|thank you|thx|好的|好哒|收到|明白|明白了|了解|知道了|完成|已完成|搞定|已搞定|谢谢|感谢|嗯|嗯嗯)$/i;
      const INFLIGHT_TIMEOUT_MS = 90000;
      const RETRY_BACKOFF_MS = 2500;
      const MAX_TICK_WAIT_MS = 600;
      const CANCEL_SETTLE_DELAY_MS = 50;
      const SUBMIT_PROBE_DELAY_MS = 30;
      const WARMUP_EDGE_COOLDOWN_MS = 5000;
      const WARMUP_KEEPALIVE_MS = 60000;
      const CANCEL_OBSERVED_ATTRS = new Set(['data-testid', 'data-tooltip-id', 'aria-label']);
      const CASCADE_PLACEHOLDER_RE =
        /^(?:conversation|new|draft|empty|none|null|undefined|unknown|placeholder|default|pending)$/i;
      const CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const CASCADE_ID_RE = /^[0-9a-zA-Z_-]{8,128}$/;

      let disposed = false;
      let reqSeq = 0;
      const composingEditors = new Set();
      let imeKey229Editor = null;
      let globalComposingFallback = false;
      let globalImeKey229Fallback = false;
      let imeKey229RafId = null;
      let isAccepting = false;
      let scanTimer = null;
      let scanFirstScheduledAt = 0;
      let scanUrgentDueAt = 0;
      let lastWarmupPingAt = 0;
      let fastReconcileRafId = null;
      const paneStates = new Map();
      const backgroundGenerating = new Map();
      const suggestionCache = persisted.suggestions;
      const scopeSuggestionCache = persisted.scopeSuggestions;
      const dismissedFingerprints = persisted.dismissed;
      const dismissedAssistants = persisted.dismissedAssistants;
      const armedFingerprints = new Set();
      const inflightRequests = new Map();
      const createdOverlays = new Set();
      const pendingRafs = new Set();

      function isValidCascadeId(raw) {
        const s = String(raw || '').trim();
        if (!s || CASCADE_PLACEHOLDER_RE.test(s)) return false;
        return CASCADE_UUID_RE.test(s) || CASCADE_ID_RE.test(s);
      }

      function lruSet(map, key, value, limit) {
        if (!key) return;
        map.delete(key);
        map.set(key, value);
        if (map.size > limit) {
          const oldest = map.keys().next().value;
          map.delete(oldest);
        }
      }

      function lruAdd(set, key, limit) {
        if (!key) return;
        set.delete(key);
        set.add(key);
        if (set.size > limit) {
          const oldest = set.values().next().value;
          set.delete(oldest);
        }
      }

      function getScopeAssistantKey(scopeKey, assistantTailHash, hasValidScope) {
        if (!hasValidScope || !scopeKey || !assistantTailHash) return '';
        return `${scopeKey}||${assistantTailHash}`;
      }

      function isTurnDismissed(pane, turn) {
        if (!turn || !turn.fingerprint) return false;
        if (dismissedFingerprints.has(turn.fingerprint)) return true;
        if (!turn.lastUser) {
          const saKey = getScopeAssistantKey(
            pane && pane.scopeKey,
            turn.assistantTailHash,
            Boolean(getBackgroundGeneratingKey(pane))
          );
          if (saKey && dismissedAssistants.has(saKey)) return true;
        }
        return false;
      }

      function markDismissed(fp, scopeKey = '', assistantTailHash = '', hasValidScope = false) {
        if (!fp) return;
        lruAdd(dismissedFingerprints, fp, MAX_DISMISSED_CACHE);
        suggestionCache.delete(fp);
        armedFingerprints.delete(fp);
        if (hasValidScope && scopeKey) {
          const scoped = scopeSuggestionCache.get(scopeKey);
          if (scoped && (!assistantTailHash || scoped.assistantTailHash === assistantTailHash)) {
            if (scoped.fp && scoped.fp !== fp) {
              lruAdd(dismissedFingerprints, scoped.fp, MAX_DISMISSED_CACHE);
              suggestionCache.delete(scoped.fp);
              armedFingerprints.delete(scoped.fp);
            }
            scopeSuggestionCache.delete(scopeKey);
          }
          const saKey = getScopeAssistantKey(scopeKey, assistantTailHash, true);
          if (saKey) lruAdd(dismissedAssistants, saKey, MAX_DISMISSED_CACHE);
        }
      }

      function cacheSuggestion(meta, text) {
        if (!meta || !meta.fingerprint) return;
        armedFingerprints.delete(meta.fingerprint);
        lruSet(suggestionCache, meta.fingerprint, text, MAX_SUGGESTION_CACHE);
        if (meta.hasValidScope && meta.scopeKey && meta.assistantTailHash) {
          lruSet(
            scopeSuggestionCache,
            meta.scopeKey,
            { fp: meta.fingerprint, assistantTailHash: meta.assistantTailHash, text },
            MAX_SUGGESTION_CACHE
          );
        }
      }

      function findCachedSuggestion(pane, turn) {
        if (!turn || !turn.fingerprint || isTurnDismissed(pane, turn)) return null;
        if (suggestionCache.has(turn.fingerprint)) {
          const text = suggestionCache.get(turn.fingerprint);
          lruSet(suggestionCache, turn.fingerprint, text, MAX_SUGGESTION_CACHE);
          return { text };
        }
        // Fallback only when virtual scrolling omits the user message within a confirmed cascade scope
        if (!turn.lastUser && getBackgroundGeneratingKey(pane)) {
          const scoped = scopeSuggestionCache.get(pane.scopeKey);
          if (
            scoped &&
            scoped.assistantTailHash === turn.assistantTailHash &&
            !dismissedFingerprints.has(scoped.fp)
          ) {
            lruSet(scopeSuggestionCache, pane.scopeKey, scoped, MAX_SUGGESTION_CACHE);
            return { text: scoped.text };
          }
        }
        return null;
      }

      function doesTurnMatchMeta(pane, turn, meta) {
        if (!pane || !turn || !meta) return false;
        if (turn.fingerprint === meta.fingerprint) return true;
        return Boolean(
          !turn.lastUser &&
            meta.hasValidScope &&
            getBackgroundGeneratingKey(pane) &&
            pane.scopeKey === meta.scopeKey &&
            turn.assistantTailHash &&
            turn.assistantTailHash === meta.assistantTailHash
        );
      }

      function findInflightForTurn(pane, turn) {
        for (const meta of inflightRequests.values()) {
          if (doesTurnMatchMeta(pane, turn, meta)) return meta;
        }
        return null;
      }

      function takeInflightRequest(reqId) {
        const meta = inflightRequests.get(reqId);
        if (!meta) return null;
        inflightRequests.delete(reqId);
        if (meta.timer) {
          clearTimeout(meta.timer);
          meta.timer = null;
        }
        return meta;
      }

      function cancelInflightRequests(predicate) {
        for (const [reqId, meta] of Array.from(inflightRequests.entries())) {
          if (!predicate(meta)) continue;
          takeInflightRequest(reqId);
        }
      }

      function getBackgroundGeneratingKey(pane) {
        if (!pane || !isValidCascadeId(pane.cascadeId) || !pane.scopeKey) return '';
        return pane.scopeKey;
      }

      function trackBackgroundGenerating(bgKey, baselineFp) {
        if (!bgKey) return;
        const effectiveBaseline = backgroundGenerating.has(bgKey)
          ? backgroundGenerating.get(bgKey)
          : baselineFp || '';
        backgroundGenerating.delete(bgKey);
        backgroundGenerating.set(bgKey, effectiveBaseline);
        if (backgroundGenerating.size > MAX_BG_GENERATING_CACHE) {
          const oldest = backgroundGenerating.keys().next().value;
          backgroundGenerating.delete(oldest);
        }
      }

      function maybePrewarmDaemon(isRisingEdge = false) {
        if (disposed || typeof window.__agRequestPromptSuggestion !== 'function') return false;
        const now = Date.now();
        const minInterval = isRisingEdge ? WARMUP_EDGE_COOLDOWN_MS : WARMUP_KEEPALIVE_MS;
        if (lastWarmupPingAt > 0 && now - lastWarmupPingAt < minInterval) return false;
        lastWarmupPingAt = now;
        try {
          window.__agRequestPromptSuggestion(JSON.stringify({ warmupOnly: true }));
          return true;
        } catch {
          return false;
        }
      }

      function truncateAssistantText(text) {
        if (!text || text.length <= ASSISTANT_MAX_CHARS) return text;
        let headEnd = ASSISTANT_HEAD_CHARS;
        const lastHeadCode = text.charCodeAt(headEnd - 1);
        if (lastHeadCode >= 0xd800 && lastHeadCode <= 0xdbff) {
          headEnd -= 1;
        }
        let tailStart = text.length - ASSISTANT_TAIL_CHARS;
        const firstTailCode = text.charCodeAt(tailStart);
        if (firstTailCode >= 0xdc00 && firstTailCode <= 0xdfff) {
          tailStart += 1;
        }
        return `${text.slice(0, headEnd)}\n...\n${text.slice(tailStart)}`;
      }

      function isTrivialAssistantReply(text) {
        const trimmed = String(text || '').trim();
        if (!trimmed) return true;
        if (/[?？]/.test(trimmed)) return false;
        if (trimmed.length > TRIVIAL_REPLY_MAX_CHARS) return false;
        const normalized = trimmed
          .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (!normalized) return true;
        return TRIVIAL_ACK_RE.test(normalized);
      }

      function createPaneState(scopeKey) {
        return {
          scopeKey: scopeKey || '',
          currentSuggestion: '',
          currentFingerprint: '',
          inflightFingerprint: '',
          inflightReqId: '',
          inflightTimer: null,
          retryFingerprint: '',
          retryAfterMs: 0,
          retryCount: 0,
          retryTimer: null,
          wasGenerating: false,
          seenIdleFingerprint: '',
          awaitingReply: false,
          armedFingerprint: ''
        };
      }

      function getOrCreatePaneState(pane) {
        let state = paneStates.get(pane.editor);
        if (!state) {
          state = createPaneState(pane.scopeKey);
          paneStates.set(pane.editor, state);
        }
        return state;
      }

      function clearInflightState(state) {
        if (!state) return;
        if (state.inflightTimer) {
          clearTimeout(state.inflightTimer);
          state.inflightTimer = null;
        }
        state.inflightReqId = '';
        state.inflightFingerprint = '';
      }

      function clearRetryState(state) {
        if (!state) return;
        if (state.retryTimer) {
          clearTimeout(state.retryTimer);
          state.retryTimer = null;
        }
        state.retryFingerprint = '';
        state.retryAfterMs = 0;
        state.retryCount = 0;
      }

      function scheduleRetryAfterBackoff(state, fp, delayMs = RETRY_BACKOFF_MS) {
        if (!state || !fp || disposed) return;
        const nextCount = state.retryFingerprint === fp ? state.retryCount + 1 : 1;
        if (state.retryTimer) {
          clearTimeout(state.retryTimer);
          state.retryTimer = null;
        }
        state.retryFingerprint = fp;
        state.retryCount = nextCount;
        state.retryAfterMs = Date.now() + delayMs;
        // Automatically retry once after backoff for transient drops/warmup; subsequent retries wait for organic ticks
        if (nextCount <= 1) {
          state.retryTimer = setTimeout(() => {
            state.retryTimer = null;
            if (state.retryFingerprint === fp) {
              state.retryAfterMs = 0;
            }
            if (!disposed) tick();
          }, delayMs);
        }
      }

      function clearPaneState(state, { clearInflight = true } = {}) {
        if (!state) return;
        state.currentSuggestion = '';
        state.currentFingerprint = '';
        clearRetryState(state);
        if (clearInflight) {
          clearInflightState(state);
        }
      }

      function resetPaneScopeState(state, nextScopeKey) {
        if (!state) return;
        state.scopeKey = nextScopeKey || '';
        clearPaneState(state, { clearInflight: true });
        state.wasGenerating = false;
        state.seenIdleFingerprint = '';
        state.awaitingReply = false;
        state.armedFingerprint = '';
      }

      function prunePaneStates(panes) {
        const activeEditors = new Set();
        for (let i = 0; i < panes.length; i++) {
          activeEditors.add(panes[i].editor);
        }
        for (const editor of composingEditors) {
          if (!activeEditors.has(editor)) composingEditors.delete(editor);
        }
        if (imeKey229Editor && !activeEditors.has(imeKey229Editor)) {
          cancelImeKey229Raf();
          imeKey229Editor = null;
        }
        for (const editor of Array.from(paneStates.keys())) {
          if (!activeEditors.has(editor)) {
            const st = paneStates.get(editor);
            clearInflightState(st);
            clearRetryState(st);
            paneStates.delete(editor);
          }
        }
      }

      function hasVisibleOverlay() {
        for (const ov of createdOverlays) {
          if (ov && !ov.hidden) return true;
        }
        return false;
      }

      function paneHasRenderableSuggestion(state) {
        return Boolean(
          state &&
            state.currentSuggestion &&
            state.currentFingerprint &&
            !dismissedFingerprints.has(state.currentFingerprint)
        );
      }

      function paneNeedsFastReconcile(state) {
        return Boolean(state && (state.inflightReqId || paneHasRenderableSuggestion(state)));
      }

      function hasAnyRenderableSuggestion() {
        if (hasVisibleOverlay()) return true;
        for (const state of paneStates.values()) {
          if (paneHasRenderableSuggestion(state)) return true;
        }
        return false;
      }

      function needsFastReconcile() {
        if (hasVisibleOverlay()) return true;
        for (const state of paneStates.values()) {
          if (paneNeedsFastReconcile(state)) return true;
        }
        return false;
      }

      function isElementHidden(el) {
        if (!el) return false;
        try {
          if (el.closest && el.closest('[hidden]')) return true;
          if (typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(el);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
          }
        } catch {}
        return false;
      }

      function isVisibleNode(el) {
        if (!el || isElementHidden(el)) return false;
        try {
          const rect = el.getBoundingClientRect();
          return rect.height > 0;
        } catch {
          return false;
        }
      }

      function getNodeText(el) {
        if (!el) return '';
        const rawInner = el.innerText;
        const raw = rawInner !== undefined && rawInner !== null ? rawInner : el.textContent || '';
        return String(raw).trim();
      }

      function hashText(str) {
        let h = 2166136261;
        for (let i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36);
      }

      function hasVisibleHomeGreeting() {
        try {
          const homeEl = document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]');
          return Boolean(homeEl && !isElementHidden(homeEl));
        } catch {
          return false;
        }
      }

      function extractNodeFiberCascadeId(node, boundaryEl) {
        try {
          if (!node) return '';
          const fk = Object.keys(node).find(
            (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
          );
          let cur = fk ? node[fk] : null;
          for (let i = 0; i < 40 && cur; i++, cur = cur.return) {
            if (
              boundaryEl &&
              cur.stateNode &&
              cur.stateNode.nodeType === 1 &&
              cur.stateNode !== boundaryEl &&
              (!boundaryEl.contains || !boundaryEl.contains(cur.stateNode))
            ) {
              break;
            }
            const props = cur.memoizedProps;
            if (!props) continue;
            const val = props.value;
            const asp =
              val &&
              ((val.cascadeContext && val.cascadeContext.state && val.cascadeContext.state.agentStateProvider) ||
                val.agentStateProvider);
            if (asp && typeof asp.getState === 'function') {
              const st = asp.getState();
              const cid = st && st.conversationId ? String(st.conversationId).trim() : '';
              if (isValidCascadeId(cid)) return cid;
            }
            const directCid = props.cascadeId || props.conversationId;
            if (typeof directCid === 'string' && isValidCascadeId(directCid)) {
              return directCid.trim();
            }
          }
        } catch {}
        return '';
      }

      function extractRouteCascadeId() {
        try {
          const pathStr = String((window.location && window.location.pathname) || '');
          const mRoute = pathStr.match(/\/c\/([^/?#]+)/i);
          if (mRoute && mRoute[1]) {
            const routeCid = mRoute[1].trim();
            if (isValidCascadeId(routeCid)) return routeCid;
          }
          const mainViews = Array.from(document.querySelectorAll(CONV_VIEW_SELECTOR)).filter(
            (el) => !isElementHidden(el)
          );
          if (mainViews.length === 1) {
            const viewCid = String(
              mainViews[0].getAttribute('data-cascade-id') ||
                mainViews[0].getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(viewCid)) return viewCid;
          }
          if (!hasVisibleHomeGreeting()) {
            const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
            const selCid = selRow ? String(selRow.getAttribute('data-cascade-id') || '').trim() : '';
            if (isValidCascadeId(selCid)) return selCid;
          }
        } catch {}
        return '';
      }

      function extractMainPaneCascadeId(editor, convView, cidHolder, allowGlobalFallback) {
        try {
          if (convView) {
            const attrCid = String(
              convView.getAttribute('data-cascade-id') ||
                convView.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(attrCid)) return attrCid;
          }
          if (cidHolder) {
            const holderCid = String(
              cidHolder.getAttribute('data-cascade-id') ||
                cidHolder.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(holderCid)) return holderCid;
          }
          const nearCid =
            editor && editor.closest ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          if (
            nearCid &&
            (!nearCid.closest ||
              (!nearCid.closest(SIDE_CONTAINER_SELECTOR) &&
                !nearCid.closest(SUBAGENT_COMPOSER_SELECTOR) &&
                !nearCid.closest(SUBAGENT_CONV_SELECTOR) &&
                !nearCid.closest(SUBAGENT_CONTAINER_SELECTOR)))
          ) {
            const nearVal = String(
              nearCid.getAttribute('data-cascade-id') ||
                nearCid.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(nearVal)) return nearVal;
          }
          const inputBox =
            editor && editor.closest ? editor.closest('[id="antigravity.agentSidePanelInputBox"]') : null;
          const fiberCid =
            extractNodeFiberCascadeId(editor, null) ||
            extractNodeFiberCascadeId(inputBox, null) ||
            extractNodeFiberCascadeId(convView, null);
          if (isValidCascadeId(fiberCid)) return fiberCid;
        } catch {}
        return allowGlobalFallback ? extractRouteCascadeId() : '';
      }

      function extractSidePaneCascadeId(sideContent, editor) {
        try {
          const convEl = sideContent ? sideContent.querySelector('[data-testid="side-question-tab-conversation"]') : null;
          if (sideContent) {
            const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
            if (isValidCascadeId(attrCid)) return attrCid;
            const selfCid = String(sideContent.getAttribute('data-cascade-id') || '').trim();
            if (isValidCascadeId(selfCid)) return selfCid;
          }
          const holder =
            editor && editor.closest ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          if (holder && (!sideContent || sideContent.contains(holder))) {
            const holderCid = String(
              holder.getAttribute('data-cascade-id') ||
                holder.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(holderCid)) return holderCid;
          }
          if (!sideContent || !sideContent.querySelector('[data-testid="side-question-tab-empty"]')) {
            const fiberCid =
              extractNodeFiberCascadeId(convEl, sideContent) ||
              extractNodeFiberCascadeId(editor, sideContent) ||
              extractNodeFiberCascadeId(sideContent, sideContent);
            if (isValidCascadeId(fiberCid)) return fiberCid;
          }
        } catch {}
        return '';
      }

      function extractSubagentPaneCascadeId(subpane, editor) {
        try {
          const convEl = subpane ? subpane.querySelector(SUBAGENT_CONV_SELECTOR) : null;
          if (subpane) {
            const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
            if (isValidCascadeId(attrCid)) return attrCid;
            const selfCid = String(subpane.getAttribute('data-cascade-id') || '').trim();
            if (isValidCascadeId(selfCid)) return selfCid;
          }
          const holder =
            editor && editor.closest ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          if (holder && (!subpane || subpane.contains(holder))) {
            const holderCid = String(
              holder.getAttribute('data-cascade-id') ||
                holder.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(holderCid)) return holderCid;
          }
          const fiberCid =
            extractNodeFiberCascadeId(convEl, subpane) ||
            extractNodeFiberCascadeId(editor, subpane) ||
            extractNodeFiberCascadeId(subpane, subpane);
          if (isValidCascadeId(fiberCid)) return fiberCid;
        } catch {}
        return '';
      }

      function buildPaneScopeKey(kind, cascadeId, fallbackIndex) {
        if (cascadeId) {
          return `${kind}|cid:${cascadeId}`;
        }
        const pathStr = String((window.location && window.location.pathname) || '');
        const searchStr = String((window.location && window.location.search) || '');
        const titleStr = String(document.title || '');
        return `${kind}|idx:${fallbackIndex}|${pathStr}|${searchStr}|${titleStr}`;
      }

      function discoverPanes() {
        const rawEditors = Array.from(document.querySelectorAll('[data-lexical-editor="true"]')).filter((ed) => {
          if (isElementHidden(ed)) return false;
          try {
            const rect = ed.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          } catch {
            return false;
          }
        });

        const mainEntries = [];
        const sideEntries = [];
        const subagentEntries = [];

        for (let i = 0; i < rawEditors.length; i++) {
          const editor = rawEditors[i];
          const sideContent = editor.closest ? editor.closest(SIDE_CONTAINER_SELECTOR) : null;
          const sideComposer = editor.closest ? editor.closest(SIDE_COMPOSER_SELECTOR) : null;
          const subagentComposer =
            !sideContent && !sideComposer && editor.closest ? editor.closest(SUBAGENT_COMPOSER_SELECTOR) : null;
          if (sideContent || sideComposer) {
            const container = sideContent || (sideComposer ? sideComposer.parentElement : null);
            if (container && isElementHidden(container)) continue;
            sideEntries.push({ editor, sideContent, container });
          } else if (subagentComposer) {
            const subpane =
              (subagentComposer.closest ? subagentComposer.closest(SUBAGENT_CONTAINER_SELECTOR) : null) ||
              subagentComposer.parentElement ||
              null;
            if (subpane && isElementHidden(subpane)) continue;
            subagentEntries.push({ editor, subpane, container: subpane });
          } else {
            const convView = editor.closest ? editor.closest(CONV_VIEW_SELECTOR) : null;
            const cidHolder =
              !convView && editor.closest
                ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]')
                : null;
            const safeCidHolder =
              cidHolder &&
              (!cidHolder.closest ||
                (!cidHolder.closest(SIDE_CONTAINER_SELECTOR) &&
                  !cidHolder.closest(SUBAGENT_COMPOSER_SELECTOR) &&
                  !cidHolder.closest(SUBAGENT_CONV_SELECTOR) &&
                  !cidHolder.closest(SUBAGENT_CONTAINER_SELECTOR)))
                ? cidHolder
                : null;
            const container = convView || safeCidHolder || null;
            if (container && isElementHidden(container)) continue;
            mainEntries.push({ editor, convView, cidHolder: safeCidHolder, container });
          }
        }

        const allowRouteFallback = mainEntries.length === 1;
        const panes = [];

        for (let i = 0; i < mainEntries.length; i++) {
          const entry = mainEntries[i];
          const container = entry.container || (mainEntries.length === 1 ? document : null);
          const cascadeId = extractMainPaneCascadeId(
            entry.editor,
            entry.convView,
            entry.cidHolder,
            allowRouteFallback
          );
          const scopeKey = buildPaneScopeKey('main', cascadeId, i);
          panes.push({
            kind: 'main',
            editor: entry.editor,
            container,
            cascadeId,
            scopeKey,
            conversationId: cascadeId || `main:${hashText(scopeKey)}`,
            generating: undefined,
            turn: undefined
          });
        }

        for (let i = 0; i < sideEntries.length; i++) {
          const entry = sideEntries[i];
          const cascadeId = extractSidePaneCascadeId(entry.sideContent, entry.editor);
          const scopeKey = buildPaneScopeKey('side', cascadeId, i);
          panes.push({
            kind: 'side',
            editor: entry.editor,
            container: entry.container,
            cascadeId,
            scopeKey,
            conversationId: cascadeId || `side:${hashText(scopeKey)}`,
            generating: undefined,
            turn: undefined
          });
        }

        for (let i = 0; i < subagentEntries.length; i++) {
          const entry = subagentEntries[i];
          const cascadeId = extractSubagentPaneCascadeId(entry.subpane, entry.editor);
          const scopeKey = buildPaneScopeKey('subagent', cascadeId, i);
          panes.push({
            kind: 'subagent',
            editor: entry.editor,
            container: entry.container,
            cascadeId,
            scopeKey,
            conversationId: cascadeId || `subagent:${hashText(scopeKey)}`,
            generating: undefined,
            turn: undefined
          });
        }

        return panes;
      }

      function belongsToPane(el, pane) {
        if (!el || !pane || !pane.container) return false;
        if (pane.kind === 'side') {
          if (el.closest && el.closest(SUBAGENT_COMPOSER_SELECTOR + ', ' + SUBAGENT_CONV_SELECTOR)) {
            return false;
          }
          const closestSide = el.closest ? el.closest(SIDE_CONTAINER_SELECTOR) : null;
          if (closestSide && pane.container !== document && closestSide !== pane.container) {
            return false;
          }
          return true;
        }
        if (pane.kind === 'subagent') {
          if (el.closest && el.closest(SIDE_CONTAINER_SELECTOR + ', ' + SIDE_COMPOSER_SELECTOR)) {
            return false;
          }
          const closestSub = el.closest ? el.closest(SUBAGENT_CONTAINER_SELECTOR) : null;
          if (closestSub && pane.container !== document && closestSub !== pane.container) {
            return false;
          }
          if (pane.container !== document && pane.container.contains && !pane.container.contains(el)) {
            return false;
          }
          return true;
        }
        if (
          el.closest &&
          el.closest(
            SIDE_CONTAINER_SELECTOR +
              ', ' +
              SIDE_COMPOSER_SELECTOR +
              ', ' +
              SUBAGENT_COMPOSER_SELECTOR +
              ', ' +
              SUBAGENT_CONV_SELECTOR +
              ', ' +
              SUBAGENT_CONTAINER_SELECTOR
          )
        ) {
          return false;
        }
        if (pane.container !== document) {
          const containerTestId = pane.container.getAttribute ? pane.container.getAttribute('data-testid') : '';
          if (containerTestId === 'conversation-view' && el.closest) {
            const closestConv = el.closest(CONV_VIEW_SELECTOR);
            if (closestConv && closestConv !== pane.container) return false;
          }
        }
        return true;
      }

      function isPaneFiberGenerating(pane) {
        try {
          if (!pane || !pane.editor) return false;
          if (
            pane.kind === 'side' &&
            !pane.cascadeId &&
            pane.container &&
            pane.container.querySelector &&
            pane.container.querySelector('[data-testid="side-question-tab-empty"]')
          ) {
            return false;
          }
          const boundaryEl = pane.kind === 'side' || pane.kind === 'subagent' ? pane.container : null;
          const fk = Object.keys(pane.editor).find(
            (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
          );
          let cur = fk ? pane.editor[fk] : null;
          for (let i = 0; i < 40 && cur; i++, cur = cur.return) {
            if (
              boundaryEl &&
              cur.stateNode &&
              cur.stateNode.nodeType === 1 &&
              cur.stateNode !== boundaryEl &&
              (!boundaryEl.contains || !boundaryEl.contains(cur.stateNode))
            ) {
              break;
            }
            const props = cur.memoizedProps;
            if (!props) continue;
            const val = props.value;
            const asp =
              val &&
              ((val.cascadeContext && val.cascadeContext.state && val.cascadeContext.state.agentStateProvider) ||
                val.agentStateProvider);
            if (asp && typeof asp.getState === 'function') {
              const st = asp.getState();
              const providerCid = st && st.conversationId ? String(st.conversationId).trim() : '';
              if (pane.cascadeId && isValidCascadeId(providerCid) && providerCid !== pane.cascadeId) {
                return false;
              }
              const aspStatus = Number((st && st.status) || 0);
              const execLoopStatus = Number((st && st.executorLoopStatus) || 0);
              const effRunStatus =
                st && st.executorLoopStatus !== undefined && execLoopStatus !== 0 ? execLoopStatus : aspStatus;
              const execCase =
                st &&
                st.executionStatus &&
                st.executionStatus.status &&
                st.executionStatus.status.case
                  ? String(st.executionStatus.status.case)
                  : '';
              return effRunStatus === 2 || execCase === 'modelRequest';
            }
          }
        } catch {}
        return false;
      }

      function isPaneGenerating(pane) {
        if (!pane || !pane.container || !pane.container.querySelectorAll) return false;
        const buttons = pane.container.querySelectorAll(CANCEL_BTN_SELECTOR);
        for (let i = 0; i < buttons.length; i++) {
          const btn = buttons[i];
          if (belongsToPane(btn, pane) && !isElementHidden(btn)) return true;
        }
        return isPaneFiberGenerating(pane);
      }

      function hasOpenPopupMenu() {
        const menus = document.querySelectorAll('[role="listbox"], [role="menu"], .agy-fastpick');
        for (const m of menus) {
          try {
            const rect = m.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return true;
          } catch {}
        }
        return false;
      }

      function isEditorEmpty(editor) {
        if (!editor) return false;
        const rawText = editor.textContent;
        const raw = rawText !== undefined && rawText !== null ? rawText : editor.innerText || '';
        const text = String(raw)
          .replace(/[\u200B-\u200D\uFEFF\n\r]/g, '')
          .trim();
        return text.length === 0;
      }

      function extractLatestTurn(pane) {
        if (!pane || !pane.container || !pane.container.querySelectorAll) return null;

        const rawAssistantNodes = pane.container.querySelectorAll('[data-markdown-root]');
        let lastAssistantEl = null;
        let lastAssistant = '';
        for (let i = rawAssistantNodes.length - 1; i >= 0; i--) {
          const el = rawAssistantNodes[i];
          if (!belongsToPane(el, pane)) continue;
          if (
            el.closest &&
            el.closest(USER_MSG_SELECTOR + ', [data-lexical-editor="true"], [data-testid="markdown-code-block-preview"]')
          ) {
            continue;
          }
          if (el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-markdown-root]')) {
            continue;
          }
          if (!isVisibleNode(el)) continue;
          const text = getNodeText(el);
          if (text.length > 0) {
            lastAssistantEl = el;
            lastAssistant = text;
            break;
          }
        }
        if (!lastAssistantEl || !lastAssistant) return null;

        const rawUserNodes = pane.container.querySelectorAll(USER_MSG_SELECTOR);
        let lastUserEl = null;
        for (let i = rawUserNodes.length - 1; i >= 0; i--) {
          const el = rawUserNodes[i];
          if (!belongsToPane(el, pane)) continue;
          if (!isVisibleNode(el)) continue;
          lastUserEl = el;
          break;
        }

        const FOLLOWING_BIT = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_FOLLOWING) || 4;
        if (
          lastUserEl &&
          typeof lastAssistantEl.compareDocumentPosition === 'function' &&
          (lastAssistantEl.compareDocumentPosition(lastUserEl) & FOLLOWING_BIT)
        ) {
          return null;
        }

        const lastUser = lastUserEl ? getNodeText(lastUserEl) : '';
        const assistantTail = lastAssistant.slice(-300);
        const assistantTailHash = hashText(assistantTail);
        const fingerprint = `${hashText(pane.scopeKey)}_${hashText(lastUser.slice(-200) + '||' + assistantTail)}`;
        return {
          fingerprint,
          assistantTailHash,
          conversationId: pane.conversationId,
          scopeKey: pane.scopeKey,
          lastUser: lastUser.slice(-600),
          lastAssistant: truncateAssistantText(lastAssistant)
        };
      }

      function evaluatePane(pane) {
        pane.generating = isPaneGenerating(pane);
        pane.turn = pane.generating ? null : extractLatestTurn(pane);
        return pane;
      }

      function reconcilePaneState(pane, state) {
        const scopeChanged = Boolean(state.scopeKey && pane.scopeKey && state.scopeKey !== pane.scopeKey);
        if (scopeChanged) {
          resetPaneScopeState(state, pane.scopeKey);
        } else {
          state.scopeKey = pane.scopeKey;
        }

        const bgKey = getBackgroundGeneratingKey(pane);
        if (pane.generating) {
          const wasAlreadyGenerating = state.wasGenerating;
          if (bgKey) {
            scopeSuggestionCache.delete(bgKey);
            cancelInflightRequests((meta) => meta.hasValidScope && meta.scopeKey === bgKey);
            if (backgroundGenerating.has(bgKey) && !state.seenIdleFingerprint) {
              state.seenIdleFingerprint = backgroundGenerating.get(bgKey);
            }
          }
          trackBackgroundGenerating(bgKey, state.seenIdleFingerprint);
          state.wasGenerating = true;
          state.awaitingReply = false;
          if (state.armedFingerprint) armedFingerprints.delete(state.armedFingerprint);
          state.armedFingerprint = '';
          clearPaneState(state, { clearInflight: true });
          maybePrewarmDaemon(!wasAlreadyGenerating);
          return;
        }

        const justFinished = state.wasGenerating;
        state.wasGenerating = false;
        const turn = pane.turn;
        if (!turn) {
          if (justFinished || state.seenIdleFingerprint) {
            state.awaitingReply = true;
          }
          state.armedFingerprint = '';
          clearPaneState(state, { clearInflight: true });
          return;
        }

        const hadBgGenerating = Boolean(bgKey && backgroundGenerating.has(bgKey));
        const bgBaseline = hadBgGenerating ? backgroundGenerating.get(bgKey) : '';
        if (hadBgGenerating) {
          backgroundGenerating.delete(bgKey);
        }

        const prevIdleFp = state.seenIdleFingerprint;
        const hadActiveArmOrInflight = Boolean(
          !scopeChanged &&
            prevIdleFp &&
            turn.fingerprint !== prevIdleFp &&
            (state.armedFingerprint === prevIdleFp || state.inflightFingerprint === prevIdleFp)
        );
        const shouldArm =
          (justFinished && turn.fingerprint !== prevIdleFp) ||
          (hadBgGenerating && turn.fingerprint !== bgBaseline) ||
          (state.awaitingReply && turn.fingerprint !== prevIdleFp) ||
          hadActiveArmOrInflight;

        state.seenIdleFingerprint = turn.fingerprint;
        state.awaitingReply = false;

        if (state.currentFingerprint && state.currentFingerprint !== turn.fingerprint) {
          clearPaneState(state, { clearInflight: false });
        }
        if (state.inflightFingerprint && state.inflightFingerprint !== turn.fingerprint) {
          clearInflightState(state);
        }
        if (state.retryFingerprint && state.retryFingerprint !== turn.fingerprint) {
          clearRetryState(state);
        }

        if (shouldArm) {
          if (hadActiveArmOrInflight && prevIdleFp) {
            armedFingerprints.delete(prevIdleFp);
            cancelInflightRequests((meta) => meta.fingerprint === prevIdleFp);
          }
          state.armedFingerprint = turn.fingerprint;
          lruAdd(armedFingerprints, turn.fingerprint, MAX_SUGGESTION_CACHE);
        }

        const cached = findCachedSuggestion(pane, turn);
        if (cached) {
          armedFingerprints.delete(turn.fingerprint);
          state.armedFingerprint = '';
          clearRetryState(state);
          state.currentFingerprint = turn.fingerprint;
          state.currentSuggestion = cached.text;
          return;
        }

        if (!state.armedFingerprint && armedFingerprints.has(turn.fingerprint) && !isTurnDismissed(pane, turn)) {
          state.armedFingerprint = turn.fingerprint;
        }
      }

      window.__ag_on_prompt_suggestion = (reqId, payload) => {
        if (disposed || !reqId) return;
        const meta = takeInflightRequest(reqId);
        if (!meta) return;

        const panes = discoverPanes();
        prunePaneStates(panes);

        let matchedPane = null;
        let matchedState = null;
        for (let i = 0; i < panes.length; i++) {
          const st = paneStates.get(panes[i].editor);
          if (st && st.inflightReqId === reqId) {
            matchedPane = panes[i];
            matchedState = st;
            clearInflightState(st);
            break;
          }
        }

        const expectedFp = meta.fingerprint;
        if (!payload || !payload.ok || payload.completed === false) {
          if (!matchedPane || !matchedState) return;
          evaluatePane(matchedPane);
          if (
            matchedPane.generating ||
            !matchedPane.turn ||
            !expectedFp ||
            matchedPane.turn.fingerprint !== expectedFp ||
            (matchedState.scopeKey && matchedState.scopeKey !== matchedPane.scopeKey)
          ) {
            reconcilePaneState(matchedPane, matchedState);
            syncOverlays(panes);
            return;
          }
          matchedState.scopeKey = matchedPane.scopeKey;
          matchedState.currentFingerprint = '';
          matchedState.currentSuggestion = '';
          scheduleRetryAfterBackoff(matchedState, expectedFp);
          syncOverlays(panes);
          return;
        }

        const text = payload.suggestion ? String(payload.suggestion).trim() : '';
        const saKey = getScopeAssistantKey(meta.scopeKey, meta.assistantTailHash, meta.hasValidScope);
        const alreadyDismissed =
          dismissedFingerprints.has(expectedFp) || Boolean(saKey && dismissedAssistants.has(saKey));
        const supersededByGeneration = Boolean(meta.hasValidScope && backgroundGenerating.has(meta.scopeKey));
        if (!alreadyDismissed && !supersededByGeneration) {
          cacheSuggestion(meta, text);
        }

        if (matchedPane && matchedState) {
          evaluatePane(matchedPane);
          if (
            matchedPane.generating ||
            !matchedPane.turn ||
            !doesTurnMatchMeta(matchedPane, matchedPane.turn, meta) ||
            (matchedState.scopeKey && matchedState.scopeKey !== matchedPane.scopeKey)
          ) {
            reconcilePaneState(matchedPane, matchedState);
          }
        }

        if (!alreadyDismissed && !supersededByGeneration) {
          for (let i = 0; i < panes.length; i++) {
            const pane = panes[i];
            if (pane.scopeKey !== meta.scopeKey) continue;
            if (pane.turn === undefined || pane.generating === undefined) {
              evaluatePane(pane);
            }
            if (!pane.generating && pane.turn && doesTurnMatchMeta(pane, pane.turn, meta) && !isTurnDismissed(pane, pane.turn)) {
              const st = getOrCreatePaneState(pane);
              st.scopeKey = pane.scopeKey;
              st.seenIdleFingerprint = pane.turn.fingerprint;
              st.armedFingerprint = '';
              clearRetryState(st);
              st.currentFingerprint = pane.turn.fingerprint;
              st.currentSuggestion = text;
            }
          }
        }
        syncOverlays(panes);
      };

      function requestSuggestion(pane, state, turn) {
        if (!pane || !state || !turn || !turn.fingerprint) return;
        const hasValidScope = Boolean(getBackgroundGeneratingKey(pane));
        if (
          turn.fingerprint === state.currentFingerprint ||
          isTurnDismissed(pane, turn) ||
          turn.fingerprint === state.inflightFingerprint ||
          (state.retryFingerprint === turn.fingerprint && state.retryAfterMs > Date.now())
        ) {
          return;
        }
        const existingInflight = findInflightForTurn(pane, turn);
        if (existingInflight) {
          state.inflightReqId = existingInflight.reqId;
          state.inflightFingerprint = turn.fingerprint;
          return;
        }
        if (isTrivialAssistantReply(turn.lastAssistant)) {
          cacheSuggestion(
            {
              fingerprint: turn.fingerprint,
              scopeKey: pane.scopeKey,
              assistantTailHash: turn.assistantTailHash,
              hasValidScope
            },
            ''
          );
          state.armedFingerprint = '';
          state.currentFingerprint = turn.fingerprint;
          state.currentSuggestion = '';
          clearRetryState(state);
          return;
        }
        if (typeof window.__agRequestPromptSuggestion !== 'function') return;

        clearInflightState(state);
        reqSeq += 1;
        const reqId = `ps-${Date.now()}-${reqSeq}`;
        const meta = {
          reqId,
          fingerprint: turn.fingerprint,
          scopeKey: pane.scopeKey,
          assistantTailHash: turn.assistantTailHash,
          hasValidScope,
          timer: null
        };
        meta.timer = setTimeout(() => {
          meta.timer = null;
          inflightRequests.delete(reqId);
          for (const st of paneStates.values()) {
            if (st.inflightReqId === reqId) {
              st.inflightReqId = '';
              st.inflightFingerprint = '';
            }
          }
        }, INFLIGHT_TIMEOUT_MS);
        inflightRequests.set(reqId, meta);
        state.inflightReqId = reqId;
        state.inflightFingerprint = turn.fingerprint;
        try {
          window.__agRequestPromptSuggestion(
            JSON.stringify({
              reqId,
              fingerprint: turn.fingerprint,
              conversationId: turn.conversationId,
              lastUser: turn.lastUser,
              lastAssistant: turn.lastAssistant
            })
          );
        } catch {
          takeInflightRequest(reqId);
          if (state.inflightReqId === reqId) {
            clearInflightState(state);
          }
        }
      }

      function insertTextIntoLexical(editor, text, onDone) {
        if (!editor || !text || isAccepting) return false;
        isAccepting = true;
        try {
          editor.focus();
        } catch {}

        try {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            const target = editor.querySelector('p') || editor;
            range.selectNodeContents(target);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch {}

        try {
          editor.dispatchEvent(
            new InputEvent('beforeinput', {
              inputType: 'insertText',
              data: text,
              bubbles: true,
              cancelable: true
            })
          );
        } catch {}

        const rafFn =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb) => setTimeout(cb, 0);
        let rafId = null;
        rafId = rafFn(() => {
          pendingRafs.delete(rafId);
          if (disposed) {
            isAccepting = false;
            return;
          }
          if (isEditorEmpty(editor)) {
            try {
              const dt = new DataTransfer();
              dt.setData('text/plain', text);
              editor.dispatchEvent(
                new ClipboardEvent('paste', {
                  clipboardData: dt,
                  bubbles: true,
                  cancelable: true
                })
              );
            } catch {}
          }
          isAccepting = false;
          if (typeof onDone === 'function') onDone(!isEditorEmpty(editor));
        });
        pendingRafs.add(rafId);
        return true;
      }

      function syncOverlays(existingPanes) {
        if (disposed) return;
        const panes = Array.isArray(existingPanes) ? existingPanes : discoverPanes();
        prunePaneStates(panes);
        const activeOverlays = new Set();

        for (let i = 0; i < panes.length; i++) {
          const pane = panes[i];
          const editor = pane.editor;
          const host = editor.parentElement;
          if (!host) continue;

          const state = paneStates.get(editor);
          let overlay = host.querySelector('.' + OVERLAY_CLASS);
          let activeText = '';

          if (
            state &&
            state.currentSuggestion &&
            state.currentFingerprint &&
            !dismissedFingerprints.has(state.currentFingerprint) &&
            !isEditorImeComposing(editor) &&
            isEditorEmpty(editor)
          ) {
            if (pane.turn === undefined || pane.generating === undefined) {
              evaluatePane(pane);
            }
            const scopeMatches = !state.scopeKey || state.scopeKey === pane.scopeKey;
            const fpMatches = Boolean(pane.turn && pane.turn.fingerprint === state.currentFingerprint);
            if (!pane.generating && scopeMatches && fpMatches) {
              activeText = state.currentSuggestion;
            } else {
              reconcilePaneState(pane, state);
            }
          }

          if (!activeText) {
            if (overlay && !overlay.hidden) overlay.hidden = true;
            if (host.getAttribute(HAS_SUGGESTION_ATTR) !== null) host.removeAttribute(HAS_SUGGESTION_ATTR);
            continue;
          }

          if (!overlay) {
            try {
              if (typeof getComputedStyle === 'function' && getComputedStyle(host).position === 'static') {
                host.style.position = 'relative';
              }
            } catch {}
            overlay = document.createElement('div');
            overlay.className = OVERLAY_CLASS;

            const textEl = document.createElement('div');
            textEl.className = 'ag-prompt-ghost-text';

            const kbd = document.createElement('kbd');
            kbd.className = 'ag-prompt-ghost-kbd';
            kbd.textContent = 'Tab';
            kbd.title = MODULES.i18n ? '按 Tab 或 → 填入预测输入' : 'Press Tab or → to accept suggestion';
            kbd.addEventListener('mousedown', (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const liveEditor = host.querySelector('[data-lexical-editor="true"]') || editor;
              acceptSuggestion(liveEditor);
            });

            overlay.appendChild(textEl);
            overlay.appendChild(kbd);
            host.appendChild(overlay);
            createdOverlays.add(overlay);
          }

          try {
            if (typeof getComputedStyle === 'function') {
              const cs = getComputedStyle(editor);
              if (cs) {
                const styleSig =
                  cs.paddingTop + '|' + cs.paddingLeft + '|' + cs.paddingRight + '|' + cs.fontSize + '|' + cs.lineHeight;
                if (overlay.__agStyleSig !== styleSig) {
                  overlay.__agStyleSig = styleSig;
                  overlay.style.paddingTop = cs.paddingTop;
                  overlay.style.paddingLeft = cs.paddingLeft;
                  overlay.style.paddingRight = cs.paddingRight;
                  overlay.style.fontSize = cs.fontSize;
                  overlay.style.lineHeight = cs.lineHeight;
                }
              }
            }
          } catch {}

          const textEl = overlay.querySelector('.ag-prompt-ghost-text');
          if (textEl && textEl.textContent !== activeText) {
            textEl.textContent = activeText;
          }

          if (overlay.hidden) overlay.hidden = false;
          if (host.getAttribute(HAS_SUGGESTION_ATTR) !== 'true') {
            host.setAttribute(HAS_SUGGESTION_ATTR, 'true');
          }
          activeOverlays.add(overlay);
        }

        for (const ov of Array.from(createdOverlays)) {
          if (!activeOverlays.has(ov)) {
            if (!ov.hidden) ov.hidden = true;
            if (ov.parentElement && ov.parentElement.getAttribute(HAS_SUGGESTION_ATTR) !== null) {
              ov.parentElement.removeAttribute(HAS_SUGGESTION_ATTR);
            }
            if (!ov.isConnected) createdOverlays.delete(ov);
          }
        }
      }

      function acceptSuggestion(editor) {
        if (disposed || !editor || isAccepting || !isEditorEmpty(editor)) return false;
        const panes = discoverPanes();
        prunePaneStates(panes);
        const pane = panes.find((p) => p.editor === editor);
        if (!pane) return false;
        const state = paneStates.get(editor);
        if (!state || !state.currentSuggestion || !state.currentFingerprint) return false;
        if (dismissedFingerprints.has(state.currentFingerprint)) return false;

        evaluatePane(pane);
        if (
          pane.generating ||
          !pane.turn ||
          pane.turn.fingerprint !== state.currentFingerprint ||
          (state.scopeKey && state.scopeKey !== pane.scopeKey)
        ) {
          reconcilePaneState(pane, state);
          syncOverlays(panes);
          return false;
        }

        const fp = state.currentFingerprint;
        const scopeKey = pane.scopeKey;
        const assistantTailHash = pane.turn.assistantTailHash;
        const hasValidScope = Boolean(getBackgroundGeneratingKey(pane));
        const text = state.currentSuggestion;
        state.currentSuggestion = '';
        syncOverlays(panes);
        const started = insertTextIntoLexical(editor, text, (inserted) => {
          if (disposed) return;
          if (inserted) {
            markDismissed(fp, scopeKey, assistantTailHash, hasValidScope);
          } else if (
            paneStates.get(editor) === state &&
            state.currentFingerprint === fp &&
            !state.currentSuggestion
          ) {
            state.currentSuggestion = text;
          }
          syncOverlays();
        });
        if (!started) {
          state.currentSuggestion = text;
          syncOverlays(panes);
        }
        return started;
      }

      function cancelScheduledFastReconcile() {
        if (fastReconcileRafId === null) return;
        const rafId = fastReconcileRafId;
        fastReconcileRafId = null;
        pendingRafs.delete(rafId);
        try {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        } catch {}
      }

      function scheduleFastReconcile() {
        if (disposed || fastReconcileRafId !== null) return;
        if (typeof requestAnimationFrame !== 'function') {
          reconcileAllPanesFast();
          return;
        }
        let rafId = null;
        let settled = false;
        rafId = requestAnimationFrame(() => {
          settled = true;
          if (rafId !== null) pendingRafs.delete(rafId);
          if (fastReconcileRafId === rafId || rafId === null) {
            fastReconcileRafId = null;
          }
          reconcileAllPanesFast();
        });
        if (!settled) {
          fastReconcileRafId = rafId;
          pendingRafs.add(rafId);
        }
      }

      function reconcileAllPanesFast() {
        cancelScheduledFastReconcile();
        if (disposed) return;
        const panes = discoverPanes();
        prunePaneStates(panes);
        for (let i = 0; i < panes.length; i++) {
          const pane = panes[i];
          const state = paneStates.get(pane.editor);
          if (!paneNeedsFastReconcile(state)) continue;
          if (state.scopeKey && pane.scopeKey && state.scopeKey !== pane.scopeKey) {
            resetPaneScopeState(state, pane.scopeKey);
            continue;
          }
          evaluatePane(pane);
          reconcilePaneState(pane, state);
        }
        syncOverlays(panes);
      }

      function cancelScheduledTick() {
        if (scanTimer) {
          clearTimeout(scanTimer);
          scanTimer = null;
        }
        scanFirstScheduledAt = 0;
        scanUrgentDueAt = 0;
      }

      function tick() {
        cancelScheduledTick();
        cancelScheduledFastReconcile();
        if (disposed) return;
        const panes = discoverPanes();
        prunePaneStates(panes);

        for (let i = 0; i < panes.length; i++) {
          const pane = panes[i];
          const state = getOrCreatePaneState(pane);
          evaluatePane(pane);
          reconcilePaneState(pane, state);
          if (pane.generating || !pane.turn) continue;
          if (
            pane.turn.fingerprint === state.armedFingerprint &&
            pane.turn.fingerprint !== state.currentFingerprint &&
            !isTurnDismissed(pane, pane.turn)
          ) {
            requestSuggestion(pane, state, pane.turn);
          }
        }

        syncOverlays(panes);
      }

      function scheduleTick(delayMs = 260) {
        if (disposed) return;
        const now = Date.now();
        if (!scanFirstScheduledAt) {
          scanFirstScheduledAt = now;
        }
        const elapsed = Math.max(0, now - scanFirstScheduledAt);
        const remainingCap = Math.max(0, MAX_TICK_WAIT_MS - elapsed);
        const effectiveDelay = Math.min(delayMs, remainingCap);
        const targetDueAt = now + effectiveDelay;
        if (scanTimer && scanUrgentDueAt > 0 && scanUrgentDueAt <= targetDueAt) {
          return;
        }
        if (delayMs <= 120) {
          scanUrgentDueAt = targetDueAt;
        }
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = setTimeout(() => {
          scanTimer = null;
          scanFirstScheduledAt = 0;
          scanUrgentDueAt = 0;
          tick();
        }, effectiveDelay);
      }

      function scheduleImeFrame(callback) {
        const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
        const rafId = schedule(() => {
          if (pendingRafs.delete(rafId)) callback();
        });
        pendingRafs.add(rafId);
        return rafId;
      }

      function cancelImeKey229Raf() {
        if (imeKey229RafId === null) return;
        const rafId = imeKey229RafId;
        imeKey229RafId = null;
        pendingRafs.delete(rafId);
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
      }

      function resolveEventEditor(e) {
        const target = e?.target;
        const element = typeof target?.closest === 'function' ? target : target?.parentElement;
        const selector = '[data-lexical-editor="true"]';
        return element?.closest?.(selector) || document.activeElement?.closest?.(selector) || null;
      }

      function isUnscopedImeEvent(e) {
        const target = e?.target;
        const active = document.activeElement;
        return (!target || target === document || target === document.body || target === window) &&
          (!active || active === document.body);
      }

      function isEditorImeComposing(editor) {
        return Boolean(globalComposingFallback || globalImeKey229Fallback ||
          (editor && (composingEditors.has(editor) || imeKey229Editor === editor)));
      }

      function onKeyDown(e) {
        if (disposed) return;
        if (e.keyCode === 229) {
          const imeEditor = resolveEventEditor(e);
          if (imeEditor) {
            if (composingEditors.has(imeEditor) || !paneHasRenderableSuggestion(paneStates.get(imeEditor))) return;
          } else if (!isUnscopedImeEvent(e) || globalComposingFallback || !hasAnyRenderableSuggestion()) {
            return;
          }

          imeKey229Editor = imeEditor;
          globalImeKey229Fallback = !imeEditor;
          syncOverlays();
          cancelImeKey229Raf();
          if (!imeKey229Editor && !globalImeKey229Fallback) return;
          imeKey229RafId = scheduleImeFrame(() => {
            imeKey229RafId = null;
            imeKey229Editor = null;
            globalImeKey229Fallback = false;
            if (!isEditorImeComposing(imeEditor)) syncOverlays();
          });
          return;
        }
        if (e.isComposing || isEditorImeComposing(resolveEventEditor(e))) return;

        const activeEl = document.activeElement;
        const editor =
          (activeEl && activeEl.closest && activeEl.closest('[data-lexical-editor="true"]')) || null;
        if (!editor) return;
        if (!isEditorEmpty(editor)) {
          if (
            e.key === 'Enter' &&
            !e.shiftKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            !hasOpenPopupMenu()
          ) {
            maybePrewarmDaemon(true);
            scheduleTick(SUBMIT_PROBE_DELAY_MS);
          }
          return;
        }

        const isAcceptKey =
          (e.key === 'Tab' || e.key === 'ArrowRight') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
        const isDismissKey = e.key === 'Escape';
        if (!isAcceptKey && !isDismissKey) return;

        const cachedState = paneStates.get(editor);
        if (
          !cachedState ||
          !cachedState.currentSuggestion ||
          !cachedState.currentFingerprint ||
          dismissedFingerprints.has(cachedState.currentFingerprint)
        ) {
          return;
        }

        const panes = discoverPanes();
        prunePaneStates(panes);
        const pane = panes.find((p) => p.editor === editor);
        if (!pane) return;
        const state = paneStates.get(editor);
        if (
          !state ||
          !state.currentSuggestion ||
          !state.currentFingerprint ||
          dismissedFingerprints.has(state.currentFingerprint)
        ) {
          return;
        }

        evaluatePane(pane);
        if (
          pane.generating ||
          !pane.turn ||
          pane.turn.fingerprint !== state.currentFingerprint ||
          (state.scopeKey && state.scopeKey !== pane.scopeKey)
        ) {
          reconcilePaneState(pane, state);
          syncOverlays(panes);
          return;
        }

        if (isAcceptKey) {
          if (hasOpenPopupMenu()) return;
          e.preventDefault();
          e.stopPropagation();
          acceptSuggestion(editor);
          return;
        }

        if (isDismissKey) {
          markDismissed(
            state.currentFingerprint,
            pane.scopeKey,
            pane.turn.assistantTailHash,
            Boolean(getBackgroundGeneratingKey(pane))
          );
          state.currentSuggestion = '';
          syncOverlays(panes);
        }
      }

      function onCompositionStart(e) {
        const imeEditor = resolveEventEditor(e);
        if (imeEditor) {
          if (composingEditors.has(imeEditor)) return;
          composingEditors.add(imeEditor);
          if (imeKey229Editor === imeEditor) {
            cancelImeKey229Raf();
            imeKey229Editor = null;
          }
        } else {
          if (!isUnscopedImeEvent(e) || globalComposingFallback) return;
          globalComposingFallback = true;
          if (globalImeKey229Fallback) {
            cancelImeKey229Raf();
            globalImeKey229Fallback = false;
          }
        }
        syncOverlays();
      }

      function onCompositionEnd(e) {
        const imeEditor = resolveEventEditor(e);
        if (imeEditor) {
          if (!composingEditors.delete(imeEditor)) return;
        } else {
          if (!isUnscopedImeEvent(e) || !globalComposingFallback) return;
          globalComposingFallback = false;
        }
        scheduleImeFrame(syncOverlays);
        scheduleTick(60);
      }

      function onInput() {
        if (disposed || !hasAnyRenderableSuggestion()) return;
        syncOverlays();
      }

      function onNavigationChange() {
        if (disposed) return;
        if (needsFastReconcile()) {
          reconcileAllPanesFast();
        }
        scheduleTick(80);
      }

      function onFocusIn() {
        if (disposed) return;
        if (needsFastReconcile()) {
          reconcileAllPanesFast();
        }
        scheduleTick(120);
      }

      function isCancelAttrValue(attrName, val) {
        if (!val) return false;
        const s = String(val);
        if (attrName === 'data-testid') return s === 'input-cancel-button';
        if (attrName === 'data-tooltip-id') return s === 'input-send-button-cancel-tooltip';
        if (attrName === 'aria-label') return s.startsWith('Cancel (') || s.startsWith('取消生成') || s.startsWith('取消 (');
        return false;
      }

      const IGNORED_PLUGIN_ROOT_SELECTOR =
        '.' +
        OVERLAY_CLASS +
        ', .ag-prompt-ghost-text, .ag-prompt-ghost-kbd, #ag-quota, .ag-quota, #ag-quota-popover, .ag-quota-tt, #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .ag-turn-metrics, #ag-activity-toggle-btn, #ag-activity-view, #ag-activity-options-menu, #ag-activity-tooltip, #ag-analytics-nav-btn, #ag-analytics-pane, #ag-settings-nav-wrap, #ag-settings-pane, #ag-settings-model-menu, #ag-settings-effort-menu, #ag-settings-font-menu';

      function isIgnoredPluginNode(n) {
        if (!n || n.nodeType !== 1) return false;
        if (n.classList && (n.classList.contains(OVERLAY_CLASS) || n.classList.contains('ag-quota') || n.classList.contains('ag-live-metrics-pill') || n.classList.contains('ag-turn-metrics'))) {
          return true;
        }
        return Boolean(n.id && String(n.id).startsWith('ag-'));
      }

      function nodeMatchesOrContainsCancelBtn(node) {
        if (!node || node.nodeType !== 1) return false;
        if (isIgnoredPluginNode(node)) return false;
        try {
          if (node.matches && node.matches(CANCEL_BTN_SELECTOR)) return true;
          const hasChildEls =
            typeof node.childElementCount === 'number'
              ? node.childElementCount > 0
              : Boolean(node.children && node.children.length > 0);
          if (hasChildEls && node.querySelector && node.querySelector(CANCEL_BTN_SELECTOR)) return true;
        } catch {}
        return false;
      }

      function isOwnOverlayRecord(r) {
        if (!r) return true;
        const target = r.target;
        const targetEl = target && target.nodeType === 1 ? target : target && target.parentElement;
        if (targetEl && targetEl.closest && targetEl.closest(IGNORED_PLUGIN_ROOT_SELECTOR)) return true;
        if (r.type === 'attributes') return false;
        const added = r.addedNodes;
        const removed = r.removedNodes;
        const total = (added ? added.length : 0) + (removed ? removed.length : 0);
        if (total === 0) return false;
        if (added) {
          for (let j = 0; j < added.length; j++) {
            if (!isIgnoredPluginNode(added[j])) return false;
          }
        }
        if (removed) {
          for (let j = 0; j < removed.length; j++) {
            if (!isIgnoredPluginNode(removed[j])) return false;
          }
        }
        return true;
      }

      function inspectMutationBatch(records) {
        const result = {
          hasRelevant: false,
          hasNonEditor: false,
          cancelAdded: false,
          cancelRemoved: false
        };
        if (!Array.isArray(records) || records.length === 0) return result;
        for (let i = 0; i < records.length; i++) {
          const r = records[i];
          if (isOwnOverlayRecord(r)) continue;
          if (r.type === 'attributes') {
            const attr = r.attributeName || '';
            if (CANCEL_OBSERVED_ATTRS.has(attr)) {
              const wasCancel = isCancelAttrValue(attr, r.oldValue);
              const targetEl = r.target && r.target.nodeType === 1 ? r.target : null;
              const curVal = targetEl && targetEl.getAttribute ? targetEl.getAttribute(attr) : '';
              const isCancelAttrNow = isCancelAttrValue(attr, curVal);
              const matchesCancelEl = Boolean(
                targetEl && targetEl.matches && targetEl.matches(CANCEL_BTN_SELECTOR)
              );
              if (!wasCancel && !isCancelAttrNow && !matchesCancelEl) continue;
              const matchesVisibleCancel = Boolean(matchesCancelEl && !isElementHidden(targetEl));
              if (!wasCancel && matchesVisibleCancel) {
                result.cancelAdded = true;
                result.hasRelevant = true;
                result.hasNonEditor = true;
              } else if (wasCancel && !matchesVisibleCancel) {
                result.cancelRemoved = true;
                result.hasRelevant = true;
                result.hasNonEditor = true;
              }
              continue;
            }
            result.hasRelevant = true;
            result.hasNonEditor = true;
            if (attr === 'hidden' && nodeMatchesOrContainsCancelBtn(r.target)) {
              if (isElementHidden(r.target)) result.cancelRemoved = true;
              else result.cancelAdded = true;
            }
            continue;
          }

          result.hasRelevant = true;
          const target = r.target;
          const targetEl = target && target.nodeType === 1 ? target : target && target.parentElement;
          if (!targetEl || !targetEl.closest || !targetEl.closest('[data-lexical-editor="true"]')) {
            result.hasNonEditor = true;
          }
          if (!result.cancelAdded && r.addedNodes) {
            for (let j = 0; j < r.addedNodes.length; j++) {
              if (nodeMatchesOrContainsCancelBtn(r.addedNodes[j])) {
                result.cancelAdded = true;
                result.hasNonEditor = true;
                break;
              }
            }
          }
          if (!result.cancelRemoved && r.removedNodes) {
            for (let j = 0; j < r.removedNodes.length; j++) {
              if (nodeMatchesOrContainsCancelBtn(r.removedNodes[j])) {
                result.cancelRemoved = true;
                result.hasNonEditor = true;
                break;
              }
            }
          }
        }
        return result;
      }

      const observer =
        typeof MutationObserver !== 'undefined'
          ? new MutationObserver((records) => {
              if (disposed) return;
              const info = inspectMutationBatch(records);
              if (!info.hasRelevant) return;
              if (info.cancelAdded) {
                tick();
                if (info.cancelRemoved) {
                  scheduleTick(CANCEL_SETTLE_DELAY_MS);
                }
                return;
              }
              if (info.hasNonEditor && needsFastReconcile()) {
                scheduleFastReconcile();
              }
              scheduleTick(info.cancelRemoved ? CANCEL_SETTLE_DELAY_MS : 280);
            })
          : null;
      if (observer && document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeOldValue: true,
          attributeFilter: [
            'data-cascade-id',
            'data-quotable-pane-cascade-id',
            'hidden',
            'data-testid',
            'data-tooltip-id',
            'aria-label'
          ]
        });
      }

      if (!window.__ag_route_hooked && typeof history !== 'undefined' && history) {
        const alreadyHadLegacyHook = Boolean(window.__ag_history_hooked);
        window.__ag_route_hooked = true;
        window.__ag_history_hooked = true;
        const origPush = typeof history.pushState === 'function' ? history.pushState : null;
        const origReplace = typeof history.replaceState === 'function' ? history.replaceState : null;
        const notifyRoute = () => {
          try {
            if (typeof window.dispatchEvent === 'function') {
              const ev = typeof Event === 'function' ? new Event('ag-route-change') : { type: 'ag-route-change' };
              window.dispatchEvent(ev);
            }
          } catch {}
          if (!alreadyHadLegacyHook) {
            setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 40);
          }
        };
        if (origPush) {
          history.pushState = function () {
            const res = origPush.apply(this, arguments);
            notifyRoute();
            return res;
          };
        }
        if (origReplace) {
          history.replaceState = function () {
            const res = origReplace.apply(this, arguments);
            notifyRoute();
            return res;
          };
        }
      }

      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('compositionstart', onCompositionStart, true);
      document.addEventListener('compositionend', onCompositionEnd, true);
      document.addEventListener('input', onInput, true);
      document.addEventListener('focusin', onFocusIn, true);
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('ag-route-change', onNavigationChange);
        window.addEventListener('popstate', onNavigationChange);
        window.addEventListener('hashchange', onNavigationChange);
      }

      scheduleTick(400);

      window.__ag_cleanup_fns.push(() => {
        disposed = true;
        cancelScheduledTick();
        cancelScheduledFastReconcile();
        cancelImeKey229Raf();
        composingEditors.clear();
        imeKey229Editor = null;
        globalComposingFallback = false;
        globalImeKey229Fallback = false;
        for (const rafId of pendingRafs) {
          try {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
            else clearTimeout(rafId);
          } catch {}
        }
        pendingRafs.clear();
        isAccepting = false;
        if (observer) observer.disconnect();
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('compositionstart', onCompositionStart, true);
        document.removeEventListener('compositionend', onCompositionEnd, true);
        document.removeEventListener('input', onInput, true);
        document.removeEventListener('focusin', onFocusIn, true);
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('ag-route-change', onNavigationChange);
          window.removeEventListener('popstate', onNavigationChange);
          window.removeEventListener('hashchange', onNavigationChange);
        }
        for (const st of paneStates.values()) {
          clearInflightState(st);
          clearRetryState(st);
        }
        cancelInflightRequests(() => true);
        armedFingerprints.clear();
        paneStates.clear();
        backgroundGenerating.clear();
        for (const ov of createdOverlays) {
          if (ov.parentElement) ov.parentElement.removeAttribute(HAS_SUGGESTION_ATTR);
          ov.remove();
        }
        createdOverlays.clear();
        cleanupPromptSuggestionsDom();
      });
    })();
  }
