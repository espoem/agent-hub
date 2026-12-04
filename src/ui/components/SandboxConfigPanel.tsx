import { createSignal, For, Show } from 'solid-js';
import type {
  NetworkPolicyMode,
  SandboxBackendId,
  SandboxBackendProbe,
  SandboxMode,
  SandboxPreviewResult,
  SandboxRuntimeConfig,
} from '../../core/types';
import {
  previewSandboxApi,
  probeSandboxBackendsApi,
  saveSandboxConfigApi,
  toErrorMessage,
} from '../api';

interface SandboxConfigPanelProps {
  config: SandboxRuntimeConfig;
  probes: SandboxBackendProbe[];
  onRefresh: () => Promise<void>;
}

const MODE_OPTIONS: Array<{ id: SandboxMode; label: string }> = [
  { id: 'auto', label: 'auto (podle pořadí preference)' },
  { id: 'srt', label: 'srt — Anthropic Sandbox Runtime' },
  { id: 'microsandbox', label: 'microsandbox — msb microVM' },
  { id: 'bwrap', label: 'bwrap — Linux Bubblewrap' },
  { id: 'seatbelt', label: 'seatbelt — macOS sandbox-exec' },
  { id: 'docker', label: 'docker — Hardened container' },
  { id: 'podman', label: 'podman — Rootless container' },
  { id: 'none', label: 'none — Bez sandboxu' },
];

