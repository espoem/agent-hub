# Rada 5 agentů — Návrh rozhraní a User Stories pro implementaci kategorie S (13 funkcí)

Tento dokument shrnuje jednání **Rady 5 specializovaných agentů**, která posoudila návrhy uživatelského rozhraní (SolidJS 2.x), informační architekturu, bezpečnostní hranice a detailní **User Stories** pro kompletní zapracování všech **13 funkcí kategorie `S`** z `ROADMAP_30_IDEAS.md`.

## Složení Rady 5 agentů

| # | Agent v radě | Odpovědnost | Klíčové stanovisko |
| :-: | :--- | :--- | :--- |
| **1** | **Architekt systémů** (`Arch`) | Modularita jádra a datové toky | Oddělit 13 funkcí kategorie S do 3 čistých doménových modulů (`security.ts`, `finops.ts`, `sync.ts`) bez nafouknutí routeru. |
| **2** | **Produktový UX designér** (`UX`) | Informační architektura a přehlednost UI | Nepřidávat 13 nových záložek; zachovat 6 klidných sekcí a každou funkci umístit přesně do kontextu rozhodování uživatele. |
| **3** | **Bezpečnostní inženýr** (`Sec`) | DLP, kryptografie a SSRF/path ochrana | Automatická DLP redakce před každým SQLite zápisem, AES-256-GCM + `scrypt` pro `.ahub`, striktní loopback pro lokální LLM. |
| **4** | **DX & Harness integrátor** (`DX`) | Multi-harness workflow (`agy`, `claude`, `opencode`, `pi`, `copilot`) | Jednokroková synchronizace konfigurací i `AGENTS.md`/`CLAUDE.md` a sdílené MCP Prompty bez ručního kopírování. |
| **5** | **FinOps & Výkonnostní analytik** (`Fin`) | Kvóty, rozpočty, cache a OTLP | Prediktivní pre-handoff při 85 %, tvrdé rozpočtové stropy s přepnutím na free/lokální vrstvu a měřitelná úspora tokenů i ms. |

---

## Rozhodnutí o návrhu rozhraní (UI Konsenzus)

1. **`UX-01` — Kontextové začlenění 13 funkcí bez zahlcení navigace**
   - **Přehled a spuštění**: Výběr ze sdílených šablon **MCP Promptů (`IDEA-24`)**, ukazatel **Scout Cache HIT (`IDEA-21`)** a indikace prediktivního **85 % Pre-Handoff (`IDEA-01`)**.
   - **Agenti a fallbacky**: Sekce **Zdravotní sonda (`IDEA-23`)** pro CLI binárky, warm démony, lokální LLM (`IDEA-14`) a zotavení HALF-OPEN breakerů + tabulka **FinOps rozpočtových stropů (`IDEA-10`)** s editací denních/týdenních limitů a automatickým hard-fallbackem.
   - **Jednotný log**: Ovládání **SHA-256 Hash-Chain integrity (`IDEA-20`)** s verifikací řetězce jedním kliknutím, čítač **DLP redakcí (`IDEA-05`)** a **Export OTLP/JSON (`IDEA-11`)**.
   - **Paměť a handoff**: Přepínač **Sémantické komprese (`IDEA-06`)** s reálnou úsporou tokenů (%), živá DLP ochrana zápisu (`IDEA-05`) a export/import šifrovaného **`.ahub` balíčku (`IDEA-27`)**.
   - **Harnessy a MCP App**: **CLI Sync pro 6+ harnessů (`IDEA-08`)**, generátor projektových instrukcí **`AGENTS.md` / `CLAUDE.md` / `copilot-instructions.md` (`IDEA-16`)** a interaktivní **Knihovna MCP Promptů (`IDEA-24`)**.
   - **Roadmapa (30 nápadů)**: Označení všech 13 funkcí `S` jako **`Implementováno`** + pod-pohled s tímto přehledem Rady 5 agentů.

2. **`UX-02` — Bezpečnost bez rušivých vyskakovacích oken**
   - DLP filtr (`IDEA-05`) rediguje klíče automaticky na serveru před uložením, takže neblokuje běžící úlohy agentů a zároveň spolehlivě zabrání úniku tajemství.

