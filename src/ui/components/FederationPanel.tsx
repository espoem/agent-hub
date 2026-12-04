import { createSignal, For, Show } from 'solid-js';
import type { FederationDispatchResult, FederationPeerRecord } from '../../core/types';
import {
  deleteFederationPeerApi,
  dispatchFederationPeerApi,
  probeFederationPeerApi,
  saveFederationPeerApi,
  toErrorMessage,
} from '../api';

interface FederationPanelProps {
  peers: FederationPeerRecord[];
  onRefresh: () => Promise<void>;
}

export function FederationPanel(props: FederationPanelProps) {
  const [name, setName] = createSignal('');
  const [url, setUrl] = createSignal('https://hub-gpu.team.internal');
  const [rolesRaw, setRolesRaw] = createSignal('implementer, architect');
  const [authMode, setAuthMode] = createSignal<'none' | 'bearer' | 'mtls'>('bearer');
  const [authEnvVar, setAuthEnvVar] = createSignal('REMOTE_HUB_TOKEN');
  const [timeoutMs, setTimeoutMs] = createSignal('12000');
  const [testPrompt, setTestPrompt] = createSignal(
    'Zkontroluj dostupnost vzdáleného A2A workeru a navrhni krátký audit.',
  );
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [lastDispatch, setLastDispatch] = createSignal<FederationDispatchResult | null>(null);

  const handleSave = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!name().trim() || !url().trim()) return;
    setBusyId('save');
    setNotice(null);
    try {
      const roles = rolesRaw()
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean);
      const res = await saveFederationPeerApi({
        name: name().trim(),
        url: url().trim(),
        roles: roles.length > 0 ? roles : ['scout'],
        authMode: authMode(),
        authEnvVar: authMode() === 'bearer' ? authEnvVar().trim() : null,
        enabled: true,
        timeoutMs: Math.min(60000, Math.max(1500, Number(timeoutMs()) || 12000)),
      });
      setName('');
      setNotice(`Peer "${res.peer.name}" uložen (${res.peer.url}).`);
      await props.onRefresh();
    } catch (err) {
      setNotice(`Chyba registrace peeru: ${toErrorMessage(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleProbe = async (peerId: string) => {
    setBusyId(`probe:${peerId}`);
    setNotice(null);
    try {
      const res = await probeFederationPeerApi(peerId);
      setNotice(
        res.ok
          ? `A2A sonda OK (${res.health.latencyMs} ms · ${res.health.agentCardName ?? peerId}, dovedností: ${res.health.skillsCount}).`
          : `A2A sonda: ${res.health.status} (${res.health.error ?? 'nedostupný'}).`,
      );
      await props.onRefresh();
    } catch (err) {
      setNotice(`Chyba sondy: ${toErrorMessage(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDispatch = async (peer: FederationPeerRecord) => {
    setBusyId(`dispatch:${peer.id}`);
    setNotice(null);
    try {
      const res = await dispatchFederationPeerApi(peer.id, {
        role: peer.roles[0] || 'scout',
        prompt: testPrompt().trim() || 'Test federované A2A delegace',
        fallbackToLocal: true,
      });
      setLastDispatch(res);
      setNotice(
        res.delegatedTo === 'remote-peer'
          ? `Delegace na "${peer.name}" proběhla vzdáleně (${res.latencyMs} ms).`
          : `Vzdálený peer "${peer.name}" neodpověděl -> bezpečný lokální fallback dokončen (${res.latencyMs} ms).`,
      );
      await props.onRefresh();
    } catch (err) {
      setNotice(`Chyba delegace: ${toErrorMessage(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (peerId: string) => {
    setBusyId(`del:${peerId}`);
    setNotice(null);
    try {
      await deleteFederationPeerApi(peerId);
      setNotice(`Federovaný peer "${peerId}" odstraněn.`);
      await props.onRefresh();
    } catch (err) {
      setNotice(`Chyba mazání: ${toErrorMessage(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div class="px-6 py-4 border-b border-slate-200">
        <h2 class="text-base font-semibold text-slate-900">
          A2A Federace více instancí Agent Hubu (IDEA-28)
        </h2>
        <p class="text-xs text-slate-500 mt-0.5">
          Rada 7 (L-03): vzdálené A2A huby (HTTPS mimo localhost), ověřování přes Agent Card, autentizace pouze přes název proměnné prostředí (bez ukládání hesel) a automatický lokální fallback.
        </p>
      </div>

      <Show when={notice()}>
        <div class="px-6 py-2.5 text-xs text-slate-800 bg-slate-50 border-b border-slate-200">
          {notice()}
        </div>
      </Show>

      <div class="p-6 space-y-5">
        <form onSubmit={(e) => void handleSave(e)} class="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div class="md:col-span-2 space-y-1">
            <label for="fed-name" class="block text-xs font-medium text-slate-700">
              Název vzdáleného hubu
            </label>
            <input
              id="fed-name"
              type="text"
              required
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
              placeholder="Linux GPU Build Hub"
              class="w-full h-9 px-3 text-xs border border-slate-300 rounded-md"
            />
          </div>

          <div class="md:col-span-2 space-y-1">
            <label for="fed-url" class="block text-xs font-medium text-slate-700">
              A2A URL (HTTPS nebo localhost)
            </label>
            <input
              id="fed-url"
              type="url"
              required
              value={url()}
              onInput={(e) => setUrl(e.currentTarget.value)}
              placeholder="https://hub-gpu.team.internal"
              class="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
            />
          </div>

          <div class="space-y-1">
            <label for="fed-roles" class="block text-xs font-medium text-slate-700">
              Role
            </label>
            <input
              id="fed-roles"
              type="text"
              value={rolesRaw()}
              onInput={(e) => setRolesRaw(e.currentTarget.value)}
              class="w-full h-9 px-2.5 text-xs font-mono border border-slate-300 rounded-md"
            />
          </div>

          <div class="space-y-1">
            <label for="fed-auth" class="block text-xs font-medium text-slate-700">
              Autentizace
            </label>
            <select
              id="fed-auth"
              value={authMode()}
              onChange={(e) =>
                setAuthMode(e.currentTarget.value as 'none' | 'bearer' | 'mtls')
              }
              class="w-full h-9 px-2.5 text-xs bg-white border border-slate-300 rounded-md"
            >
              <option value="none">none (localhost)</option>
              <option value="bearer">bearer (env var)</option>
              <option value="mtls">mTLS</option>
            </select>
          </div>

          <Show when={authMode() === 'bearer'}>
            <div class="md:col-span-2 space-y-1">
              <label for="fed-env" class="block text-xs font-medium text-slate-700">
                Název ENV proměnné pro Bearer token
              </label>
              <input
                id="fed-env"
                type="text"
                value={authEnvVar()}
                onInput={(e) => setAuthEnvVar(e.currentTarget.value)}
                placeholder="REMOTE_HUB_TOKEN"
                class="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>
          </Show>

          <div class="space-y-1">
            <label for="fed-timeout" class="block text-xs font-medium text-slate-700">
              Timeout (ms)
            </label>
            <input
              id="fed-timeout"
              type="number"
              min={1500}
              max={60000}
              value={timeoutMs()}
              onInput={(e) => setTimeoutMs(e.currentTarget.value)}
              class="w-full h-9 px-2.5 text-xs font-mono border border-slate-300 rounded-md"
            />
          </div>

          <div class="md:col-span-2">
            <button
              type="submit"
              disabled={busyId() === 'save'}
              class="h-9 px-4 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer disabled:opacity-50"
            >
              {busyId() === 'save' ? 'Ukládám...' : 'Přidat A2A peer'}
            </button>
          </div>
        </form>

        {/* Registered Peers List */}
        <Show
          when={props.peers.length > 0}
          fallback={
            <div class="p-4 text-xs text-slate-500 bg-slate-50 border border-slate-200/80 rounded-md">
              Zatím není registrován žádný vzdálený A2A peer. Přidej vlastní týmový hub nebo lokální testovací instanci (např.{' '}
              <span class="font-mono text-slate-700">http://127.0.0.1:3000</span>).
            </div>
          }
        >
          <div class="space-y-2.5">
            <div class="space-y-1">
              <label for="fed-test-prompt" class="block text-xs font-medium text-slate-600">
                Testovací prompt pro delegaci na vybraný peer (s lokálním fallbackem)
              </label>
              <input
                id="fed-test-prompt"
                type="text"
                value={testPrompt()}
                onInput={(e) => setTestPrompt(e.currentTarget.value)}
                class="w-full h-8 px-3 text-xs border border-slate-300 rounded-md"
              />
            </div>

            <div class="divide-y divide-slate-100 border border-slate-200 rounded-md">
              <For each={props.peers} keyed={(p) => p.id}>
                {(peer) => (
                  <div class="p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs">
                    <div class="space-y-1">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="font-semibold text-slate-900">{peer().name}</span>
                        <span class="font-mono text-slate-500">{peer().url}</span>
                        <span
                          class={`font-mono font-medium ${
                            peer().lastHealthStatus === 'healthy'
                              ? 'text-emerald-700'
                              : peer().lastHealthStatus === 'unknown'
                                ? 'text-slate-500'
                                : 'text-amber-700'
                          }`}
                        >
                          {peer().lastHealthStatus}
                          <Show when={peer().lastLatencyMs != null}>
                            {' '}({peer().lastLatencyMs} ms)
                          </Show>
                        </span>
                      </div>
                      <div class="font-mono text-[11px] text-slate-500">
                        role: {peer().roles.join(', ')} · auth: {peer().authMode}
                        <Show when={peer().authEnvVar}> ({peer().authEnvVar})</Show>
                        <Show when={peer().lastError}> · chyba: {peer().lastError}</Show>
                      </div>
                    </div>

                    <div class="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={busyId() !== null}
                        onClick={() => void handleProbe(peer().id)}
                        class="h-8 px-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                      >
                        Sonda Agent Card
                      </button>
                      <button
                        type="button"
                        disabled={busyId() !== null}
                        onClick={() => void handleDispatch(peer())}
                        class="h-8 px-2.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 cursor-pointer disabled:opacity-50"
                      >
                        Test delegace
                      </button>
                      <button
                        type="button"
                        disabled={busyId() !== null}
                        onClick={() => void handleDelete(peer().id)}
                        class="h-8 px-2.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded hover:bg-red-50 cursor-pointer disabled:opacity-50"
                      >
                        Smazat
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>

        <Show when={lastDispatch()}>
          {(res) => (
            <div class="p-3.5 bg-slate-50 border border-slate-200 rounded-md space-y-1.5 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2 font-medium text-slate-900">
                <span>
                  Poslední federovaná delegace ({res().peerName}):{' '}
                  <span class="font-mono text-blue-700">{res().delegatedTo}</span>
                </span>
                <span class="font-mono text-slate-500">{res().latencyMs} ms</span>
              </div>
              <Show when={res().fallbackReason}>
                <div class="text-amber-800">Důvod fallbacku: {res().fallbackReason}</div>
              </Show>
              <pre class="p-2.5 text-[11px] font-mono bg-white border border-slate-200 rounded whitespace-pre-wrap max-h-40 overflow-y-auto">
                {res().outputText}
              </pre>
            </div>
          )}
        </Show>
      </div>
    </section>
  );
}
