# Provozní SRE Runbook — Agent Hub Coordinator

Tento runbook slouží operátorům a SRE inženýrům pro nasazení, monitoring, zálohování a řešení incidentů v **Agent Hub Coordinatoru (v2.0)**.

---

## 1. Požadavky na prostředí

| Komponenta | Minimální požadavek | Poznámka |
| :--- | :--- | :--- |
| **Node.js** | `>= 26.0.0` | Vyžaduje vestavěný `node:sqlite`, `process.loadEnvFile` a `node:test`. |
| **Git** | `>= 2.30` | Nutný pro izolované `git worktree` a hunk-level patch review. |
| **Sandbox (volitelné)** | `srt`, `msb` (Microsandbox), `docker`/`podman`, `bwrap` nebo macOS `sandbox-exec` | V režimu `auto` hub automaticky vybere první dostupný backend dle `autoPreference`. |
| **Lokální LLM (volitelné)** | Ollama / LM Studio (`http://127.0.0.1:11434/v1`) | Poslední offline fallback s nulovými náklady a 100% soukromím. |

### Klíčové proměnné prostředí (`.env`)

| Proměnná | Výchozí hodnota | Účel |
| :--- | :--- | :--- |
| `PORT` / `AGENT_HUB_PORT` | `3000` | Jednotný HTTP port pro Web UI, REST/SSE, `/mcp` a `/a2a` (stejný pro server i `--http`). |
| `AGENT_HUB_HOST` | `127.0.0.1` | Síťové rozhraní pro bind (lokálně loopback `127.0.0.1`; v kontejnerovém preview `0.0.0.0`). |
| `AGENT_HUB_HOME` | *(auto)* | Kořenová složka pro `config/agents.json`, SQLite DB a `daemon.lock` (jinak lokální repo nebo `~/.agent-hub`). |
| `AGENT_HUB_URL` | `http://127.0.0.1:3000` | Cílová adresa centrálního HTTP daemona pro tenké `--mcp`/`--acp` bridge procesy. |
| `APP_URL` | `http://localhost:3000` | Veřejná URL pro generování konfigurací harnessů (`agent-hub-http`) a Agent Card. |
| `AGENT_HUB_DB` | `<AGENT_HUB_HOME>/data/agent-hub.sqlite` | Cesta k SQLite WAL databázi. |
| `AGENT_HUB_TOKEN` | *(prázdné)* | Doporučeno pro produkci — vyžaduje `Authorization: Bearer <token>` na `/mcp`, `/a2a` a všech `/api/*` trasách (mimo lehký `/api/health`). |
| `OPENROUTER_API_KEY` | *(prázdné)* | API klíč pro ToS-safe vrstvu `openrouter-free`. |
| `AGENT_HUB_SELF` | *(prázdné)* | ID vlastního agenta pro vyloučení rekurzivní sebedelegace. |
| `AGENT_HUB_DEBUG` | `0` | Při `1` vypisuje podrobnou diagnostiku na `stderr`. |

---

## 2. Standardní provozní procedury

### Spuštění a build

```bash
# Vývojový běh (Express 5 + Vite middleware, singleton lockfile)
npm run dev

# Produkční build (frontend dist/ + zkompilovaný backend dist-server/server.mjs & cli.mjs)
npm run build
npm run start:prod

# Správa jednoho centrálního singleton daemona (globální bin `agent-hub` po `npm link`)
node dist-server/cli.mjs --start
node dist-server/cli.mjs --status
node dist-server/cli.mjs --stop

# Kontrola statické analýzy (0 chyb, 0 varování) a unit testy
npm run lint
npm test
```

### Rutinní zdravotní kontroly (Health & Integrity Checks)

```bash
# 1. Živost a singleton PID centrálního HTTP serveru
curl -sS http://localhost:3000/api/health
node dist-server/cli.mjs --status

# 2. Kompletní audit kryptografického SHA-256 hash-chainu logu
npm run hub -- --verify-chain

# 3. Aktivní zdravotní sonda CLI binárek, warm démonů a HALF-OPEN breakerů
npm run hub -- --health-probe

# 4. Přehled telemetrie a export OpenTelemetry (OTLP/JSON)
npm run hub -- --stats
npm run hub -- --export-otlp > /tmp/agent-hub-otlp.json

# 5. Kontrola souladu konfigurace s ToS jednotlivých harnessů
curl -sS http://localhost:3000/api/tos/audit
```

### Zálohování a obnova

```bash
# Online konzistentní záloha SQLite WAL bez zastavení serveru
sqlite3 data/agent-hub.sqlite ".backup data/backup-$(date +%F-%H%M).sqlite"

# Obnova ze zálohy (při zastaveném serveru)
cp data/backup-YYYY-MM-DD-HHMM.sqlite data/agent-hub.sqlite
rm -f data/agent-hub.sqlite-wal data/agent-hub.sqlite-shm

# Přenosná šifrovaná záloha paměti (.ahub, AES-256-GCM)
# -> Web UI: Paměť a handoff -> Export / Import .ahub balíčku
# nebo API: POST /api/memory/bundle/export { "passphrase": "...", "scope": "all" }
```

