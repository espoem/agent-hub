/** Guard ledger tables (user_version 4). */
export const GUARD_LEDGER_V4_DDL = `
  CREATE TABLE IF NOT EXISTS guard_events (
    id TEXT PRIMARY KEY CHECK (length(id) = 26 AND id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
    ts INTEGER NOT NULL CHECK (ts >= 0),
    harness TEXT NOT NULL CHECK (length(harness) BETWEEN 1 AND 40),
    ring TEXT NOT NULL CHECK (ring IN ('pre_tool', 'post_edit', 'turn_stop')),
    check_id TEXT NOT NULL CHECK (
      (check_id GLOB 'guard.[a-z]*' OR check_id GLOB 'verify.[a-z]*' OR check_id GLOB 'format.[a-z]*' OR check_id GLOB 'stop.[a-z]*')
      AND check_id NOT GLOB '*[^a-z0-9.-]*'
    ),
    outcome TEXT NOT NULL CHECK (outcome IN ('blocked', 'escalated', 'observed', 'error', 'passed', 'failed')),
    latency_ms REAL NOT NULL CHECK (latency_ms >= 0),
    summary TEXT NOT NULL CHECK (length(summary) <= 300),
    session_id TEXT,
    repo TEXT CHECK (repo IS NULL OR repo GLOB '~*' OR repo GLOB '/*'),
    error_sig TEXT CHECK (error_sig IS NULL OR (length(error_sig) = 16 AND error_sig NOT GLOB '*[^0-9a-f]*')),
    schema_v INTEGER NOT NULL CHECK (schema_v IN (1, 2)),
    source_file TEXT NOT NULL,
    ingested_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_guard_events_ts ON guard_events(ts);
  CREATE INDEX IF NOT EXISTS idx_guard_events_harness_ts ON guard_events(harness, ts);
  CREATE INDEX IF NOT EXISTS idx_guard_events_check_ts ON guard_events(check_id, ts);
  CREATE INDEX IF NOT EXISTS idx_guard_events_error_sig ON guard_events(error_sig) WHERE error_sig IS NOT NULL;

  CREATE TABLE IF NOT EXISTS guard_ledger_cursors (
    file TEXT PRIMARY KEY,
    identity TEXT NOT NULL,
    offset INTEGER NOT NULL CHECK (offset >= 0),
    size INTEGER NOT NULL CHECK (size >= offset),
    invalid_lines INTEGER NOT NULL DEFAULT 0 CHECK (invalid_lines >= 0),
    unsupported_lines INTEGER NOT NULL DEFAULT 0 CHECK (unsupported_lines >= 0),
    resets INTEGER NOT NULL DEFAULT 0 CHECK (resets >= 0),
    updated_at INTEGER NOT NULL
  ) STRICT;
`;

