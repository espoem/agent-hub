import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type {
  CheckpointReplayResult,
  HandoffCapsule,
  HarnessId,
  HybridMemoryResult,
  MemoryKind,
  MemoryScope,
} from '../../core/types';
import {
  createCheckpointApi,
  createHandoff,
  createMemory,
  deleteMemory,
  detectStaleMemoriesApi,
  exportEncryptedBundle,
  hybridSearchMemoriesApi,
  importEncryptedBundle,
  type OverviewResponse,
  replayCheckpointApi,
  revalidateMemoryApi,
  toErrorMessage,
  togglePinMemory,
} from '../api';

interface MemoryHandoffViewProps {
  data: OverviewResponse;
  onRefresh: () => Promise<void>;
}

const HARNESS_LIST: Array<{ id: HarnessId; label: string }> = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'antigravity', label: 'Google Antigravity (agy)' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi Agent' },
  { id: 'copilot', label: 'GitHub Copilot' },
  { id: 'amp', label: 'Amp' },
  { id: 'codex', label: 'Codex' },
];

export function MemoryHandoffView(props: MemoryHandoffViewProps) {
  // Memory form
  const [title, setTitle] = createSignal('');
  const [content, setContent] = createSignal('');
  const [scope, setScope] = createSignal<MemoryScope>('project');
  const [kind, setKind] = createSignal<MemoryKind>('decision');
  const [memHarness, setMemHarness] = createSignal<HarnessId>('claude-code');
  const [memContext, setMemContext] = createSignal('ctx-auth-migration');
  const [tagsRaw, setTagsRaw] = createSignal('architektura, handoff');
  const [ttlHours, setTtlHours] = createSignal('');
  const [boundFilesRaw, setBoundFilesRaw] = createSignal('');
  const [pinned, setPinned] = createSignal(false);
  const [memSaving, setMemSaving] = createSignal(false);
  const [memError, setMemError] = createSignal<string | null>(null);
  const [memNotice, setMemNotice] = createSignal<string | null>(null);
  const [memFilterScope, setMemFilterScope] = createSignal<string>('all');
  const [memSearch, setMemSearch] = createSignal('');

  // IDEA-03: Hybrid FTS5 + Vector Search state
  const [hybridQuery, setHybridQuery] = createSignal('');
  const [hybridResults, setHybridResults] = createSignal<HybridMemoryResult[] | null>(null);
  const [hybridBusy, setHybridBusy] = createSignal(false);

  // IDEA-18: Stale fact detector state
  const [staleNotice, setStaleNotice] = createSignal<string | null>(null);
  const [staleBusy, setStaleBusy] = createSignal(false);

  // IDEA-02: Immutable Checkpoints & Event Replay state
  const [cpContextId, setCpContextId] = createSignal('ctx-auth-migration');
  const [cpLabel, setCpLabel] = createSignal('');
  const [cpHarness, setCpHarness] = createSignal<HarnessId>('claude-code');
  const [cpReplayHarness, setCpReplayHarness] = createSignal<HarnessId>('opencode');
  const [cpBusy, setCpBusy] = createSignal(false);
  const [cpNotice, setCpNotice] = createSignal<string | null>(null);
  const [lastReplay, setLastReplay] = createSignal<CheckpointReplayResult | null>(null);

  // Cross-harness Handoff form (IDEA-06 semantic compaction)
  const [handoffContext, setHandoffContext] = createSignal('ctx-auth-migration');
  const [fromHarness, setFromHarness] = createSignal<HarnessId>('claude-code');
  const [toHarness, setToHarness] = createSignal<HarnessId>('opencode');
  const [handoffReason, setHandoffReason] = createSignal(
    'Dosažen limit primárního harnessu / pokračování jinde',
  );
  const [handoffNote, setHandoffNote] = createSignal('');
  const [handoffCompact, setHandoffCompact] = createSignal(true);
  const [handoffSaving, setHandoffSaving] = createSignal(false);
  const [handoffError, setHandoffError] = createSignal<string | null>(null);
  const [activeCapsule, setActiveCapsule] = createSignal<HandoffCapsule | null>(null);
  const [copiedEnvelope, setCopiedEnvelope] = createSignal(false);

  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  // Encrypted .ahub bundle export/import (IDEA-27)
  const [exportPassphrase, setExportPassphrase] = createSignal('');
  const [exportScope, setExportScope] = createSignal<string>('all');
  const [exportLoading, setExportLoading] = createSignal(false);
  const [exportError, setExportError] = createSignal<string | null>(null);
  const [exportedBundleJson, setExportedBundleJson] = createSignal<string | null>(null);
  const [exportedFilename, setExportedFilename] = createSignal<string>('agent-hub-memory.ahub');

  const [importPassphrase, setImportPassphrase] = createSignal('');
  const [importBundleText, setImportBundleText] = createSignal('');
  const [importLoading, setImportLoading] = createSignal(false);
  const [importError, setImportError] = createSignal<string | null>(null);
  const [importResult, setImportResult] = createSignal<string | null>(null);

  const displayedCapsule = createMemo<HandoffCapsule | null>(
    () => activeCapsule() ?? props.data.handoffs[0] ?? null,
  );

  const filteredMemories = createMemo(() => {
    const sc = memFilterScope();
    const q = memSearch().trim().toLowerCase();
    return props.data.memories.filter((m) => {
      if (sc !== 'all' && m.scope !== sc) return false;
      if (q) {
        const hay =
          `${m.title} ${m.content} ${m.tags.join(' ')} ${m.sourceHarness} ${m.contextId ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  const handleCreateMemory = async (e: SubmitEvent) => {
    e.preventDefault();
    setMemError(null);
    setMemNotice(null);
    if (title().trim().length < 2 || content().trim().length < 2) {
      setMemError('Vyplň název i obsah paměťového záznamu (min. 2 znaky).');
      return;
    }
    setMemSaving(true);
    try {
      const ttlNum = Number(ttlHours());
      const ttlSeconds = Number.isFinite(ttlNum) && ttlNum > 0 ? Math.round(ttlNum * 3600) : null;
      const boundFiles = boundFilesRaw()
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);
      const res = await createMemory({
        title: title().trim(),
        content: content().trim(),
        scope: scope(),
        kind: kind(),
        contextId: memContext().trim() || null,
        sourceHarness: memHarness(),
        tags: tagsRaw()
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        pinned: pinned(),
        ttlSeconds,
        boundFiles,
      });
      const redacted = res.memory.dlpRedactedCount ?? 0;
      if (redacted > 0) {
        setMemNotice(
          `Záznam uložen (v${res.memory.version}). DLP filtr automaticky redigoval ${redacted} citlivých údajů.`,
        );
      } else {
        setMemNotice(`Záznam uložen do jednotné paměti (v${res.memory.version}, FTS5 + vektor indexován).`);
      }
      setTitle('');
      setContent('');
      setTtlHours('');
      setBoundFilesRaw('');
      setPinned(false);
      await props.onRefresh();
    } catch (err) {
      setMemError(toErrorMessage(err));
    } finally {
      setMemSaving(false);
    }
  };

  const handleHybridSearch = async (e: SubmitEvent) => {
    e.preventDefault();
    const q = hybridQuery().trim();
    if (!q) {
      setHybridResults(null);
      return;
    }
    setHybridBusy(true);
    setMemError(null);
    try {
      const res = await hybridSearchMemoriesApi(q, memFilterScope(), true);
      setHybridResults(res.results);
    } catch (err) {
      setMemError(toErrorMessage(err));
    } finally {
      setHybridBusy(false);
    }
  };

  const handleDetectStale = async () => {
    setStaleBusy(true);
    setStaleNotice(null);
    try {
      const res = await detectStaleMemoriesApi();
      setStaleNotice(
        `Zkontrolováno ${res.checked} záznamů: označeno ${res.newlyStale} zastaralých/expirovaných faktů.`,
      );
      await props.onRefresh();
    } catch (err) {
      setStaleNotice(`Chyba kontroly zastaralých faktů: ${toErrorMessage(err)}`);
    } finally {
      setStaleBusy(false);
    }
  };

  const handleRevalidate = async (id: string) => {
    setStaleNotice(null);
    try {
      await revalidateMemoryApi(id);
      setStaleNotice('Fakt byl revalidován (verze navýšena, git commit obnoven).');
      await props.onRefresh();
    } catch (err) {
      setStaleNotice(`Chyba revalidace faktu: ${toErrorMessage(err)}`);
    }
  };

  const handleCreateCheckpoint = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!cpContextId().trim() || !cpLabel().trim()) return;
    setCpBusy(true);
    setCpNotice(null);
    try {
      const res = await createCheckpointApi({
        contextId: cpContextId().trim(),
        label: cpLabel().trim(),
        sourceHarness: cpHarness(),
      });
      setCpLabel('');
      setCpNotice(`Checkpoint "${res.checkpoint.note}" uložen (cursor #${res.checkpoint.eventCursorId}, ${res.checkpoint.memoryCount} faktů).`);
      await props.onRefresh();
    } catch (err) {
      setCpNotice(toErrorMessage(err));
    } finally {
      setCpBusy(false);
    }
  };

  const handleReplayCheckpoint = async (checkpointId: string) => {
    setCpBusy(true);
    setCpNotice(null);
    try {
      const res = await replayCheckpointApi(checkpointId, {
        targetHarness: cpReplayHarness(),
      });
      setLastReplay(res.replay);
      setCpNotice(
        `Replay kontextu "${res.replay.checkpoint.contextId}" připraven pro harness ${res.replay.targetHarness} (obnoveno ${res.replay.restoredMemories} faktů, delta ${res.replay.eventsSinceCursor} událostí).`,
      );
      await props.onRefresh();
    } catch (err) {
      setCpNotice(toErrorMessage(err));
    } finally {
      setCpBusy(false);
    }
  };

  const handlePin = async (id: string) => {
    setMemError(null);
    try {
      await togglePinMemory(id);
      await props.onRefresh();
    } catch (err) {
      setMemError(toErrorMessage(err));
    }
  };

  const handleDelete = async (id: string) => {
    setMemError(null);
    try {
      await deleteMemory(id);
      await props.onRefresh();
    } catch (err) {
      setMemError(toErrorMessage(err));
    }
  };

  const handleGenerateHandoff = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!handoffContext().trim() || !handoffReason().trim()) return;
    setHandoffSaving(true);
    setHandoffError(null);
    try {
      const res = await createHandoff({
        contextId: handoffContext().trim(),
        fromHarness: fromHarness(),
        toHarness: toHarness(),
        reason: handoffReason().trim(),
        note: handoffNote().trim() || undefined,
        compact: handoffCompact(),
      });
      setActiveCapsule(res.handoff);
      setHandoffNote('');
      await props.onRefresh();
    } catch (err) {
      setHandoffError(toErrorMessage(err));
    } finally {
      setHandoffSaving(false);
    }
  };

  const handleCopyEnvelope = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedEnvelope(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopiedEnvelope(false), 1800);
    } catch {
      // clipboard blocked in headless mode
    }
  };

  const handleExportBundle = async (e: SubmitEvent) => {
    e.preventDefault();
    setExportError(null);
    if (exportPassphrase().length < 6) {
      setExportError('Zadej heslo o délce alespoň 6 znaků.');
      return;
    }
    setExportLoading(true);
    try {
      const res = await exportEncryptedBundle(exportPassphrase(), exportScope());
      setExportedFilename(res.filename);
      setExportedBundleJson(JSON.stringify(res.bundle, null, 2));
      await props.onRefresh();
    } catch (err) {
      setExportError(toErrorMessage(err));
    } finally {
      setExportLoading(false);
    }
  };

  const handleDownloadBundle = () => {
    const raw = exportedBundleJson();
    if (!raw) return;
    const blob = new Blob([raw], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportedFilename();
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleImportBundle = async (e: SubmitEvent) => {
    e.preventDefault();
    setImportError(null);
    setImportResult(null);
    if (importPassphrase().length < 6) {
      setImportError('Zadej heslo k dešifrování balíčku (min. 6 znaků).');
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(importBundleText()) as Record<string, unknown>;
    } catch {
      setImportError('Vložený text není platný JSON formát .ahub balíčku.');
      return;
    }
    setImportLoading(true);
    try {
      const res = await importEncryptedBundle(parsed, importPassphrase());
      setImportResult(
        `Import dokončen: přidáno ${res.imported} záznamů, přeskočeno ${res.skippedDuplicates} duplicit · SHA-256 integrita ověřena.`,
      );
      await props.onRefresh();
    } catch (err) {
      setImportError(toErrorMessage(err));
    } finally {
      setImportLoading(false);
    }
  };

  return (
    <div class="space-y-8">
      {/* Top Split: Unified Memory Writer + Cross-Harness Handoff Generator */}
      <div class="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Add Memory Form */}
        <section class="xl:col-span-6 bg-white border border-slate-200 rounded-lg p-6">
          <div class="pb-4 border-b border-slate-100 flex items-start justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold text-slate-900">Zapsat do jednotné paměti</h2>
              <p class="text-xs text-slate-500 mt-0.5">
                Sdílená SQLite paměť dostupná všem harnessům přes MCP (<code class="font-mono text-slate-700">memory_query</code> / <code class="font-mono text-slate-700">memory_write</code>)
              </p>
            </div>
            <span class="text-xs font-mono text-emerald-700 whitespace-nowrap shrink-0">
              DLP filtr aktivní
            </span>
          </div>

          <form onSubmit={handleCreateMemory} class="mt-4 space-y-3.5">
            <div>
              <label for="mem-title" class="block text-xs font-medium text-slate-700 mb-1">
                Název poznatku nebo rozhodnutí
              </label>
              <input
                id="mem-title"
                type="text"
                value={title()}
                onInput={(e) => setTitle(e.currentTarget.value)}
                placeholder="Např.: Používat WAL režim pro souběžné MCP a ACP procesy"
                class="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label for="mem-content" class="block text-xs font-medium text-slate-700 mb-1">
                Detailní obsah (API klíče, JWT a PEM budou automaticky redigovány)
              </label>
              <textarea
                id="mem-content"
                rows={3}
                value={content()}
                onInput={(e) => setContent(e.currentTarget.value)}
                placeholder="Přesný technický popis, kontext nebo omezení..."
                class="w-full p-2.5 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label for="mem-scope" class="block text-xs font-medium text-slate-700 mb-1">
                  Rozsah
                </label>
                <select
                  id="mem-scope"
                  value={scope()}
                  onChange={(e) => setScope(e.currentTarget.value as MemoryScope)}
                  class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  <option value="project">project</option>
                  <option value="global">global</option>
                  <option value="session">session</option>
                  <option value="harness">harness</option>
                </select>
              </div>
              <div>
                <label for="mem-kind" class="block text-xs font-medium text-slate-700 mb-1">
                  Typ záznamu
                </label>
                <select
                  id="mem-kind"
                  value={kind()}
                  onChange={(e) => setKind(e.currentTarget.value as MemoryKind)}
                  class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  <option value="decision">decision</option>
                  <option value="fact">fact</option>
                  <option value="constraint">constraint</option>
                  <option value="code_pattern">code_pattern</option>
                  <option value="handoff_summary">handoff_summary</option>
                </select>
              </div>
              <div>
                <label for="mem-harness" class="block text-xs font-medium text-slate-700 mb-1">
                  Zdrojový harness
                </label>
                <select
                  id="mem-harness"
                  value={memHarness()}
                  onChange={(e) => setMemHarness(e.currentTarget.value as HarnessId)}
                  class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  <For each={HARNESS_LIST}>{(h) => <option value={h.id}>{h.label}</option>}</For>
                </select>
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label for="mem-context" class="block text-xs font-medium text-slate-700 mb-1">
                  Kontext (volitelné)
                </label>
                <input
                  id="mem-context"
                  type="text"
                  value={memContext()}
                  onInput={(e) => setMemContext(e.currentTarget.value)}
                  class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
                />
              </div>
              <div>
                <label for="mem-tags" class="block text-xs font-medium text-slate-700 mb-1">
                  Štítky (čárkou oddělené)
                </label>
                <input
                  id="mem-tags"
                  type="text"
                  value={tagsRaw()}
                  onInput={(e) => setTagsRaw(e.currentTarget.value)}
                  class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                />
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label for="mem-ttl" class="block text-xs font-medium text-slate-700 mb-1">
                  TTL v hodinách (volitelné, IDEA-18)
                </label>
                <input
                  id="mem-ttl"
                  type="number"
                  min="1"
                  max="8760"
                  value={ttlHours()}
                  onInput={(e) => setTtlHours(e.currentTarget.value)}
                  placeholder="Např. 72 (prázdné = bez expirace)"
                  class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
                />
              </div>
              <div>
                <label for="mem-bound-files" class="block text-xs font-medium text-slate-700 mb-1">
                  Navázané soubory pro detekci zastarání
                </label>
                <input
                  id="mem-bound-files"
                  type="text"
                  value={boundFilesRaw()}
                  onInput={(e) => setBoundFilesRaw(e.currentTarget.value)}
                  placeholder="src/core/store.ts, server.ts"
                  class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
                />
              </div>
            </div>

            <Show when={memError()}>
              <div role="alert" class="p-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
                {memError()}
              </div>
            </Show>

            <Show when={memNotice()}>
              <div class="p-2.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md">
                {memNotice()}
              </div>
            </Show>

            <div class="pt-1 flex items-center justify-between gap-4">
              <label class="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={pinned()}
                  onChange={(e) => setPinned(e.currentTarget.checked)}
                  class="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                <span>Připnout do všech handoff kapslí</span>
              </label>

              <button
                type="submit"
                disabled={memSaving()}
                class="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                {memSaving() ? 'Ukládám...' : 'Uložit do paměti'}
              </button>
            </div>
          </form>
        </section>

        {/* Cross-Harness Handoff Composer (IDEA-06) */}
        <section class="xl:col-span-6 bg-white border border-slate-200 rounded-lg p-6">
          <div class="pb-4 border-b border-slate-100">
            <h2 class="text-base font-semibold text-slate-900">Přepnutí harnessu (Cross-Harness Handoff)</h2>
            <p class="text-xs text-slate-500 mt-0.5">
              Vytvoří přenosnou handoff kapsli se sémantickou kompresí a měřením ušetřených tokenů
            </p>
          </div>

          <form onSubmit={handleGenerateHandoff} class="mt-4 space-y-3.5">
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label for="hof-context" class="block text-xs font-medium text-slate-700 mb-1">
                  Kontext (contextId)
                </label>
                <input
                  id="hof-context"
                  type="text"
                  value={handoffContext()}
                  onInput={(e) => setHandoffContext(e.currentTarget.value)}
                  class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
                />
              </div>
              <div>
                <label for="hof-from" class="block text-xs font-medium text-slate-700 mb-1">
                  Ze zdrojového harnessu
                </label>
                <select
                  id="hof-from"
                  value={fromHarness()}
                  onChange={(e) => setFromHarness(e.currentTarget.value as HarnessId)}
                  class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  <For each={HARNESS_LIST}>{(h) => <option value={h.id}>{h.label}</option>}</For>
                </select>
              </div>
              <div>
                <label for="hof-to" class="block text-xs font-medium text-slate-700 mb-1">
                  Do cílového harnessu
                </label>
                <select
                  id="hof-to"
                  value={toHarness()}
                  onChange={(e) => setToHarness(e.currentTarget.value as HarnessId)}
                  class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  <For each={HARNESS_LIST}>{(h) => <option value={h.id}>{h.label}</option>}</For>
                </select>
              </div>
            </div>

            <div>
              <label for="hof-reason" class="block text-xs font-medium text-slate-700 mb-1">
                Důvod přechodu
              </label>
              <input
                id="hof-reason"
                type="text"
                value={handoffReason()}
                onInput={(e) => setHandoffReason(e.currentTarget.value)}
                class="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900"
              />
            </div>

            <div>
              <label for="hof-note" class="block text-xs font-medium text-slate-700 mb-1">
                Poznámka pro přebírajícího agenta (volitelné)
              </label>
              <input
                id="hof-note"
                type="text"
                value={handoffNote()}
                onInput={(e) => setHandoffNote(e.currentTarget.value)}
                placeholder="Např.: Dokonči jednotkové testy a neměň veřejné API..."
                class="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900"
              />
            </div>

            <Show when={handoffError()}>
              <div role="alert" class="p-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
                {handoffError()}
              </div>
            </Show>

            <div class="pt-1 flex flex-wrap items-center justify-between gap-3">
              <label class="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  id="hof-compact"
                  type="checkbox"
                  checked={handoffCompact()}
                  onChange={(e) => setHandoffCompact(e.currentTarget.checked)}
                  class="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                <span>Sémantická komprese kontextu</span>
              </label>

              <button
                type="submit"
                disabled={handoffSaving()}
                class="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                {handoffSaving() ? 'Generuji kapsli...' : 'Vygenerovat handoff kapsli'}
              </button>
            </div>
          </form>

          <Show when={displayedCapsule()}>
            {(cap) => (
              <div class="mt-4 pt-4 border-t border-slate-100">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <div class="flex flex-wrap items-center gap-x-2 text-xs">
                    <span class="font-medium text-slate-700">Aktuální přenosná obálka kontextu</span>
                    <Show when={cap().compacted}>
                      <span class="text-slate-300">·</span>
                      <span class="font-mono text-emerald-700 font-medium tabular-nums">
                        Komprese -{cap().savedTokensPercent ?? 0} % (~{cap().estimatedTokens ?? 0} tokenů)
                      </span>
                    </Show>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopyEnvelope(cap().promptEnvelope)}
                    class="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                  >
                    {copiedEnvelope() ? 'Zkopírováno' : 'Kopírovat kapsli'}
                  </button>
                </div>
                <pre class="p-3 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-800 overflow-x-auto max-h-44 whitespace-pre-wrap">
                  {cap().promptEnvelope}
                </pre>
              </div>
            )}
          </Show>
        </section>
      </div>

      {/* IDEA-02: Immutable Checkpoints & Cross-Harness Event Replay */}
      <section class="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div class="pb-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 class="text-base font-semibold text-slate-900">
              Neměnné Checkpointy &amp; Replay kontextu ({props.data.checkpoints.length})
            </h2>
            <p class="text-xs text-slate-500 mt-0.5">
              Vytvoří neměnný snímek kontextu (historie, paměť, SHA-256 kotva logu) a umožní čistý replay v jiném harnessu bez mutace originálu
            </p>
          </div>
          <div class="flex items-center gap-2 text-xs">
            <label for="cp-replay-target" class="text-slate-600">Cíl replaye:</label>
            <select
              id="cp-replay-target"
              value={cpReplayHarness()}
              onChange={(e) => setCpReplayHarness(e.currentTarget.value as HarnessId)}
              class="h-8 px-2.5 bg-white border border-slate-300 rounded-md text-slate-900"
            >
              <For each={HARNESS_LIST}>{(h) => <option value={h.id}>{h.label}</option>}</For>
            </select>
          </div>
        </div>

        <form onSubmit={handleCreateCheckpoint} class="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div class="md:col-span-3">
            <label for="cp-ctx" class="block text-xs font-medium text-slate-700 mb-1">
              Kontext (contextId)
            </label>
            <input
              id="cp-ctx"
              type="text"
              value={cpContextId()}
              onInput={(e) => setCpContextId(e.currentTarget.value)}
              class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
            />
          </div>
          <div class="md:col-span-4">
            <label for="cp-label" class="block text-xs font-medium text-slate-700 mb-1">
              Označení checkpointu
            </label>
            <input
              id="cp-label"
              type="text"
              value={cpLabel()}
              onInput={(e) => setCpLabel(e.currentTarget.value)}
              placeholder="Např.: Před migrací OAuth tokenů"
              class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
            />
          </div>
          <div class="md:col-span-3">
            <label for="cp-harness" class="block text-xs font-medium text-slate-700 mb-1">
              Zdrojový harness
            </label>
            <select
              id="cp-harness"
              value={cpHarness()}
              onChange={(e) => setCpHarness(e.currentTarget.value as HarnessId)}
              class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
            >
              <For each={HARNESS_LIST}>{(h) => <option value={h.id}>{h.label}</option>}</For>
            </select>
          </div>
          <div class="md:col-span-2">
            <button
              type="submit"
              disabled={cpBusy() || !cpLabel().trim()}
              class="w-full h-9 px-3 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md cursor-pointer"
            >
              Uložit checkpoint
            </button>
          </div>
        </form>

        <Show when={cpNotice()}>
          <div role="status" class="p-2.5 text-xs bg-emerald-50 border border-emerald-200 rounded-md text-emerald-900">
            {cpNotice()}
          </div>
        </Show>

        <Show when={lastReplay()}>
          {(rep) => (
            <div class="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-1.5 text-xs">
              <div class="font-mono font-semibold text-slate-900">
                Replay kontextu: {rep().checkpoint.contextId} ({rep().targetHarness}) · obnoveno {rep().restoredMemories} faktů, +{rep().eventsSinceCursor} událostí od cursoru
              </div>
              <pre class="p-2.5 text-[11px] font-mono bg-white border border-slate-200 rounded max-h-32 overflow-auto whitespace-pre-wrap">
                {rep().replayEnvelope}
              </pre>
            </div>
          )}
        </Show>

        <Show
          when={props.data.checkpoints.length > 0}
          fallback={
            <div class="text-xs text-slate-500">
              Zatím nebyl vytvořen žádný checkpoint. Ulož aktuální stav kontextu výše.
            </div>
          }
        >
          <div class="overflow-x-auto border border-slate-200 rounded-md">
            <table class="w-full text-left border-collapse text-xs">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                  <th class="py-2 px-3">Checkpoint</th>
                  <th class="py-2 px-3">Kontext / Harness</th>
                  <th class="py-2 px-3">Obsah snímku</th>
                  <th class="py-2 px-3">Event Cursor / HEAD</th>
                  <th class="py-2 px-3 text-right">Akce</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <For each={props.data.checkpoints} keyed={(c) => c.id}>
                  {(cp) => (
                    <tr class="hover:bg-slate-50">
                      <td class="py-2 px-3">
                        <div class="font-medium text-slate-900">{cp().note}</div>
                        <div class="font-mono text-[11px] text-slate-400">{cp().id}</div>
                      </td>
                      <td class="py-2 px-3 font-mono text-slate-700">
                        {cp().contextId} · {cp().sourceHarness}
                      </td>
                      <td class="py-2 px-3 font-mono text-slate-600 tabular-nums">
                        {cp().memoryCount} faktů · {cp().changedFiles.length} diff souborů
                      </td>
                      <td class="py-2 px-3 font-mono text-slate-500">
                        #{cp().eventCursorId}{cp().gitHead ? ` · ${cp().gitHead}` : ''}
                      </td>
                      <td class="py-2 px-3 text-right">
                        <button
                          type="button"
                          disabled={cpBusy()}
                          onClick={() => handleReplayCheckpoint(cp().id)}
                          class="px-2.5 py-1 text-xs font-medium text-blue-700 border border-blue-200 hover:bg-blue-50 rounded cursor-pointer"
                        >
                          Replay do {cpReplayHarness()}
                        </button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>

      {/* Encrypted .ahub Memory Bundle Export & Import (IDEA-27) */}
      <section class="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div class="pb-4 border-b border-slate-100">
          <h2 class="text-base font-semibold text-slate-900">
            Šifrovaný balíček paměti (.ahub · AES-256-GCM + scrypt)
          </h2>
          <p class="text-xs text-slate-500 mt-0.5">
            Bezpečný přenos sdílené paměti mezi stroji s ověřením integrity SHA-256 (heslo se nikam neukládá ani neloguje)
          </p>
        </div>

        <div class="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
          {/* Export */}
          <form onSubmit={handleExportBundle} class="space-y-3">
            <div class="text-xs font-semibold text-slate-800">Exportovat šifrovaný balíček</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label for="ahub-export-pass" class="block text-xs font-medium text-slate-700 mb-1">
                  Šifrovací heslo (min. 6 znaků)
                </label>
                <input
                  id="ahub-export-pass"
                  type="password"
                  autocomplete="new-password"
                  value={exportPassphrase()}
                  onInput={(e) => setExportPassphrase(e.currentTarget.value)}
                  placeholder="Zadej silné heslo..."
                  class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                />
              </div>
              <div>
                <label for="ahub-export-scope" class="block text-xs font-medium text-slate-700 mb-1">
                  Rozsah exportu
                </label>
                <select
                  id="ahub-export-scope"
                  value={exportScope()}
                  onChange={(e) => setExportScope(e.currentTarget.value)}
                  class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  <option value="all">Všechny záznamy</option>
                  <option value="project">Pouze project</option>
                  <option value="global">Pouze global</option>
                  <option value="session">Pouze session</option>
                  <option value="harness">Pouze harness</option>
                </select>
              </div>
            </div>

            <Show when={exportError()}>
              <div role="alert" class="p-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
                {exportError()}
              </div>
            </Show>

            <div class="flex flex-wrap items-center gap-2.5">
              <button
                type="submit"
                disabled={exportLoading()}
                class="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md cursor-pointer"
              >
                {exportLoading() ? 'Šifruji...' : 'Zašifrovat a exportovat .ahub'}
              </button>

              <Show when={exportedBundleJson()}>
                <button
                  type="button"
                  onClick={handleDownloadBundle}
                  class="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  Stáhnout .ahub
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const json = exportedBundleJson();
                    if (json) setImportBundleText(json);
                  }}
                  class="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                >
                  Vložit do importu
                </button>
              </Show>
            </div>

            <Show when={exportedBundleJson()}>
              {(json) => (
                <pre class="p-3 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-700 overflow-auto max-h-36 whitespace-pre-wrap break-all">
                  {json()}
                </pre>
              )}
            </Show>
          </form>

          {/* Import */}
          <form onSubmit={handleImportBundle} class="space-y-3">
            <div class="text-xs font-semibold text-slate-800">Importovat a ověřit .ahub balíček</div>
            <div>
              <label for="ahub-import-pass" class="block text-xs font-medium text-slate-700 mb-1">
                Dešifrovací heslo
              </label>
              <input
                id="ahub-import-pass"
                type="password"
                autocomplete="off"
                value={importPassphrase()}
                onInput={(e) => setImportPassphrase(e.currentTarget.value)}
                placeholder="Heslo použité při exportu..."
                class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
              />
            </div>

            <div>
              <label for="ahub-import-json" class="block text-xs font-medium text-slate-700 mb-1">
                Obsah šifrovaného .ahub JSON balíčku
              </label>
              <textarea
                id="ahub-import-json"
                rows={4}
                value={importBundleText()}
                onInput={(e) => setImportBundleText(e.currentTarget.value)}
                placeholder='{"format":"ahub-encrypted-memory","version":1,...}'
                class="w-full p-2.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
              />
            </div>

            <Show when={importError()}>
              <div role="alert" class="p-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
                {importError()}
              </div>
            </Show>

            <Show when={importResult()}>
              <div class="p-2.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md">
                {importResult()}
              </div>
            </Show>

            <button
              type="submit"
              disabled={importLoading()}
              class="px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md cursor-pointer"
            >
              {importLoading() ? 'Dešifruji...' : 'Dešifrovat a importovat'}
            </button>
          </form>
        </div>
      </section>

      {/* Unified Memory List with IDEA-03 Hybrid FTS5+Vector Search & IDEA-18 Stale Lifecycle */}
      <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-6 py-4 border-b border-slate-200 space-y-3">
          <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold text-slate-900">
                Záznamy v jednotné paměti ({filteredMemories().length})
              </h2>
              <p class="text-xs text-slate-500 mt-0.5">
                SQLite FTS5 BM25 + lokální 96D vektorová kosinová podobnost · verze, TTL a detekce zastaralých faktů
              </p>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={staleBusy()}
                onClick={() => void handleDetectStale()}
                class="px-3 py-1.5 text-xs font-medium text-amber-900 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-md cursor-pointer"
              >
                {staleBusy() ? 'Kontroluji...' : 'Detekovat zastaralé fakty'}
              </button>

              <fieldset class="flex items-center gap-1 p-1 bg-slate-100 rounded-md border-0 m-0">
                <legend class="sr-only">Filtr rozsahu paměti</legend>
                <For each={['all', 'global', 'project', 'session', 'harness']}>
                  {(sc) => (
                    <button
                      type="button"
                      onClick={() => setMemFilterScope(sc)}
                      class={`px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
                        memFilterScope() === sc
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {sc === 'all' ? 'Vše' : sc}
                    </button>
                  )}
                </For>
              </fieldset>
            </div>
          </div>

          {/* IDEA-03 Hybrid Search Bar */}
          <form onSubmit={handleHybridSearch} class="flex flex-col sm:flex-row gap-2">
            <label for="hybrid-memory-search" class="sr-only">
              Hybridní FTS5 a vektorové hledání
            </label>
            <input
              id="hybrid-memory-search"
              type="search"
              value={hybridQuery()}
              onInput={(e) => {
                setHybridQuery(e.currentTarget.value);
                setMemSearch(e.currentTarget.value);
              }}
              placeholder="Hybridní FTS5 + vektorový dotaz (např. 'sandbox izolace worktree' nebo 'handoff kvóta')..."
              class="flex-1 h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={hybridBusy()}
              class="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap cursor-pointer"
            >
              {hybridBusy() ? 'Hledám...' : 'Hybridní FTS5 + Vektor'}
            </button>
            <Show when={hybridResults() !== null}>
              <button
                type="button"
                onClick={() => {
                  setHybridResults(null);
                  setHybridQuery('');
                  setMemSearch('');
                }}
                class="px-3 py-1.5 text-xs font-medium text-slate-600 border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
              >
                Zrušit filtr
              </button>
            </Show>
          </form>

          <Show when={staleNotice()}>
            <div role="status" class="p-2.5 text-xs bg-amber-50 border border-amber-200 rounded-md text-amber-900">
              {staleNotice()}
            </div>
          </Show>
        </div>

        {/* Hybrid Search Ranked Results */}
        <Show when={hybridResults()}>
          {(hits) => (
            <div class="border-b border-slate-200 bg-blue-50/40 px-6 py-4 space-y-2.5">
              <div class="text-xs font-semibold text-blue-950">
                Výsledky hybridního FTS5 + Vektorového vyhledávání ({hits().length})
              </div>
              <Show
                when={hits().length > 0}
                fallback={<div class="text-xs text-slate-500">Žádná shoda pro zadaný dotaz.</div>}
              >
                <div class="space-y-2">
                  <For each={hits()}>
                    {(hit) => (
                      <div class="p-3 bg-white border border-blue-200 rounded-md flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                        <div class="min-w-0">
                          <div class="text-sm font-semibold text-slate-900">{hit.entry.title}</div>
                          <p class="text-xs text-slate-600 mt-0.5">{hit.entry.content}</p>
                        </div>
                        <div class="font-mono text-[11px] text-slate-700 shrink-0 text-right tabular-nums">
                          <div class="font-semibold text-blue-800">Skóre: {(hit.hybridScore * 100).toFixed(0)} %</div>
                          <div class="text-slate-500">
                            FTS5 {(hit.bm25Score * 100).toFixed(0)} % · Vec {(hit.vectorScore * 100).toFixed(0)} %
                          </div>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          )}
        </Show>

        <Show
          when={filteredMemories().length > 0}
          fallback={<div class="p-8 text-center text-sm text-slate-500">Nenalezen žádný záznam v paměti.</div>}
        >
          <div class="divide-y divide-slate-100">
            <For each={filteredMemories()} keyed={(m) => m.id}>
              {(mem) => (
                <article class="px-6 py-4 flex flex-col md:flex-row md:items-start justify-between gap-4 hover:bg-slate-50/70">
                  <div class="min-w-0 space-y-1">
                    <div class="flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                      <span class="font-mono text-slate-700">
                        {mem().scope}/{mem().kind}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span class="font-mono">v{mem().version ?? 1}</span>
                      <span aria-hidden="true">·</span>
                      <span class="font-mono">{mem().sourceHarness}</span>
                      <Show when={mem().contextId}>
                        <span aria-hidden="true">·</span>
                        <span class="font-mono">{mem().contextId}</span>
                      </Show>
                      <Show when={mem().pinned}>
                        <span aria-hidden="true">·</span>
                        <span class="font-medium text-blue-700">Připnuto</span>
                      </Show>
                      <Show when={mem().expiresAt}>
                        {(exp) => (
                          <>
                            <span aria-hidden="true">·</span>
                            <span class="font-mono text-slate-500">
                              TTL do {exp().slice(0, 16).replace('T', ' ')}
                            </span>
                          </>
                        )}
                      </Show>
                      <Show when={mem().stale}>
                        <span aria-hidden="true">·</span>
                        <span class="font-semibold text-amber-800">
                          Zastaralé ({mem().staleReason || 'vyžaduje revalidaci'})
                        </span>
                      </Show>
                    </div>
                    <h3 class="text-sm font-semibold text-slate-900">{mem().title}</h3>
                    <p class="text-sm text-slate-600 leading-relaxed">{mem().content}</p>
                    <Show when={(mem().boundFiles ?? []).length > 0}>
                      <div class="text-xs text-slate-500 font-mono">
                        Soubory: {(mem().boundFiles ?? []).join(', ')}
                      </div>
                    </Show>
                    <Show when={mem().tags.length > 0}>
                      <div class="text-xs text-slate-400 font-mono">
                        {mem().tags.join(' · ')}
                      </div>
                    </Show>
                  </div>

                  <div class="flex items-center gap-3 shrink-0 text-xs">
                    <Show when={mem().stale}>
                      <button
                        type="button"
                        onClick={() => handleRevalidate(mem().id)}
                        class="text-amber-800 hover:underline font-medium cursor-pointer"
                      >
                        Revalidovat
                      </button>
                    </Show>
                    <button
                      type="button"
                      onClick={() => handlePin(mem().id)}
                      class="text-slate-600 hover:text-blue-700 font-medium cursor-pointer"
                      aria-label={`${mem().pinned ? 'Odepnout' : 'Připnout'} '${mem().title}'`}
                    >
                      {mem().pinned ? 'Odepnout' : 'Připnout'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(mem().id)}
                      class="text-red-700 hover:underline font-medium cursor-pointer"
                      aria-label={`Smazat '${mem().title}'`}
                    >
                      Smazat
                    </button>
                  </div>
                </article>
              )}
            </For>
          </div>
        </Show>
      </section>
    </div>
  );
}