### Rotace `AGENT_HUB_TOKEN` (bez výpadku dat)
1. Vygeneruj nový náhodný 32B hex token: `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
2. Aktualizuj `AGENT_HUB_TOKEN` v `.env` (nebo v secret manageru).
3. Restartuj server (`SIGTERM` bezpečně ukončí `CronScheduler` i `warmPool`).
4. Spusť `npm run hub -- --sync-harnesses --write` a zkontroluj napojené A2A peery pomocí `POST /api/federation/peers/:id/probe`.

---

## 3. Incidentní Playbooky (`INC-01` až `INC-08`)

### INC-01 [P2] — Otevřený Circuit Breaker nebo 429 rate-limit bouře
- **Příznaky**: Úlohy přeskakují primárního agenta na zálohu; UI hlásí breaker `OPEN` nebo pre-handoff `>= 85 %`.
- **Diagnostika**: `npm run hub -- --stats`, kontrola `agents[].breaker` a posledních 429 událostí v Jednotném logu.
- **Řešení**:
  1. Nech pracovat automatický fallback + prediktivní handoff kapsli (kontext zůstává zachován).
  2. Po vypršení limitu u poskytovatele spusť `npm run hub -- --health-probe` nebo ručně resetuj breaker:
     ```bash
     npm run hub -- --reset-breaker claude-sub
     ```
- **Prevence**: Ponech `preHandoffThreshold: 0.85` a nakonfigurovaný lokální fallback (`local-llm`).

### INC-02 [P2] — Úkol zablokován ToS Compliance Guardem nebo 403 u Antigravity
- **Příznaky**: Chyba s kódem `unattended_cron_prohibited`, `git_hook_prohibited`, `same_harness_fanout_prohibited`, `unofficial_binary_or_proxy_prohibited` (Antigravity Clause 6) nebo (v režimu `strict-api-only`) `dag_fanout_prohibited` / `council_fanout_prohibited`.
- **Diagnostika**: `curl -sS http://localhost:3000/api/tos/audit` a `curl -sS http://localhost:3000/api/queue`.
- **Řešení**:
  1. Pro uživatelem spuštěnou koordinaci více oficiálních CLI harnessů (`race`, `council`, `dag`, `shadow-benchmark`) použij výchozí režim `cross-harness-official-cli` — každý vendor běží max 1× souběžně a souběžná sezení se řadí do FIFO fronty (`PUT /api/tos/mode`).
  2. Pro Google Antigravity používej výhradně neupravenou oficiální binárku `agy -p` bez OAuth shimů či raw model proxy; namísto `--agent` (~4× spotřeba 5h/týdenní kvóty od v1.5.17) preferuj instrukce v `AGENTS.md` / `SKILL.md` a zvaž nastavení `"useAiCredits": false` + vypnutí telemetrie u osobního účtu.
  3. Při HTTP 403 lockoutu u Antigravity nespouštěj retry ani `force=true` — dle aktualizované Clause 6 se případné pozastavení týká pouze přístupu k Antigravity/Gemini CLI (bez dopadu na Gmail/Drive/Photos); před případným odvoláním zkontroluj oprávnění na `myaccount.google.com/permissions`.
  4. V jedné roli neduplikuj dva agenty stejného předplatného; pro bezobslužný `cron` a `git-hook` používej API klíče nebo lokální vrstvy (`local-llm`, `openrouter-free`).
- **Prevence**: Po každé úpravě `config/agents.json` ověř `/api/tos/audit` (0 kritických nálezů).

### INC-03 [P1] — Selhání Sandbox backendu (`srt` / `microsandbox` / `docker` / `bwrap`)
- **Příznaky**: Izolovaný `coder` selže na chybějící binárce nebo zamítnutém odchozím spojení.
- **Diagnostika**:
  ```bash
  curl -sS -X POST http://localhost:3000/api/sandbox/probe
  ```
  V UI otevři **Agenti a fallbacky → Konfigurátor Sandboxu** a spusť **Náhled srt** / **Náhled microsandbox**.
- **Řešení**:
  1. Přepni `defaultMode` na `auto` se správným pořadím v `autoPreference`.
  2. Při legitimní potřebě přístupu na registr balíčků přidej konkrétní doménu do `srt.allowedDomains` místo přepínání na `none`.
- **Prevence**: Ověřuj dostupnost binárek (`which srt`, `which msb`, `which bwrap`) jako součást deploy pipeline.

### INC-04 [P1] — Narušený SHA-256 Hash-Chain nebo únik tajemství (DLP)
- **Příznaky**: `verify-chain` vrátí `valid: false` a `brokenAtSeq`, nebo prudce stoupne počet DLP redakcí.
- **Diagnostika**: `npm run hub -- --verify-chain` a kontrola práv k `data/agent-hub.sqlite`.
- **Řešení**:
  1. Okamžitě zálohuj `data/agent-hub.sqlite*` pro forenzní analýzu.
  2. Rotuj jakýkoli klíč, který se objevil v promptu (i když jej DLP zamaskoval před uložením do DB).
  3. Zkontroluj, zda do DB nezapisoval neautorizovaný skript mimo `server.ts`.