/** The tables of version 2 and older. */
export const BASE_DDL = `
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS breakers (
        key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        trips INTEGER NOT NULL DEFAULT 0,
        open_until INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT,
        role TEXT,
        strategy TEXT,
        agent_id TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL,
        ttft_ms INTEGER,
        duration_ms INTEGER NOT NULL,
        hops INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_telemetry_agent_time ON telemetry(agent_id, created_at);

      CREATE TABLE IF NOT EXISTS sessions (
        context_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        native_session_id TEXT,
        last_harness TEXT,
        history_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (context_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        state TEXT NOT NULL,
        role TEXT,
        source_harness TEXT NOT NULL DEFAULT 'ui',
        handled_by TEXT,
        output_text TEXT NOT NULL DEFAULT '',
        diff_text TEXT NOT NULL DEFAULT '',
        status_text TEXT NOT NULL DEFAULT '',
        pending_json TEXT,
        history_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_context_state ON tasks(context_id, state);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        task_id TEXT,
        context_id TEXT,
        harness TEXT NOT NULL,
        agent_id TEXT,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        message TEXT NOT NULL,
        duration_ms INTEGER,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        prev_hash TEXT NOT NULL DEFAULT '',
        event_hash TEXT NOT NULL DEFAULT '',
        dlp_redactions INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_events_time ON events(id DESC);
      CREATE INDEX IF NOT EXISTS idx_events_context ON events(context_id);
      CREATE INDEX IF NOT EXISTS idx_events_harness ON events(harness);
      CREATE INDEX IF NOT EXISTS idx_events_type_agent ON events(event_type, agent_id, id);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'project',
        kind TEXT NOT NULL DEFAULT 'fact',
        context_id TEXT,
        source_harness TEXT NOT NULL,
        source_agent TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0.9,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_context ON memories(context_id);

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        from_harness TEXT NOT NULL,
        to_harness TEXT NOT NULL,
        reason TEXT NOT NULL,
        summary TEXT NOT NULL,
        memory_count INTEGER NOT NULL DEFAULT 0,
        recent_turns INTEGER NOT NULL DEFAULT 0,
        prompt_envelope TEXT NOT NULL,
        compacted INTEGER NOT NULL DEFAULT 0,
        saved_tokens_percent INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_handoffs_context ON handoffs(context_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS finops_budgets (
        harness TEXT PRIMARY KEY,
        daily_limit_usd REAL NOT NULL DEFAULT 5.0,
        weekly_limit_usd REAL NOT NULL DEFAULT 25.0,
        soft_warn_ratio REAL NOT NULL DEFAULT 0.8,
        hard_fallback_to_free INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scout_cache (
        cache_key TEXT PRIMARY KEY,
        repo_hash TEXT NOT NULL,
        prompt_norm TEXT NOT NULL,
        response_text TEXT NOT NULL,
        handled_by TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scout_cache_expires ON scout_cache(expires_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        title,
        content,
        tags,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        source_harness TEXT NOT NULL,
        event_cursor_id INTEGER NOT NULL DEFAULT 0,
        memory_snapshot_json TEXT NOT NULL DEFAULT '[]',
        git_patch TEXT NOT NULL DEFAULT '',
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        git_head TEXT,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_checkpoints_context ON checkpoints(context_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS routing_policies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        rule_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        cron_expr TEXT,
        git_hook TEXT,
        role TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        next_run_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'idle',
        last_output TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS benchmarks (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL,
        context_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_benchmarks_time ON benchmarks(created_at DESC);

      CREATE TABLE IF NOT EXISTS hub_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dag_runs (
        id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        context_id TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dag_runs_time ON dag_runs(created_at DESC);

      CREATE TABLE IF NOT EXISTS federation_peers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        roles_json TEXT NOT NULL DEFAULT '[]',
        auth_mode TEXT NOT NULL DEFAULT 'none',
        auth_env_var TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 12000,
        last_health_status TEXT NOT NULL DEFAULT 'unknown',
        last_latency_ms INTEGER,
        last_agent_card_name TEXT,
        last_checked_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_catalog_cache (
        runtime_id TEXT PRIMARY KEY,
        models_json TEXT NOT NULL,
        entries_json TEXT NOT NULL DEFAULT '[]',
        fetched_at TEXT NOT NULL,
        ttl_ms INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'cli'
      );
    `;