function splitList(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function SandboxConfigPanel(props: SandboxConfigPanelProps) {
  const [defaultMode, setDefaultMode] = createSignal<SandboxMode>(() => props.config.defaultMode);
  const [autoOrder, setAutoOrder] = createSignal<SandboxBackendId[]>(() => [
    ...props.config.autoPreference,
  ]);

  // srt config (writable derived signals reset cleanly when persisted server config updates)
  const [srtEnabled, setSrtEnabled] = createSignal(() => props.config.srt.enabled);
  const [srtBinary, setSrtBinary] = createSignal(() => props.config.srt.binaryPath);
  const [srtAllowedDomains, setSrtAllowedDomains] = createSignal(() =>
    props.config.srt.allowedDomains.join(', '),
  );
  const [srtDeniedDomains, setSrtDeniedDomains] = createSignal(() =>
    props.config.srt.deniedDomains.join(', '),
  );
  const [srtDenyRead, setSrtDenyRead] = createSignal(() => props.config.srt.denyRead.join(', '));
  const [srtDenyWrite, setSrtDenyWrite] = createSignal(() =>
    props.config.srt.denyWrite.join(', '),
  );

  // microsandbox config
  const [msbEnabled, setMsbEnabled] = createSignal(() => props.config.microsandbox.enabled);
  const [msbBinary, setMsbBinary] = createSignal(() => props.config.microsandbox.binaryPath);
  const [msbImage, setMsbImage] = createSignal(() => props.config.microsandbox.image);
  const [msbCpus, setMsbCpus] = createSignal(() => String(props.config.microsandbox.cpus));
  const [msbMemory, setMsbMemory] = createSignal(() => String(props.config.microsandbox.memoryMb));
  const [msbGuestWorkdir, setMsbGuestWorkdir] = createSignal(
    () => props.config.microsandbox.guestWorkdir,
  );
  const [msbServerUrl, setMsbServerUrl] = createSignal(
    () => props.config.microsandbox.serverUrl ?? '',
  );

  // container config
  const [containerEnabled, setContainerEnabled] = createSignal(
    () => props.config.container.enabled,
  );
  const [containerRuntime, setContainerRuntime] = createSignal<'docker' | 'podman'>(
    () => props.config.container.runtime,
  );
  const [containerImage, setContainerImage] = createSignal(() => props.config.container.image);
  const [containerCpus, setContainerCpus] = createSignal(() => String(props.config.container.cpus));
  const [containerMemory, setContainerMemory] = createSignal(() =>
    String(props.config.container.memoryMb),
  );
  const [containerReadOnly, setContainerReadOnly] = createSignal(
    () => props.config.container.readOnlyRootFs,
  );
  const [containerDropCaps, setContainerDropCaps] = createSignal(
    () => props.config.container.dropAllCapabilities,
  );

  // Live probe & preview state
  const [liveProbes, setLiveProbes] = createSignal<SandboxBackendProbe[] | null>(null);
  const [previewMode, setPreviewMode] = createSignal<SandboxMode>('srt');
  const [previewNetMode, setPreviewNetMode] = createSignal<NetworkPolicyMode>('allowlist');
  const [preview, setPreview] = createSignal<SandboxPreviewResult | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);

  const displayedProbes = () => liveProbes() ?? props.probes;

  const buildDraftConfig = (): SandboxRuntimeConfig => ({
    defaultMode: defaultMode(),
    autoPreference: autoOrder(),
    srt: {
      enabled: srtEnabled(),
      binaryPath: srtBinary().trim() || 'srt',
      allowedDomains: splitList(srtAllowedDomains()),
      deniedDomains: splitList(srtDeniedDomains()),
      denyRead: splitList(srtDenyRead()),
      denyWrite: splitList(srtDenyWrite()),
      extraAllowWrite: props.config.srt.extraAllowWrite ?? [],
    },
    microsandbox: {
      enabled: msbEnabled(),
      binaryPath: msbBinary().trim() || 'msb',
      image: msbImage().trim() || 'node:26-trixie-slim',
      cpus: Math.min(16, Math.max(1, Number(msbCpus()) || 2)),
      memoryMb: Math.min(16384, Math.max(256, Number(msbMemory()) || 1024)),
      guestWorkdir: msbGuestWorkdir().trim() || '/workspace',
      serverUrl: msbServerUrl().trim() || undefined,
    },
    container: {
      enabled: containerEnabled(),
      runtime: containerRuntime(),
      image: containerImage().trim() || 'node:26-trixie-slim',
      cpus: Math.min(16, Math.max(1, Number(containerCpus()) || 2)),
      memoryMb: Math.min(16384, Math.max(256, Number(containerMemory()) || 1024)),
      readOnlyRootFs: containerReadOnly(),
      dropAllCapabilities: containerDropCaps(),
    },
  });

  const moveBackend = (index: number, delta: -1 | 1) => {
    const arr = [...autoOrder()];
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= arr.length) return;
    const [item] = arr.splice(index, 1);
    arr.splice(nextIdx, 0, item);
    setAutoOrder(arr);
  };

  const handleSave = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const res = await saveSandboxConfigApi(buildDraftConfig());
      setLiveProbes(res.probes);
      setNotice(
        `Konfigurace sandboxu uložena (výchozí režim: ${res.sandboxConfig.defaultMode}, auto: ${res.sandboxConfig.autoPreference.join(' -> ')}).`,
      );
      await props.onRefresh();
    } catch (err) {
      setNotice(`Chyba ukládání: ${toErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleProbe = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await probeSandboxBackendsApi();
      setLiveProbes(res.probes);
      const avail = res.probes.filter((p) => p.available).length;
      setNotice(`Sonda sandbox backendů hotova: ${avail}/${res.probes.length} binárek dostupných.`);
    } catch (err) {
      setNotice(`Chyba sondy: ${toErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async (modeOverride?: SandboxMode) => {
    const targetMode = modeOverride ?? previewMode();
    setPreviewMode(targetMode);
    setBusy(true);
    setNotice(null);
    try {
      const res = await previewSandboxApi({
        mode: targetMode,
        networkPolicy: { mode: previewNetMode() },
        sandboxConfig: buildDraftConfig(),
      });
      setPreview(res);
    } catch (err) {
      setNotice(`Chyba náhledu: ${toErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div class="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-semibold text-slate-900">
            Konfigurátor Sandboxu — srt, Microsandbox (msb microVM) &amp; Kontejnery (IDEA-29)
          </h2>
          <p class="text-xs text-slate-500 mt-0.5">
            Rada 7 (L-01): plně konfigurovatelná izolace CLI agentů s prioritním řetězcem pro režim{' '}
            <span class="font-mono text-slate-700">auto</span> a suchým náhledem generované politiky.
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            disabled={busy()}
            onClick={() => void handleProbe()}
            class="h-8 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer disabled:opacity-50"
          >
            Sondovat backendy
          </button>
          <button
            type="button"
            disabled={busy()}
            onClick={() => void handlePreview('srt')}
            class="h-8 px-3 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 cursor-pointer disabled:opacity-50"
          >
            Náhled srt
          </button>
          <button
            type="button"
            disabled={busy()}
            onClick={() => void handlePreview('microsandbox')}
            class="h-8 px-3 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 cursor-pointer disabled:opacity-50"
          >
            Náhled microsandbox
          </button>
        </div>
      </div>

      <Show when={notice()}>
        <div class="px-6 py-2.5 text-xs text-slate-800 bg-slate-50 border-b border-slate-200">
          {notice()}
        </div>
      </Show>

      {/* Availability Probe Matrix */}
      <div class="px-6 py-4 border-b border-slate-100 bg-slate-50/40">
        <div class="text-xs font-medium text-slate-600 mb-2.5">
          Dostupnost sandbox backendů na tomto hostiteli
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
          <For each={displayedProbes()} keyed={(p) => p.id}>
            {(probe) => (
              <div class="bg-white border border-slate-200 rounded-md p-3 text-xs space-y-1">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-slate-900">{probe().name}</span>
                  <span
                    class={`font-mono font-medium ${
                      probe().available && probe().enabled
                        ? 'text-emerald-700'
                        : probe().enabled
                          ? 'text-amber-700'
                          : 'text-slate-400'
                    }`}
                  >
                    {!probe().enabled
                      ? 'Vypnuto'
                      : probe().available
                        ? 'Připraveno'
                        : 'Chybí binárka'}
                  </span>
                </div>
                <div class="font-mono text-[11px] text-slate-500">
                  bin: {probe().resolvedPath ?? probe().binary} · úroveň: {probe().isolationLevel}
                </div>
                <p class="text-[11px] text-slate-600 leading-relaxed">{probe().notes}</p>
              </div>
            )}
          </For>
        </div>
      </div>

      {/* Main Config Form */}
      <form onSubmit={(e) => void handleSave(e)} class="p-6 space-y-5">
        {/* Default Mode & Auto Priority */}
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div class="space-y-1.5">
            <label for="sandbox-default-mode" class="block text-xs font-medium text-slate-700">
              Výchozí sandbox režim pro izolované úkoly
            </label>
            <select
              id="sandbox-default-mode"
              value={defaultMode()}
              onChange={(e) => setDefaultMode(e.currentTarget.value as SandboxMode)}
              class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
            >
              <For each={MODE_OPTIONS}>
                {(opt) => <option value={opt.id}>{opt.label}</option>}
              </For>
            </select>
          </div>

          <div class="space-y-1.5">
            <div class="text-xs font-medium text-slate-700">
              Pořadí výběru v režimu <span class="font-mono">auto</span>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <For each={autoOrder()}>
                {(backend, idx) => (
                  <div class="flex items-center gap-1 px-2 py-1 bg-slate-100 border border-slate-200 rounded text-xs font-mono text-slate-800">
                    <span>
                      {idx() + 1}. {backend}
                    </span>
                    <button
                      type="button"
                      aria-label={`Posunout ${backend} doleva`}
                      disabled={idx() === 0}
                      onClick={() => moveBackend(idx(), -1)}
                      class="px-1 text-slate-500 hover:text-slate-900 disabled:opacity-30 cursor-pointer"
                    >
                      &lt;
                    </button>
                    <button
                      type="button"
                      aria-label={`Posunout ${backend} doprava`}
                      disabled={idx() === autoOrder().length - 1}
                      onClick={() => moveBackend(idx(), 1)}
                      class="px-1 text-slate-500 hover:text-slate-900 disabled:opacity-30 cursor-pointer"
                    >
                      &gt;
                    </button>
                  </div>
                )}
              </For>
            </div>
          </div>
        </div>

        {/* 3 Backend Config Columns: srt, Microsandbox, Container */}
        <div class="grid grid-cols-1 xl:grid-cols-3 gap-4">
          {/* Anthropic srt */}
          <fieldset class="border border-slate-200 rounded-md p-4 space-y-3">
            <legend class="px-1 text-xs font-semibold text-slate-900">
              Anthropic Sandbox Runtime (srt)
            </legend>
            <label class="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={srtEnabled()}
                onChange={(e) => setSrtEnabled(e.currentTarget.checked)}
                class="rounded border-slate-300"
              />
              Povolit backend <span class="font-mono">srt</span>
            </label>
            <div class="space-y-1">
              <label for="srt-binary" class="block text-[11px] font-medium text-slate-600">
                Binárka CLI
              </label>
              <input
                id="srt-binary"
                type="text"
                value={srtBinary()}
                onInput={(e) => setSrtBinary(e.currentTarget.value)}
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="space-y-1">
              <label for="srt-allowed" class="block text-[11px] font-medium text-slate-600">
                Povolené domény (allowlist, oddělené čárkou)
              </label>
              <input
                id="srt-allowed"
                type="text"
                value={srtAllowedDomains()}
                onInput={(e) => setSrtAllowedDomains(e.currentTarget.value)}
                placeholder="registry.npmjs.org, github.com"
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="space-y-1">
              <label for="srt-denied" class="block text-[11px] font-medium text-slate-600">
                Zakázané domény (deniedDomains)
              </label>
              <input
                id="srt-denied"
                type="text"
                value={srtDeniedDomains()}
                onInput={(e) => setSrtDeniedDomains(e.currentTarget.value)}
                placeholder="volitelné, např. pastebin.com"
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="space-y-1">
              <label for="srt-deny-read" class="block text-[11px] font-medium text-slate-600">
                Zakázané čtení (denyRead)
              </label>
              <input
                id="srt-deny-read"
                type="text"
                value={srtDenyRead()}
                onInput={(e) => setSrtDenyRead(e.currentTarget.value)}
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="space-y-1">
              <label for="srt-deny-write" class="block text-[11px] font-medium text-slate-600">
                Zakázaný zápis (denyWrite)
              </label>
              <input
                id="srt-deny-write"
                type="text"
                value={srtDenyWrite()}
                onInput={(e) => setSrtDenyWrite(e.currentTarget.value)}
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
          </fieldset>

          {/* Microsandbox (msb microVM) */}
          <fieldset class="border border-slate-200 rounded-md p-4 space-y-3">
            <legend class="px-1 text-xs font-semibold text-slate-900">
              Microsandbox (msb microVM)
            </legend>
            <label class="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={msbEnabled()}
                onChange={(e) => setMsbEnabled(e.currentTarget.checked)}
                class="rounded border-slate-300"
              />
              Povolit hardwarový microVM backend <span class="font-mono">msb</span>
            </label>
            <div class="grid grid-cols-2 gap-2">
              <div class="space-y-1">
                <label for="msb-binary" class="block text-[11px] font-medium text-slate-600">
                  Binárka CLI
                </label>
                <input
                  id="msb-binary"
                  type="text"
                  value={msbBinary()}
                  onInput={(e) => setMsbBinary(e.currentTarget.value)}
                  class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
              <div class="space-y-1">
                <label for="msb-guest-dir" class="block text-[11px] font-medium text-slate-600">
                  Guest workdir
                </label>
                <input
                  id="msb-guest-dir"
                  type="text"
                  value={msbGuestWorkdir()}
                  onInput={(e) => setMsbGuestWorkdir(e.currentTarget.value)}
                  class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
            </div>
            <div class="space-y-1">
              <label for="msb-image" class="block text-[11px] font-medium text-slate-600">
                OCI obraz microVM
              </label>
              <input
                id="msb-image"
                type="text"
                value={msbImage()}
                onInput={(e) => setMsbImage(e.currentTarget.value)}
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div class="space-y-1">
                <label for="msb-cpus" class="block text-[11px] font-medium text-slate-600">
                  vCPU (1–16)
                </label>
                <input
                  id="msb-cpus"
                  type="number"
                  min={1}
                  max={16}
                  value={msbCpus()}
                  onInput={(e) => setMsbCpus(e.currentTarget.value)}
                  class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
              <div class="space-y-1">
                <label for="msb-mem" class="block text-[11px] font-medium text-slate-600">
                  RAM MB (256–16384)
                </label>
                <input
                  id="msb-mem"
                  type="number"
                  min={256}
                  max={16384}
                  step={128}
                  value={msbMemory()}
                  onInput={(e) => setMsbMemory(e.currentTarget.value)}
                  class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
            </div>
            <div class="space-y-1">
              <label for="msb-server" class="block text-[11px] font-medium text-slate-600">
                Lokální daemon URL (volitelné, jen localhost)
              </label>
              <input
                id="msb-server"
                type="url"
                value={msbServerUrl()}
                onInput={(e) => setMsbServerUrl(e.currentTarget.value)}
                placeholder="http://127.0.0.1:5555"
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
          </fieldset>

          {/* Docker / Podman */}
          <fieldset class="border border-slate-200 rounded-md p-4 space-y-3">
            <legend class="px-1 text-xs font-semibold text-slate-900">
              Kontejnerový Sandbox (Docker / Podman)
            </legend>
            <label class="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={containerEnabled()}
                onChange={(e) => setContainerEnabled(e.currentTarget.checked)}
                class="rounded border-slate-300"
              />
              Povolit kontejnerovou izolaci
            </label>
            <div class="grid grid-cols-2 gap-2">
              <div class="space-y-1">
                <label for="cnt-runtime" class="block text-[11px] font-medium text-slate-600">
                  Runtime
                </label>
                <select
                  id="cnt-runtime"
                  value={containerRuntime()}
                  onChange={(e) =>
                    setContainerRuntime(e.currentTarget.value as 'docker' | 'podman')
                  }
                  class="w-full h-8 px-2 text-xs font-mono bg-white border border-slate-300 rounded"
                >
                  <option value="docker">docker</option>
                  <option value="podman">podman</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="cnt-cpus" class="block text-[11px] font-medium text-slate-600">
                  CPU limit
                </label>
                <input
                  id="cnt-cpus"
                  type="number"
                  min={1}
                  max={16}
                  value={containerCpus()}
                  onInput={(e) => setContainerCpus(e.currentTarget.value)}
                  class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
            </div>
            <div class="space-y-1">
              <label for="cnt-image" class="block text-[11px] font-medium text-slate-600">
                Obraz kontejneru
              </label>
              <input
                id="cnt-image"
                type="text"
                value={containerImage()}
                onInput={(e) => setContainerImage(e.currentTarget.value)}
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="space-y-1">
              <label for="cnt-mem" class="block text-[11px] font-medium text-slate-600">
                RAM MB
              </label>
              <input
                id="cnt-mem"
                type="number"
                min={256}
                max={16384}
                step={128}
                value={containerMemory()}
                onInput={(e) => setContainerMemory(e.currentTarget.value)}
                class="w-full h-8 px-2.5 text-xs font-mono border border-slate-300 rounded"
              />
            </div>
            <div class="space-y-1.5 pt-1">
              <label class="flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={containerReadOnly()}
                  onChange={(e) => setContainerReadOnly(e.currentTarget.checked)}
                  class="rounded border-slate-300"
                />
                Read-only rootfs (<span class="font-mono">--read-only</span>)
              </label>
              <label class="flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={containerDropCaps()}
                  onChange={(e) => setContainerDropCaps(e.currentTarget.checked)}
                  class="rounded border-slate-300"
                />
                Zahodit všechna oprávnění (<span class="font-mono">--cap-drop=ALL</span>)
              </label>
            </div>
          </fieldset>
        </div>

        {/* Save + Preview Controls */}
        <div class="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div class="flex flex-wrap items-center gap-2">
            <label for="preview-backend-select" class="text-xs text-slate-600">
              Dry-run náhled:
            </label>
            <select
              id="preview-backend-select"
              value={previewMode()}
              onChange={(e) => setPreviewMode(e.currentTarget.value as SandboxMode)}
              class="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-md"
            >
              <For each={MODE_OPTIONS}>
                {(opt) => <option value={opt.id}>{opt.id}</option>}
              </For>
            </select>
            <select
              aria-label="Síťová politika pro náhled"
              value={previewNetMode()}
              onChange={(e) => setPreviewNetMode(e.currentTarget.value as NetworkPolicyMode)}
              class="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-md"
            >
              <option value="deny-all">síť: deny-all</option>
              <option value="localhost-only">síť: localhost-only</option>
              <option value="allowlist">síť: allowlist</option>
              <option value="unrestricted">síť: unrestricted</option>
            </select>
            <button
              type="button"
              disabled={busy()}
              onClick={() => void handlePreview()}
              class="h-8 px-3 text-xs font-medium text-slate-800 bg-slate-100 border border-slate-300 rounded-md hover:bg-slate-200 cursor-pointer disabled:opacity-50"
            >
              Vygenerovat náhled
            </button>
          </div>

          <button
            type="submit"
            disabled={busy()}
            class="h-9 px-4 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer disabled:opacity-50"
          >
            {busy() ? 'Ukládám...' : 'Uložit konfiguraci sandboxu'}
          </button>
        </div>
      </form>

      {/* Dry-run Preview Artifact Output */}
      <Show when={preview()}>
        {(p) => (
          <div class="px-6 py-4 bg-slate-50 border-t border-slate-200 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span class="font-semibold text-slate-900">
                Náhled: {p().configArtifactLabel} ({p().effectiveBackend})
              </span>
              <span class="font-mono text-slate-500">
                síť: {p().networkQuarantine} · požadováno: {p().requestedMode}
              </span>
            </div>
            <Show when={p().warnings.length > 0}>
              <div class="p-2.5 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded space-y-1">
                <For each={p().warnings}>{(w) => <div>{w}</div>}</For>
              </div>
            </Show>
            <div class="text-[11px] font-mono text-slate-700 bg-white border border-slate-200 rounded p-2.5 overflow-x-auto">
              $ {p().commandPreview}
            </div>
            <pre class="p-3 text-[11px] font-mono bg-slate-900 text-slate-100 rounded overflow-x-auto max-h-60">
              {p().configArtifactContent}
            </pre>
          </div>
        )}
      </Show>
    </section>
  );
}
