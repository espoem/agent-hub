import { createSignal, For, Show } from 'solid-js';
import type { HealthProbeItem } from '../../core/sync';
import type { HarnessId, NetworkPolicyMode, RoutingPolicyDecision } from '../../core/types';
import {
  deleteRoutingPolicyApi,
  evaluateRoutingPolicyApi,
  type OverviewResponse,
  resetBreaker,
  runHealthProbe,
  runShadowBenchmarkApi,
  saveFinOpsBudget,
  saveRoutingPolicyApi,
  toErrorMessage,
  tripBreaker,
} from '../api';
import { FederationPanel } from './FederationPanel';
import { SandboxConfigPanel } from './SandboxConfigPanel';

interface AgentsViewProps {
  data: OverviewResponse;
  onRefresh: () => Promise<void>;
}

export function AgentsView(props: AgentsViewProps) {
  const [busyKey, setBusyKey] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [probeBusy, setProbeBusy] = createSignal(false);
  const [probeAt, setProbeAt] = createSignal<string | null>(null);
  const [probeResults, setProbeResults] = createSignal<HealthProbeItem[]>([]);

  // FinOps budget editor state
  const [editHarness, setEditHarness] = createSignal<HarnessId>('claude-code');
  const [editDaily, setEditDaily] = createSignal('6.00');
  const [editWeekly, setEditWeekly] = createSignal('30.00');
  const [editHardFallback, setEditHardFallback] = createSignal(true);
  const [budgetSaving, setBudgetSaving] = createSignal(false);

  // IDEA-07: Routing Policy DSL tester & creator
  const [policyTestPrompt, setPolicyTestPrompt] = createSignal('Uprav OAuth tokeny v src/core/security.ts');
  const [policyTestFiles, setPolicyTestFiles] = createSignal('src/core/security.ts');
  const [policyDecision, setPolicyDecision] = createSignal<RoutingPolicyDecision | null>(null);
  const [newRuleName, setNewRuleName] = createSignal('');
  const [newRuleGlobs, setNewRuleGlobs] = createSignal('src/ui/**');
  const [newRuleRole, setNewRuleRole] = createSignal('implementer');
  const [newRuleNet, setNewRuleNet] = createSignal<NetworkPolicyMode>('localhost-only');
  const [newRuleReason, setNewRuleReason] = createSignal('');
  const [policyBusy, setPolicyBusy] = createSignal(false);

  // IDEA-25: Shadow A/B Benchmark
  const [benchPrompt, setBenchPrompt] = createSignal('Navrhni robustní retry logiku pro cross-harness handoff');
  const [benchAgentA, setBenchAgentA] = createSignal('local-simulator');
  const [benchAgentB, setBenchAgentB] = createSignal('local-llm');
  const [benchIsolate, setBenchIsolate] = createSignal(false);
  const [benchBusy, setBenchBusy] = createSignal(false);

  const handleTrip = async (agentId: string) => {
    setBusyKey(agentId);
    setNotice(null);
    try {
      const res = await tripBreaker(agentId, 'Simulovaný 429 rate-limit / výpadek harnessu');
      setNotice(res.message);
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleReset = async (target: string) => {
    setBusyKey(target);
    setNotice(null);
    try {
      const res = await resetBreaker(target);
      setNotice(res.message);
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunProbe = async () => {
    setProbeBusy(true);
    setNotice(null);
    try {
      const res = await runHealthProbe();
      setProbeResults(res.results);
      setProbeAt(res.probedAt);
      const healthy = res.results.filter((r) => r.status === 'healthy').length;
      setNotice(`Zdravotní sonda dokončena: ${healthy}/${res.results.length} vrstev připraveno.`);
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setProbeBusy(false);
    }
  };

  const selectBudgetForEdit = (harness: HarnessId) => {
    setEditHarness(harness);
    const found = props.data.budgets.find((b) => b.harness === harness);
    if (found) {
      setEditDaily(found.dailyLimitUsd.toFixed(2));
      setEditWeekly(found.weeklyLimitUsd.toFixed(2));
      setEditHardFallback(found.hardFallbackToFree);
    }
  };

  const handleSaveBudget = async (e: SubmitEvent) => {
    e.preventDefault();
    const daily = Number(editDaily());
    const weekly = Number(editWeekly());
    if (Number.isNaN(daily) || Number.isNaN(weekly) || daily < 0 || weekly < 0) return;
    setBudgetSaving(true);
    setNotice(null);
    try {
      await saveFinOpsBudget({
        harness: editHarness(),
        dailyLimitUsd: daily,
        weeklyLimitUsd: weekly,
        hardFallbackToFree: editHardFallback(),
      });
      setNotice(`Rozpočtový strop pro ${editHarness()} uložen ($${daily.toFixed(2)}/den, $${weekly.toFixed(2)}/týden).`);
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setBudgetSaving(false);
    }
  };

  const handleEvaluatePolicy = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!policyTestPrompt().trim()) return;
    setPolicyBusy(true);
    setNotice(null);
    try {
      const files = policyTestFiles()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await evaluateRoutingPolicyApi({
        prompt: policyTestPrompt().trim(),
        targetFiles: files,
      });
      setPolicyDecision(res.decision);
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setPolicyBusy(false);
    }
  };

  const handleSavePolicy = async (e: SubmitEvent) => {
    e.preventDefault();
    if (newRuleName().trim().length < 2 || newRuleReason().trim().length < 2) return;
    setPolicyBusy(true);
    setNotice(null);
    try {
      await saveRoutingPolicyApi({
        name: newRuleName().trim(),
        enabled: true,
        priority: 25,
        fileGlobs: newRuleGlobs()
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean),
        targetRole: newRuleRole(),
        isolate: newRuleRole() === 'implementer' || newRuleRole() === 'reviewer',
        requireApproval: newRuleRole() === 'implementer' || newRuleRole() === 'reviewer',
        runGate: newRuleRole() === 'implementer',
        sandbox: 'auto',
        networkPolicy: { mode: newRuleNet() },
        reason: newRuleReason().trim(),
      });
      setNewRuleName('');
      setNewRuleReason('');
      setNotice('Routing politika byla uložena do SQLite.');
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setPolicyBusy(false);
    }
  };

  const handleDeletePolicy = async (id: string) => {
    setNotice(null);
    try {
      await deleteRoutingPolicyApi(id);
      setNotice(`Politika ${id} odstraněna.`);
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    }
  };

  const handleRunBenchmark = async (e: SubmitEvent) => {
    e.preventDefault();
    if (benchPrompt().trim().length < 3) return;
    setBenchBusy(true);
    setNotice(null);
    try {
      const res = await runShadowBenchmarkApi({
        prompt: benchPrompt().trim(),
        agentA: benchAgentA(),
        agentB: benchAgentB(),
        isolate: benchIsolate(),
      });
      setNotice(`Shadow A/B Benchmark dokončen: vítěz ${res.benchmark.winner} — ${res.benchmark.verdict}`);
      await props.onRefresh();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setBenchBusy(false);
    }
  };

  return (
    <div class="space-y-8">
      <Show when={notice()}>
        <div role="status" class="p-3.5 text-sm text-slate-800 bg-white border border-slate-200 rounded-lg">
          {notice()}
        </div>
      </Show>

      {/* Role Routing & Fallback Chains */}
      <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 class="text-base font-semibold text-slate-900">Role a vrstvené fallback strategie</h2>
            <p class="text-xs text-slate-500 mt-0.5">
              Všechny role mají zařazenu offline vrstvu <code class="font-mono text-slate-700">local-llm</code> (Ollama / LM Studio) před simulátorem
            </p>
          </div>
          <div class="flex items-center gap-2.5">
            <button
              type="button"
              disabled={probeBusy()}
              onClick={() => void handleRunProbe()}
              class="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
            >
              {probeBusy() ? 'Sondování...' : 'Spustit zdravotní sondu'}
            </button>
            <button
              type="button"
              disabled={busyKey() === 'all'}
              onClick={() => handleReset('all')}
              class="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
            >
              Resetovat všechny breakery
            </button>
          </div>
        </div>

        <div class="divide-y divide-slate-100">
          <For each={Object.entries(props.data.roleProfiles)} keyed={([roleId]) => roleId}>
            {(entry) => {
              const netPolicy = () => props.data.roleNetworkPolicies?.[entry()[0]];
              const adaptive = () => props.data.adaptiveScores?.[entry()[0]] ?? [];
              return (
                <div class="px-6 py-4 space-y-2.5">
                  <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2 text-sm">
                        <span class="font-semibold text-slate-900">{entry()[0]}</span>
                        <span class="text-slate-300">·</span>
                        <span class="font-mono text-xs text-blue-700">{entry()[1].strategy}</span>
                        <Show when={entry()[1].isolate}>
                          <span class="text-slate-300">·</span>
                          <span class="text-xs text-slate-600">git worktree ({entry()[1].isolationMode ?? 'worktree'})</span>
                        </Show>
                        <Show when={entry()[1].requireApproval}>
                          <span class="text-slate-300">·</span>
                          <span class="text-xs text-amber-700">INPUT_REQUIRED</span>
                        </Show>
                        <Show when={netPolicy()}>
                          {(np) => (
                            <>
                              <span class="text-slate-300">·</span>
                              <span class="font-mono text-xs text-slate-700">
                                síť: {np().mode}
                              </span>
                            </>
                          )}
                        </Show>
                      </div>
                      <p class="text-xs text-slate-500 mt-1">{entry()[1].description}</p>
                    </div>

                    <div class="text-xs font-mono text-slate-700 lg:text-right shrink-0">
                      <Show
                        when={entry()[1].strategy === 'council'}
                        fallback={<span>{(entry()[1].backends ?? []).join(' -> ')}</span>}
                      >
                        <div>členové: {(entry()[1].members ?? []).join(', ')}</div>
                        <div class="text-slate-500 mt-0.5">syntéza: {(entry()[1].synthesizer ?? []).join(' -> ')}</div>
                      </Show>
                    </div>
                  </div>

                  {/* IDEA-12: Adaptive EWMA ranking row */}
                  <Show when={adaptive().length > 0}>
                    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-500 bg-slate-50 px-3 py-1.5 rounded border border-slate-100">
                      <span class="font-sans font-medium text-slate-600">Adaptivní EWMA pořadí:</span>
                      <For each={adaptive()} keyed={(sc) => sc.agentId}>
                        {(sc, idx) => (
                          <span class="tabular-nums">
                            {idx() + 1}. <strong class="text-slate-800">{sc().agentId}</strong> ({Math.round(sc().score * 100)} b · {Math.round(sc().ewmaSuccessRate * 100)} % ok{sc().medianTtftMs != null ? ` · ${sc().medianTtftMs}ms` : ''})
                          </span>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </section>

      {/* IDEA-07 & IDEA-19: Routing Policy DSL & Sandbox Network Quarantine */}
      <section class="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div class="pb-4 border-b border-slate-100">
          <h2 class="text-base font-semibold text-slate-900">
            Routing Policy DSL &amp; Síťová karanténa ({props.data.routingPolicies.length})
          </h2>
          <p class="text-xs text-slate-500 mt-0.5">
            Deklarativní pravidla (glob cesty souborů + regex promptu) určují roli, izolaci, Test &amp; Lint Gate a síťovou politiku OS sandboxu
          </p>
        </div>

        {/* Live Policy Evaluator */}
        <form onSubmit={handleEvaluatePolicy} class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div class="lg:col-span-5">
            <label for="pol-test-prompt" class="block text-xs font-medium text-slate-700 mb-1">
              Testovací zadání
            </label>
            <input
              id="pol-test-prompt"
              type="text"
              value={policyTestPrompt()}
              onInput={(e) => setPolicyTestPrompt(e.currentTarget.value)}
              class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
            />
          </div>
          <div class="lg:col-span-5">
            <label for="pol-test-files" class="block text-xs font-medium text-slate-700 mb-1">
              Cílové soubory (glob test)
            </label>
            <input
              id="pol-test-files"
              type="text"
              value={policyTestFiles()}
              onInput={(e) => setPolicyTestFiles(e.currentTarget.value)}
              class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
            />
          </div>
          <div class="lg:col-span-2">
            <button
              type="submit"
              disabled={policyBusy()}
              class="w-full h-9 px-3 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md cursor-pointer"
            >
              Vyhodnotit DSL
            </button>
          </div>
        </form>

        <Show when={policyDecision()}>
          {(dec) => (
            <div class="p-3 text-xs bg-blue-50/70 border border-blue-200 rounded-md text-blue-950 font-mono space-y-1">
              <div>
                Shoda: <strong>{dec().matchedRuleName ?? 'výchozí pravidlo'}</strong> · role={dec().effectiveRole} · isolate={String(dec().isolate)} · gate={String(dec().runGate)} · síť={dec().networkPolicy.mode}
              </div>
              <div class="font-sans text-blue-900">{dec().reasons.join(' ')}</div>
            </div>
          )}
        </Show>

        <div class="overflow-x-auto border border-slate-200 rounded-md">
          <table class="w-full text-left border-collapse text-xs">
            <thead>
              <tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                <th class="py-2 px-3">Priorita / Název</th>
                <th class="py-2 px-3">Glob &amp; Pattern</th>
                <th class="py-2 px-3">Cílová role &amp; Brány</th>
                <th class="py-2 px-3">Síťová karanténa</th>
                <th class="py-2 px-3 text-right">Akce</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <For each={props.data.routingPolicies} keyed={(p) => p.id}>
                {(rule) => (
                  <tr class="hover:bg-slate-50">
                    <td class="py-2 px-3">
                      <div class="font-medium text-slate-900">
                        <span class="font-mono text-slate-500 mr-1.5">P{rule().priority}</span>
                        {rule().name}
                      </div>
                      <div class="text-[11px] text-slate-500">{rule().reason}</div>
                    </td>
                    <td class="py-2 px-3 font-mono text-[11px] text-slate-700">
                      <div>{rule().fileGlobs.join(', ') || '*'}</div>
                      <Show when={rule().promptPattern}>
                        <div class="text-slate-400">/{rule().promptPattern}/i</div>
                      </Show>
                    </td>
                    <td class="py-2 px-3 font-mono text-slate-700">
                      {rule().targetRole ?? '-'} · {rule().isolate ? 'worktree' : 'direct'} · {rule().runGate ? 'gate' : 'no-gate'}
                    </td>
                    <td class="py-2 px-3 font-mono text-slate-800">
                      {rule().networkPolicy?.mode ?? 'default'}
                    </td>
                    <td class="py-2 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => void handleDeletePolicy(rule().id)}
                        class="text-red-700 hover:underline font-medium cursor-pointer"
                      >
                        Smazat
                      </button>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>

        {/* Add Custom Policy Rule */}
        <form onSubmit={handleSavePolicy} class="pt-2 border-t border-slate-100 grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end text-xs">
          <div class="md:col-span-3">
            <label for="new-rule-name" class="block font-medium text-slate-700 mb-1">Nové pravidlo</label>
            <input
              id="new-rule-name"
              type="text"
              value={newRuleName()}
              onInput={(e) => setNewRuleName(e.currentTarget.value)}
              placeholder="Např.: SQL migrace"
              class="w-full h-8 px-2.5 bg-white border border-slate-300 rounded-md"
            />
          </div>
          <div class="md:col-span-2">
            <label for="new-rule-globs" class="block font-medium text-slate-700 mb-1">Glob cesta</label>
            <input
              id="new-rule-globs"
              type="text"
              value={newRuleGlobs()}
              onInput={(e) => setNewRuleGlobs(e.currentTarget.value)}
              class="w-full h-8 px-2.5 font-mono bg-white border border-slate-300 rounded-md"
            />
          </div>
          <div class="md:col-span-2">
            <label for="new-rule-role" class="block font-medium text-slate-700 mb-1">Role</label>
            <select
              id="new-rule-role"
              value={newRuleRole()}
              onChange={(e) => setNewRuleRole(e.currentTarget.value)}
              class="w-full h-8 px-2 bg-white border border-slate-300 rounded-md"
            >
              <option value="implementer">implementer</option>
              <option value="architect">architect</option>
              <option value="scout">scout</option>
              <option value="reviewer">reviewer</option>
            </select>
          </div>
          <div class="md:col-span-2">
            <label for="new-rule-net" class="block font-medium text-slate-700 mb-1">Síť</label>
            <select
              id="new-rule-net"
              value={newRuleNet()}
              onChange={(e) => setNewRuleNet(e.currentTarget.value as NetworkPolicyMode)}
              class="w-full h-8 px-2 font-mono bg-white border border-slate-300 rounded-md"
            >
              <option value="deny-all">deny-all</option>
              <option value="localhost-only">localhost-only</option>
              <option value="allowlist">allowlist</option>
              <option value="unrestricted">unrestricted</option>
            </select>
          </div>
          <div class="md:col-span-2">
            <label for="new-rule-reason" class="block font-medium text-slate-700 mb-1">Odůvodnění</label>
            <input
              id="new-rule-reason"
              type="text"
              value={newRuleReason()}
              onInput={(e) => setNewRuleReason(e.currentTarget.value)}
              placeholder="Proč platí pravidlo..."
              class="w-full h-8 px-2.5 bg-white border border-slate-300 rounded-md"
            />
          </div>
          <div class="md:col-span-1">
            <button
              type="submit"
              disabled={policyBusy() || !newRuleName().trim() || !newRuleReason().trim()}
              class="w-full h-8 px-2 font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md cursor-pointer"
            >
              Přidat
            </button>
          </div>
        </form>
      </section>

      {/* IDEA-25: Shadow A/B Benchmark Runner */}
      <section class="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div class="pb-4 border-b border-slate-100">
          <h2 class="text-base font-semibold text-slate-900">
            Shadow A/B Benchmark mezi agenty a harnessy ({props.data.benchmarks.length})
          </h2>
          <p class="text-xs text-slate-500 mt-0.5">
            Paralelní porovnání dvou agentů na stejném zadání (TTFT, délka běhu, odhad ceny, diff a verifikační brána)
          </p>
        </div>

        <form onSubmit={handleRunBenchmark} class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end text-xs">
          <div class="lg:col-span-5">
            <label for="bench-prompt" class="block font-medium text-slate-700 mb-1">Zadání pro A/B porovnání</label>
            <input
              id="bench-prompt"
              type="text"
              value={benchPrompt()}
              onInput={(e) => setBenchPrompt(e.currentTarget.value)}
              class="w-full h-9 px-3 bg-white border border-slate-300 rounded-md text-slate-900"
            />
          </div>
          <div class="lg:col-span-2">
            <label for="bench-a" class="block font-medium text-slate-700 mb-1">Větev A</label>
            <select
              id="bench-a"
              value={benchAgentA()}
              onChange={(e) => setBenchAgentA(e.currentTarget.value)}
              class="w-full h-9 px-2 font-mono bg-white border border-slate-300 rounded-md"
            >
              <For each={props.data.backends} keyed={(a) => a.id}>
                {(a) => <option value={a().id} selected={benchAgentA() === a().id}>{a().id}</option>}
              </For>
            </select>
          </div>
          <div class="lg:col-span-2">
            <label for="bench-b" class="block font-medium text-slate-700 mb-1">Větev B</label>
            <select
              id="bench-b"
              value={benchAgentB()}
              onChange={(e) => setBenchAgentB(e.currentTarget.value)}
              class="w-full h-9 px-2 font-mono bg-white border border-slate-300 rounded-md"
            >
              <For each={props.data.backends} keyed={(a) => a.id}>
                {(a) => <option value={a().id} selected={benchAgentB() === a().id}>{a().id}</option>}
              </For>
            </select>
          </div>
          <div class="lg:col-span-1 flex items-center h-9">
            <label class="flex items-center gap-1.5 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={benchIsolate()}
                onChange={(e) => setBenchIsolate(e.currentTarget.checked)}
                class="h-4 w-4 rounded border-slate-300 text-blue-700"
              />
              <span>Worktree</span>
            </label>
          </div>
          <div class="lg:col-span-2">
            <button
              type="submit"
              disabled={benchBusy()}
              class="w-full h-9 px-3 font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md cursor-pointer"
            >
              {benchBusy() ? 'Porovnávám...' : 'Spustit A/B Shadow Run'}
            </button>
          </div>
        </form>

        <Show when={props.data.benchmarks.length > 0}>
          <div class="overflow-x-auto border border-slate-200 rounded-md">
            <table class="w-full text-left border-collapse text-xs">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                  <th class="py-2 px-3">Zadání</th>
                  <th class="py-2 px-3">Větev A</th>
                  <th class="py-2 px-3">Větev B</th>
                  <th class="py-2 px-3">Vítěz &amp; Zdůvodnění</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <For each={props.data.benchmarks} keyed={(b) => b.id}>
                  {(b) => (
                    <tr class="hover:bg-slate-50">
                      <td class="py-2.5 px-3 max-w-xs">
                        <div class="text-slate-900 font-medium truncate">{b().prompt}</div>
                        <div class="font-mono text-[11px] text-slate-400">{b().id}</div>
                      </td>
                      <td class="py-2.5 px-3 font-mono tabular-nums">
                        <div class={b().branchA.ok ? 'text-emerald-700 font-semibold' : 'text-red-700'}>
                          {b().branchA.agentId} ({b().branchA.ok ? 'OK' : 'FAIL'})
                        </div>
                        <div class="text-slate-500">
                          {b().branchA.durationMs}ms · ${b().branchA.estimatedCostUsd.toFixed(3)}
                        </div>
                      </td>
                      <td class="py-2.5 px-3 font-mono tabular-nums">
                        <div class={b().branchB.ok ? 'text-emerald-700 font-semibold' : 'text-red-700'}>
                          {b().branchB.agentId} ({b().branchB.ok ? 'OK' : 'FAIL'})
                        </div>
                        <div class="text-slate-500">
                          {b().branchB.durationMs}ms · ${b().branchB.estimatedCostUsd.toFixed(3)}
                        </div>
                      </td>
                      <td class="py-2.5 px-3">
                        <span class="font-mono font-semibold text-blue-800 mr-1.5">[{b().winner}]</span>
                        <span class="text-slate-700">{b().verdict}</span>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>

      {/* IDEA-23: Active Health Probe Results */}
      <Show when={probeResults().length > 0}>
        <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div class="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h2 class="text-base font-semibold text-slate-900">Výsledek aktivní zdravotní sondy</h2>
              <p class="text-xs text-slate-500 mt-0.5">
                Prověření CLI binárek, warm démonů, lokálního LLM (loopback) a zotavení HALF-OPEN breakerů
              </p>
            </div>
            <Show when={probeAt()}>
              {(ts) => <span class="text-xs font-mono text-slate-500 tabular-nums">{ts().slice(11, 19)} UTC</span>}
            </Show>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse text-xs">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                  <th class="py-2.5 px-4">Agent</th>
                  <th class="py-2.5 px-4">Typ sondy</th>
                  <th class="py-2.5 px-4">Stav</th>
                  <th class="py-2.5 px-4 text-right">Latence</th>
                  <th class="py-2.5 px-4">Detail</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <For each={probeResults()} keyed={(p) => p.agentId}>
                  {(item) => {
                    const tone = () =>
                      item().status === 'healthy'
                        ? 'text-emerald-700 font-medium'
                        : item().status === 'degraded'
                          ? 'text-amber-700 font-medium'
                          : 'text-slate-500';
                    return (
                      <tr class="hover:bg-slate-50">
                        <td class="py-2.5 px-4 font-mono font-medium text-slate-900">{item().agentId}</td>
                        <td class="py-2.5 px-4 font-mono text-slate-600">{item().kind}</td>
                        <td class={`py-2.5 px-4 ${tone()}`}>
                          {item().status === 'healthy'
                            ? 'Zdravý'
                            : item().status === 'degraded'
                              ? 'Omezený'
                              : 'Nedostupný (fallback)'}
                          <Show when={item().breakerRecovered}> · breaker zotaven</Show>
                        </td>
                        <td class="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                          {item().latencyMs} ms
                        </td>
                        <td class="py-2.5 px-4 text-slate-600">{item().detail}</td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
          </div>
        </section>
      </Show>

      {/* Agents, Quotas (with 85% Pre-Handoff) & Circuit Breakers Table */}
      <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-6 py-4 border-b border-slate-200">
          <h2 class="text-base font-semibold text-slate-900">Agenti, klouzavé kvóty (85 % pre-handoff) a circuit breakery</h2>
          <p class="text-xs text-slate-500 mt-0.5">
            Sdílený stav napříč procesy MCP, A2A a ACP v SQLite WAL databázi
          </p>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <th class="py-2.5 px-4">Agent</th>
                <th class="py-2.5 px-4">Harness / Vrstva</th>
                <th class="py-2.5 px-4">Kvóta &amp; Pre-Handoff</th>
                <th class="py-2.5 px-4">Circuit Breaker</th>
                <th class="py-2.5 px-4 text-right">Řízení breakeru</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 text-sm">
              <For each={props.data.backends} keyed={(a) => a.id}>
                {(agent) => {
                  const isOpen = () => agent().breaker.status === 'open';
                  const quotaText = () =>
                    agent().quota
                      ? `${agent().quotaStatus.used}/${agent().quotaStatus.max} za ${agent().quotaStatus.windowMinutes}m`
                      : 'Bez limitu';
                  const costLabel = () => {
                    const cost = agent().estimatedCostPerCallUsd;
                    return cost ? `~$${cost.toFixed(2)}/volání` : 'Zdarma / lokální';
                  };
                  return (
                    <tr class="hover:bg-slate-50">
                      <td class="py-3 px-4">
                        <div class="font-mono text-xs font-semibold text-slate-900">{agent().id}</div>
                        <div class="text-xs text-slate-500 mt-0.5 max-w-xs truncate">{agent().description}</div>
                      </td>
                      <td class="py-3 px-4 text-xs">
                        <div class="font-mono text-slate-800">{agent().harness}</div>
                        <div class="text-slate-500">
                          {agent().layer} · {costLabel()}
                        </div>
                      </td>
                      <td class="py-3 px-4 font-mono text-xs tabular-nums">
                        <div
                          class={
                            agent().preHandoff.level === 'exhausted'
                              ? 'text-red-700 font-semibold'
                              : agent().preHandoff.level === 'pre-handoff'
                                ? 'text-amber-700 font-semibold'
                                : 'text-slate-700'
                          }
                        >
                          {quotaText()}
                        </div>
                        <Show when={agent().preHandoff.level !== 'nominal'}>
                          <div class="text-amber-700 mt-0.5">
                            {agent().preHandoff.level === 'exhausted'
                              ? 'Vyčerpáno -> fallback'
                              : 'Pre-handoff (>= 85 %)'}
                          </div>
                        </Show>
                      </td>
                      <td class="py-3 px-4 text-xs">
                        <div
                          class={
                            isOpen()
                              ? 'text-red-700 font-medium'
                              : agent().breaker.status === 'half-open'
                                ? 'text-amber-700 font-medium'
                                : 'text-emerald-700 font-medium'
                          }
                        >
                          {isOpen()
                            ? `OPEN (${agent().breaker.remainingSec}s)`
                            : agent().breaker.status === 'half-open'
                              ? 'HALF-OPEN'
                              : 'CLOSED (Zdravý)'}
                        </div>
                        <Show when={agent().breaker.lastError}>
                          <div class="text-slate-500 truncate max-w-xs mt-0.5">{agent().breaker.lastError}</div>
                        </Show>
                      </td>
                      <td class="py-3 px-4 text-right whitespace-nowrap">
                        <Show
                          when={isOpen() || agent().breaker.failures > 0}
                          fallback={
                            <button
                              type="button"
                              disabled={busyKey() === agent().id}
                              onClick={() => handleTrip(agent().id)}
                              class="px-3 py-1.5 text-xs font-medium text-amber-800 bg-white border border-amber-300 hover:bg-amber-50 rounded-md cursor-pointer"
                            >
                              Simulovat výpadek
                            </button>
                          }
                        >
                          <button
                            type="button"
                            disabled={busyKey() === agent().id}
                            onClick={() => handleReset(agent().id)}
                            class="px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-300 hover:bg-blue-50 rounded-md cursor-pointer"
                          >
                            Resetovat breaker
                          </button>
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>
      </section>

      {/* IDEA-10: FinOps Budgets & Automatic Free/Local Fallback */}
      <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-6 py-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 class="text-base font-semibold text-slate-900">FinOps rozpočtové stropy a alarmy na harness</h2>
            <p class="text-xs text-slate-500 mt-0.5">
              Při dosažení 80 % soft varování; při 100 % tvrdé přepnutí na bezplatnou (OpenRouter free) nebo lokální LLM vrstvu
            </p>
          </div>
          <form onSubmit={handleSaveBudget} class="flex flex-wrap items-center gap-2 text-xs">
            <label for="budget-harness" class="sr-only">Harness</label>
            <select
              id="budget-harness"
              value={editHarness()}
              onChange={(e) => selectBudgetForEdit(e.currentTarget.value as HarnessId)}
              class="h-8 px-2.5 font-mono bg-white border border-slate-300 rounded-md text-slate-800"
            >
              <For each={props.data.budgets} keyed={(b) => b.harness}>
                {(b) => (
                  <option value={b().harness} selected={editHarness() === b().harness}>
                    {b().harness}
                  </option>
                )}
              </For>
            </select>

            <label for="budget-daily" class="text-slate-500">Den ($)</label>
            <input
              id="budget-daily"
              type="number"
              step="0.25"
              min="0"
              value={editDaily()}
              onInput={(e) => setEditDaily(e.currentTarget.value)}
              class="w-20 h-8 px-2 font-mono bg-white border border-slate-300 rounded-md text-slate-900"
            />

            <label for="budget-weekly" class="text-slate-500">Týden ($)</label>
            <input
              id="budget-weekly"
              type="number"
              step="0.50"
              min="0"
              value={editWeekly()}
              onInput={(e) => setEditWeekly(e.currentTarget.value)}
              class="w-20 h-8 px-2 font-mono bg-white border border-slate-300 rounded-md text-slate-900"
            />

            <label class="flex items-center gap-1.5 text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={editHardFallback()}
                onChange={(e) => setEditHardFallback(e.currentTarget.checked)}
                class="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
              />
              <span>Auto-fallback na free/local</span>
            </label>

            <button
              type="submit"
              disabled={budgetSaving()}
              class="h-8 px-3 font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md cursor-pointer"
            >
              Uložit strop
            </button>
          </form>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse text-xs">
            <thead>
              <tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
                <th class="py-2.5 px-4">Harness</th>
                <th class="py-2.5 px-4 text-right">Denní čerpání</th>
                <th class="py-2.5 px-4 text-right">Týdenní čerpání</th>
                <th class="py-2.5 px-4">Tvrdý fallback</th>
                <th class="py-2.5 px-4 text-right">Stav alarmu</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 font-mono tabular-nums">
              <For each={props.data.budgets} keyed={(b) => b.harness}>
                {(b) => {
                  const alarmTone = () =>
                    b().alarmState === 'hard-cap'
                      ? 'text-red-700 font-semibold'
                      : b().alarmState === 'soft-warning'
                        ? 'text-amber-700 font-semibold'
                        : 'text-emerald-700';
                  const alarmLabel = () =>
                    b().alarmState === 'hard-cap'
                      ? 'TVRDÝ STROP (100 %)'
                      : b().alarmState === 'soft-warning'
                        ? 'Soft varování (>= 80 %)'
                        : 'V normě';
                  return (
                    <tr class="hover:bg-slate-50">
                      <td class="py-2.5 px-4 font-semibold text-slate-900">{b().harness}</td>
                      <td class="py-2.5 px-4 text-right text-slate-700">
                        ${b().dailySpentUsd.toFixed(2)} / ${b().dailyLimitUsd.toFixed(2)} ({b().dailyCalls} volání)
                      </td>
                      <td class="py-2.5 px-4 text-right text-slate-700">
                        ${b().weeklySpentUsd.toFixed(2)} / ${b().weeklyLimitUsd.toFixed(2)}
                      </td>
                      <td class="py-2.5 px-4 font-sans text-slate-600">
                        {b().hardFallbackToFree ? 'Přepnout na free / local-llm' : 'Jen upozornit'}
                      </td>
                      <td class={`py-2.5 px-4 text-right font-sans ${alarmTone()}`}>{alarmLabel()}</td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>
      </section>

      {/* 24h Telemetry Table */}
      <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-6 py-4 border-b border-slate-200">
          <h2 class="text-base font-semibold text-slate-900">Telemetrie volání (posledních 24 h)</h2>
        </div>
        <Show
          when={props.data.telemetry.length > 0}
          fallback={<div class="p-6 text-sm text-slate-500">Zatím nebyla zaznamenána žádná volání.</div>}
        >
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th class="py-2.5 px-4">Agent</th>
                  <th class="py-2.5 px-4">Model</th>
                  <th class="py-2.5 px-4 text-right">Úspěšnost</th>
                  <th class="py-2.5 px-4 text-right">Průměrný TTFT</th>
                  <th class="py-2.5 px-4 text-right">Průměrná doba</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 text-xs font-mono tabular-nums">
                <For each={props.data.telemetry} keyed={(r) => `${r.agent_id}:${r.model}`}>
                  {(row) => {
                    const rate = () => (row().total > 0 ? Math.round((row().ok_count / row().total) * 100) : 0);
                    return (
                      <tr class="hover:bg-slate-50">
                        <td class="py-2.5 px-4 text-slate-900 font-medium">{row().agent_id}</td>
                        <td class="py-2.5 px-4 text-slate-600">{row().model}</td>
                        <td class="py-2.5 px-4 text-right text-slate-800">
                          {row().ok_count}/{row().total} ({rate()} %)
                        </td>
                        <td class="py-2.5 px-4 text-right text-slate-600">
                          {row().avg_ttft_ms != null ? `${row().avg_ttft_ms} ms` : '-'}
                        </td>
                        <td class="py-2.5 px-4 text-right text-slate-600">{row().avg_dur_ms} ms</td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>

      <SandboxConfigPanel
        config={props.data.sandboxConfig}
        probes={props.data.sandboxProbes}
        onRefresh={props.onRefresh}
      />

      <FederationPanel peers={props.data.federationPeers} onRefresh={props.onRefresh} />
    </div>
  );
}