- **Prevence**: Práva `chmod 600 data/agent-hub.sqlite`, zapnutý `AGENT_HUB_TOKEN`, pravidelné zálohy.

### INC-05 [P2] — Zaplněný SQLite WAL soubor nebo pomalá odezva DB
- **Příznaky**: `data/agent-hub.sqlite-wal` roste nad desítky MB, `/api/overview` překračuje 500 ms.
- **Diagnostika**: `ls -lh data/` a kontrola běžících procesů (`ps aux | grep hub`).
- **Řešení**:
  ```bash
  sqlite3 data/agent-hub.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"
  npm run hub -- --detect-stale
  ```
- **Prevence**: Periodicky spouštěj `--detect-stale` a při velkém provozu čistit Scout cache (`DELETE /api/cache/scout`).

### INC-06 [P2] — Merge konflikty nebo osiřelé `git worktree` po pádu DAG vlny
- **Příznaky**: Inspektor hunků hlásí překryv souborů; `git worktree list` ukazuje nedoklizené adresáře po `SIGKILL`.
- **Diagnostika**: `git worktree list` a seznam `pendingApprovals` v `/api/overview`.
- **Řešení**:
  1. Vyřeš čekající patche v UI (selektivní hunky nebo zamítnutí staršího návrhu).
  2. Vyčisti osiřelé metadata git worktree: `git worktree prune`.
- **Prevence**: Ponech `abortOnFailure: true` u DAG běhů a ukončuj server čistě přes `SIGTERM`.

### INC-07 [P3] — Nedostupný federovaný A2A peer / chyba autentizace
- **Příznaky**: Sonda peeru vrací `unreachable` / HTTP 401; delegace padá do lokálního fallbacku.
- **Diagnostika**:
  - Ověř `curl -sS https://<peer>/.well-known/agent-card.json`.
  - Zkontroluj, že server zná proměnnou prostředí uvedenou v `authEnvVar` peeru.
- **Řešení**: Nastav/oprav env proměnnou v `.env`, restartuj server a znovu spusť sondu peeru. Do opravy ponech `fallbackToLocal: true`.
- **Prevence**: Používej výhradně HTTPS URL mimo localhost a pravidelně testuj peery sondou.

### INC-08 [P3] — Překročení FinOps rozpočtu nebo zaseknutý warm démon (`opencode serve`)
- **Příznaky**: FinOps hlásí tvrdý strop a vynucený fallback; `opencode` vrací chybu na portu `4096`.
- **Diagnostika**: `GET /api/finops/budgets` a stav `warmPool` v `/api/overview`.
- **Řešení**:
  1. V UI (**Agenti a fallbacky → FinOps rozpočty**) uprav denní/týdenní strop nebo ponech bezplatnou/lokální vrstvu.
  2. Pro zaseknutý warm démon proveď čistý restart serveru (případně ověř `lsof -i :4096`).
- **Prevence**: Nastav `softWarnRatio: 0.8` a zapni `hardFallbackToFree`.

---

## 4. Upgrade Checklist

1. Vytvoř online zálohu `data/agent-hub.sqlite`.
2. Stáhni novou verzi kódu a spusť `npm install`.
3. Ověř `npm run lint && npm test && npm run build`.
4. Zkontroluj `/api/tos/audit` a `/api/sandbox/probe` po restartu.
5. Ověř `npm run hub -- --verify-chain` (`valid: true`).

---

## 5. Upgrade a rollback (kanonická migrace v2)

Před převodem starších databázových záznamů (`coder`, `council`, `pi-agent`, `github-copilot`) vytvoří `HubStore` automaticky atomický snapshot databáze pomocí `VACUUM INTO` do souboru `data/agent-hub.sqlite.pre-canonical-<timestamp>-<id>.bak`.

### Postup bezpečného rollbacku na předchozí verzi

1. Zastav běžící daemon a bridge procesy:
   ```bash
   npm run hub -- --stop
   ```
2. Vrať kód (a případnou upravenou konfiguraci) na původní revizi, například:
   ```bash
   git revert <commit-sha>
   ```
3. Obnov databázi ze snapshotu před migrací a odstraň případné WAL soubory nové verze:
   ```bash
   rm -f data/agent-hub.sqlite-wal data/agent-hub.sqlite-shm
   cp data/agent-hub.sqlite.pre-canonical-<timestamp>-<id>.bak data/agent-hub.sqlite
   ```
4. Spusť daemon znovu a obnov Web UI / MCP / ACP klienty.

### Nesoulad `apiVersion`

Pokud klient nebo CLI bridge ohlásí nesoulad `apiVersion` oproti běžícímu daemonu, zastav starý daemon příkazem `npm run hub -- --stop` a spusť požadovanou operaci znovu (daemon se automaticky nastartuje v aktuální verzi).
