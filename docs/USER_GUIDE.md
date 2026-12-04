# Uživatelský návod — Agent Hub Coordinator

**Agent Hub Coordinator** sjednocuje více AI vývojářských nástrojů (`Claude Code`, `Google Antigravity`, `OpenCode`, `Pi Agent`, `GitHub Copilot`, `Zed ACP` a lokální `Ollama`/`LM Studio`) pod jeden společný koordinátor se sdílenou pamětí, automatickými fallbacky, sandbox izolací a bezpečnostním review diffů.

---

## 1. Rychlý start za 5 minut

### Krok 1: Instalace a konfigurace
Ujisti se, že máš **Node.js >= 26** a **Git**.

```bash
cp .env.example .env
npm install
```

V `.env` můžeš volitelně nastavit:
- `OPENROUTER_API_KEY` — pro bezplatné/rychlé modely v roli `scout` a `council`.
- `AGENT_HUB_TOKEN` — pokud chceš chránit lokální API, MCP a A2A Bearer tokenem.

### Krok 2: Spuštění jediného centrálního daemona
```bash
# Vývojový režim (UI + API + MCP + A2A na portu 3000)
npm run dev

# Nebo produkční build a globální instalace CLI (`agent-hub`)
npm run build && npm link
agent-hub --start
agent-hub --status
```
Otevři prohlížeč na adrese **`http://localhost:3000`**. Hub si atomicky zamkne `daemon.lock` (běží vždy nejvýše 1 centrální instance), inicializuje SQLite WAL databázi (`AGENT_HUB_HOME`, lokální repo nebo `~/.agent-hub/data/agent-hub.sqlite`) a připojí živý stream událostí.

### Krok 3: První úkol
1. V levém menu zůstaň na **Přehled a spuštění**.
2. Vyber roli:
   - **`scout`** — rychlý read-only průzkum repozitáře (s cache a hedged race).
   - **`architect`** — hlubší analýza a návrh změn s automatickým fallbackem.
   - **`coder`** — úpravy kódu v izolovaném `git worktree` + sandboxu s povinným ručním schválením.
   - **`council`** — paralelní oponentura více agentů se závěrečnou syntézou.
3. Napiš zadání a klikni na **Spustit úkol**. (Pokud ještě nemáš nainstalované externí CLI nástroje, hub bezpečně použije lokální simulátor nebo Ollamu.)

---

## 2. Přehled sekcí webového rozhraní

| Sekce v menu | Co v ní najdeš |
| :--- | :--- |
| **Přehled a spuštění** | Spuštění úkolů, knihovna prompt šablon, čekající schválení patchů (včetně selektivních hunků), **DAG orchestrátor** a plánovač Cron/Git Hook úloh. |
| **Agenti a fallbacky** | Živý stav agentů, kvót, circuit breakerů, adaptivní EWMA skóre, **Konfigurátor Sandboxu (`srt` / `microsandbox` / kontejnery)**, **A2A Federace**, FinOps rozpočty, Routing Policy DSL a Shadow A/B benchmark. |
| **Jednotný log** | Živý SSE proud všech událostí napříč harnessy, DLP statistiky redakce tajemství, ověření SHA-256 hash-chainu a OTLP export. |
| **Paměť a handoff** | Hybridní FTS5 + vektorové vyhledávání, životní cyklus (TTL / detekce zastaralých faktů), handoff kapsle, **Checkpoint & Replay** a šifrovaný `.ahub` export/import. |
| **Harnessy a MCP App** | Jednoklikový **CLI Sync** pro 6+ harnessů, synchronizace `AGENTS.md` / `CLAUDE.md`, náhled **MCP App** widgetu (pro Google Antigravity, Claude Code aj.), ToS Compliance audit a Plugin SDK. |
| **Roadmapa (30 nápadů)** | Kompletní přehled v1 roadmapy (30/30 hotovo), **Think Tank — Kolo 2 (30 produkčních nápadů)** a zápisy z jednání Rady 5 a Rady 7 agentů. |
| **Dokumentace a Runbook** | Interaktivní architektura s živými Mermaid diagramy, provozní SRE runbook a tento uživatelský návod přímo v aplikaci. |

---

## 3. Připojení tvých AI harnessů

### Automatická synchronizace (doporučeno)
V sekci **Harnessy a MCP App** klikni na **Synchronizovat konfigurace** nebo spusť:

```bash
npm run hub -- --sync-harnesses --write
```

Příkaz vygeneruje / bezpečně zaktualizuje konfigurace (pouze jednotný HTTP záznam **`agent-hub-http`** na `http://localhost:3000/mcp`; starší `agent-hub-stdio` / `agent-hub-local` klíče automaticky odmaže):
- **Claude Code** (`.mcp.json` -> `agent-hub-http`)
- **Google Antigravity** (`.agents/mcp_config.json` -> `agent-hub-http` + interaktivní **MCP App** widget `ui://agent-hub/diff-review`)
- **OpenCode**, **Pi Agent**, **GitHub Copilot (`.vscode/mcp.json`)** (vše výhradně `agent-hub-http`) a **Zed (ACP stdio bridge -> centrální HTTP daemon)**

### Jednotné instrukce projektu
Připnutá architektonická pravidla z paměti hubu snadno synchronizuješ do všech instrukčních souborů repozitáře:

```bash
npm run hub -- --sync-instructions --write
```

---

## 4. Konfigurace Sandboxu (`srt` a `microsandbox`)

V sekci **Agenti a fallbacky → Konfigurátor Sandboxu** můžeš plně řídit izolaci podprocesů:

1. **Výchozí režim (`defaultMode`)**:
   - `auto` — automaticky zvolí první dostupný backend podle seznamu `autoPreference`.
   - Konkrétní backend — vynutí `srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt` nebo `none`.
2. **Anthropic Sandbox Runtime (`srt`)**:
   - Nastav cestu k binárce (`srt`), povolené odchozí domény (`allowedDomains`, např. `registry.npmjs.org`, `github.com`), zakázané domény i chráněné cesty (`denyRead`: `~/.ssh`, `~/.aws`, `.env`).
   - Kliknutím na **Náhled srt** si předem zobrazíš přesný generovaný soubor `srt-settings.json` (za běhu se po ukončení agenta automaticky maže).
3. **Microsandbox (`msb` hardwarové microVM)**:
   - Nastav binárku (`msb`), kontejnerový obraz (`node:26-trixie-slim`), počet CPU, limit RAM v MB a pracovní adresář hosta (`/workspace`).
   - Kliknutím na **Náhled microsandbox** uvidíš přesný příkaz i vygenerovaný `Sandboxfile` (YAML).
4. **Živá sonda (`Ověřit binárky`)**:
   - Okamžitě ověří, které sandbox runtime jsou v tvém systému nainstalovány a připraveny.

---

## 5. Bezpečná práce s kódem (Worktree, Gate a Hunk Review)

1. Spusť úkol v roli **`coder`** (nebo zaškrtni izolaci + schválení).
2. Agent upravuje soubory výhradně ve vlastní dočasné `git worktree` větvi.
3. Hub automaticky spustí **Test & Lint Gate** a zkontroluje případné kolize s jinými čekajícími úkoly.
4. Úkol přejde do stavu **`INPUT_REQUIRED`**:
   - Ve Web UI nebo přímo v chatu přes **MCP App widget** si prohlédneš diff rozdělený po huncích.
   - Můžeš zaškrtnout jen vybrané hunky a kliknout na **Schválit**, poslat agentovi zpětnou vazbu (**Revidovat**), nebo návrh zahodit (**Zamítnout**).

---

## 6. Hierarchický DAG orchestrátor a A2A Federace

### Rozklad velkých úkolů do vln (DAG)
1. V sekci **Přehled a spuštění** otevři panel **DAG orchestrátor**.
2. Zadej cíl a klikni na **Ověřit vlny** — plánovač (Kahnův algoritmus) rozloží uzly do sekvenčních a paralelních vln a odmítne graf s cyklem.
3. Ponech zapnutý **`abortOnFailure`** (při selhání vlny se automaticky uklidí dočasné worktree) a klikni na **Spustit DAG**.

### Delegace na vzdálený hub (A2A Federace)
1. V sekci **Agenti a fallbacky → A2A Federace** přidej vzdálený hub (HTTPS URL; HTTP je povoleno jen pro lokální `localhost`/`127.0.0.1`).
2. Pro autentizaci zadej pouze **název proměnné prostředí** (např. `REMOTE_HUB_TOKEN`), nikoli samotný token — hub jej čte výhradně na serveru.
3. Klikni na **Sonda A2A** pro ověření `/.well-known/agent-card.json` a potom můžeš otestovat delegaci (při výpadku vzdáleného stroje proběhne automatický lokální fallback).

---

## 7. Přenos paměti mezi stroji a Checkpoint & Replay

- **Checkpoint & Replay**: V sekci **Paměť a handoff** vytvoř neměnný checkpoint rozdělaného vlákna (ukotví kurzor logu, paměti i git HEAD) a jedním klikem jej přehraj do jiného harnessu.
- **Šifrovaný `.ahub` balíček**: Pro přenos paměti mezi pracovním a domácím strojem bez cloudu zadej heslo (min. 6 znaků), exportuj `.ahub` (AES-256-GCM + SHA-256 integrita) a na druhém stroji jej naimportuj.

---

## 8. Přehled užitečných CLI příkazů

| Příkaz | Popis |
| :--- | :--- |
| `agent-hub --start` / `--status` / `--stop` | Spustí, zkontroluje nebo čistě zastaví jediný centrální singleton HTTP daemon (port `3000`). |
| `agent-hub --mcp` (`npm run hub -- --mcp`) | Tenký `stdio` bridge přeposílající JSON-RPC do jediného centrálního HTTP daemona (automaticky jej nastartuje, sdílí jednu FIFO frontu). |
| `agent-hub --http --port 3000` | Spustí samostatný MCP + A2A HTTP server bez UI (chráněný stejným singleton lockfilem). |
| `agent-hub --acp` | Tenký ACP JSON-RPC bridge pro Zed/JetBrains napojený na centrální HTTP daemon. |
| `npm run hub -- --stats` | Vypíše souhrn telemetrie, breakerů a kvót. |
| `npm run hub -- --sync-harnesses --write` | Vygeneruje konfigurace pro všechny podporované harnessy. |
| `npm run hub -- --sync-instructions --write` | Synchronizuje `AGENTS.md`, `CLAUDE.md` a `.github/copilot-instructions.md`. |
| `npm run hub -- --verify-chain` | Ověří kryptografický SHA-256 řetězec jednotného logu. |
| `npm run hub -- --health-probe` | Spustí aktivní zdravotní sondu všech agentů a warm démonů. |
| `npm run hub -- --detect-stale` | Vyhodnotí TTL a zastaralost paměťových záznamů vůči gitu. |
| `npm run hub -- --reset-breaker all` | Resetuje všechny otevřené circuit breakery. |
| `npm run hub -- --list-plugins` | Vypíše načtené pluginy ze složky `./plugins/`. |