3. **`UX-03` — Volitelná sémantická komprese s měřitelným přínosem**
   - Výchozí komprese při handoffu zkracuje kontextovou obálku o 40–70 % tokenů, přičemž vývojář může jedním zaškrtnutím přepnout na plnou nezkrácenou kapsli pro hluboký debugging.

4. **`UX-04` — Bezpečný dry-run náhled před zápisem souborů**
   - Jak synchronizace harness konfigurací (`IDEA-08`), tak synchronizace `AGENTS.md`/`CLAUDE.md` (`IDEA-16`) zobrazí nejprve stav (`create` / `update` / `unchanged`) a zapisují výhradně uvnitř repozitáře (path confinement).

---

## User Stories a akceptační kritéria

### `US-01` — Prediktivní pre-handoff a komprese při blížícím se limitu (`IDEA-01`, `IDEA-06`)
- **Jako** vývojář pracující v Claude Code / Antigravity / OpenCode **chci**, aby hub při dosažení 85 % klouzavé kvóty automaticky předpřipravil sémanticky komprimovanou handoff kapsli, **abych** plynule pokračoval na záložním harnessu bez výpadku a s nižší spotřebou tokenů.
- **Akceptace**: Zobrazení varování při ≥ 85 % kvóty, automatická událost `quota.pre_handoff`, komprimovaná kapsle s uvedením ušetřených tokenů (%).

### `US-02` — DLP ochrana tajemství a kryptografický audit (`IDEA-05`, `IDEA-20`)
- **Jako** tech lead **chci**, aby žádný API klíč, JWT ani privátní klíč nepronikl do logu či sdílené paměti a aby každý řádek auditního logu byl kryptograficky zřetězený (SHA-256).
- **Akceptace**: Automatická redakce tajemství (`[REDACTED:...]`) před uložením do SQLite, ověření celého hash-chain řetězce v UI/API/CLI s detekcí jakéhokoli zásahu.

### `US-03` — Rozpočtové stropy, zdravotní sonda a lokální offline LLM (`IDEA-10`, `IDEA-14`, `IDEA-23`)
- **Jako** inženýr **chci** nastavit denní/týdenní rozpočty na harness, jedním kliknutím otestovat dostupnost CLI, warm démonů i lokálního Ollama/LM Studio serveru a při překročení rozpočtu automaticky přepnout na bezplatnou nebo lokální offline vrstvu.
- **Akceptace**: Perzistentní SQLite rozpočty s 80 % soft varováním a 100 % hard fallbackem, aktivní zdravotní sonda v UI i CLI, loopback-only lokální OpenAI-kompatibilní agent `local-llm`.

### `US-04` — Jednokrokový sync 6+ harnessů, projektových instrukcí a MCP Promptů (`IDEA-08`, `IDEA-16`, `IDEA-24`)
- **Jako** vývojář používající více AI nástrojů nad jedním repozitářem **chci** synchronizovat MCP konfigurace i `AGENTS.md`/`CLAUDE.md`/`.github/copilot-instructions.md` ze sdílené paměti a spouštět týmové šablony promptů z MCP i UI.
- **Akceptace**: Náhled i bezpečný zápis konfigurací a instrukcí, 5+ registrovaných MCP Promptů (`prompts/list`, `prompts/get`) spustitelných přímo v přehledu.

### `US-05` — Sémantická Scout cache, OTLP export a šifrovaný `.ahub` přenos (`IDEA-11`, `IDEA-21`, `IDEA-27`)
- **Jako** platformní inženýr **chci** zrychlit opakované `scout` dotazy pod 10 ms přes cache vázanou na git tree hash, exportovat jednotný log jako OpenTelemetry OTLP/JSON a přenášet paměť mezi stroji v šifrovaném `.ahub` balíčku.
- **Akceptace**: Opakovaný dotaz role `scout` vrací `cacheHit: true`, validní OTLP `resourceSpans` export, šifrování/dešifrování `.ahub` pomocí AES-256-GCM + `scrypt` + SHA-256 integrity.