/** Triggers of one connection that count its own changes. They stay out of the database file. */
export const CHANGE_COUNTERS_DDL = `
      CREATE TEMP TABLE IF NOT EXISTS _ahub_mut_epoch (
        tbl TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO _ahub_mut_epoch (tbl, epoch) VALUES ('memories', 0), ('events_mut', 0), ('overview', 0);
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_mem_ins AFTER INSERT ON memories BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl IN ('memories', 'overview');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_mem_upd AFTER UPDATE ON memories BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl IN ('memories', 'overview');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_mem_del AFTER DELETE ON memories BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl IN ('memories', 'overview');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_evt_ins AFTER INSERT ON events BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_evt_upd AFTER UPDATE ON events BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl IN ('events_mut', 'overview');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_evt_del AFTER DELETE ON events BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl IN ('events_mut', 'overview');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_tasks_ins AFTER INSERT ON tasks BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_tasks_upd AFTER UPDATE ON tasks BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_tasks_del AFTER DELETE ON tasks BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_brk_ins AFTER INSERT ON breakers BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_brk_upd AFTER UPDATE ON breakers BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_brk_del AFTER DELETE ON breakers BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_tel_ins AFTER INSERT ON telemetry BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_han_ins AFTER INSERT ON handoffs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_chk_ins AFTER INSERT ON checkpoints BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_bud_ins AFTER INSERT ON finops_budgets BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_bud_upd AFTER UPDATE ON finops_budgets BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_pol_ins AFTER INSERT ON routing_policies BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_pol_upd AFTER UPDATE ON routing_policies BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_pol_del AFTER DELETE ON routing_policies BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_job_ins AFTER INSERT ON scheduled_jobs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_job_upd AFTER UPDATE ON scheduled_jobs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_job_del AFTER DELETE ON scheduled_jobs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_dag_ins AFTER INSERT ON dag_runs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_dag_upd AFTER UPDATE ON dag_runs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_fed_ins AFTER INSERT ON federation_peers BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_fed_upd AFTER UPDATE ON federation_peers BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_fed_del AFTER DELETE ON federation_peers BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_set_ins AFTER INSERT ON hub_settings BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_set_upd AFTER UPDATE ON hub_settings BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_wrun_ins AFTER INSERT ON worker_runs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS _ahub_trg_wrun_upd AFTER UPDATE ON worker_runs BEGIN
        UPDATE _ahub_mut_epoch SET epoch = epoch + 1 WHERE tbl = 'overview';
      END;
    `;

/** Worker runs, provenance ledger and review rounds (user_version 3). */
export const COORDINATOR_CONTEXT_V3_DDL = `
        CREATE TABLE IF NOT EXISTS worker_runs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          dag_run_id TEXT,
          parent_run_id TEXT,
          context_id TEXT NOT NULL,
          role TEXT,
          agent_id TEXT NOT NULL,
          route TEXT NOT NULL DEFAULT 'ephemeral',
          context_mode TEXT NOT NULL DEFAULT 'minimal_handoff',
          depth INTEGER NOT NULL DEFAULT 0,
          hop INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          prompt TEXT NOT NULL DEFAULT '',
          stdout TEXT NOT NULL DEFAULT '',
          stderr TEXT NOT NULL DEFAULT '',
          stdout_truncated INTEGER NOT NULL DEFAULT 0,
          stderr_truncated INTEGER NOT NULL DEFAULT 0,
          dlp_redactions INTEGER NOT NULL DEFAULT 0,
          tool_summaries_json TEXT NOT NULL DEFAULT '[]',
          exit_code INTEGER,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          artifact_paths_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_worker_runs_dag ON worker_runs(dag_run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_worker_runs_context ON worker_runs(context_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_worker_runs_parent ON worker_runs(parent_run_id);

        CREATE TABLE IF NOT EXISTS provenance_ledger (
          id TEXT PRIMARY KEY,
          worker_run_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          dag_run_id TEXT,
          artifact_ref TEXT,
          model TEXT NOT NULL,
          family TEXT NOT NULL,
          tier TEXT NOT NULL,
          effort TEXT NOT NULL,
          runtime TEXT NOT NULL,
          harness TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          hop INTEGER NOT NULL DEFAULT 0,
          fallback_chain_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_provenance_run ON provenance_ledger(worker_run_id);
        CREATE INDEX IF NOT EXISTS idx_provenance_task ON provenance_ledger(task_id);
        CREATE INDEX IF NOT EXISTS idx_provenance_dag ON provenance_ledger(dag_run_id);

        CREATE TABLE IF NOT EXISTS review_rounds (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          dag_run_id TEXT,
          round_index INTEGER NOT NULL,
          pattern TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_progress',
          anonymization_map_json TEXT NOT NULL DEFAULT '{}',
          juror_scores_json TEXT NOT NULL DEFAULT '[]',
          evidence_json TEXT NOT NULL DEFAULT '[]',
          unresolved_disagreement INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_review_rounds_task ON review_rounds(task_id, round_index);
        CREATE INDEX IF NOT EXISTS idx_review_rounds_status ON review_rounds(status);
      `;
