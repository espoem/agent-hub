import {
	generateCapabilityKeyPair,
	hashCapabilityToken,
	randomCapabilityId,
	signCapabilityToken,
	verifyCapabilityToken,
} from './capabilityTokens';
import type { ExecutionRoute, NestingDecisionInfo, NestingDecisionReason } from './types';

export const MAX_NESTING_DEPTH = 5;
export const DEFAULT_MAX_NESTED_RUNS_PER_TASK = 32;
export const DEFAULT_LEASE_TTL_MS = 30 * 60_000;

/**
 * MCP tools permitted when authenticating with a scoped worker Nesting Lease.
 * Admin/human-review tools (`review_patch`, `review_queue`, `config_read`, etc.) are excluded.
 */
export const NESTING_SCOPED_MCP_TOOLS: ReadonlySet<string> = new Set([
	'coordinate',
	'delegate_role',
	'dag_execute',
	'task_list',
	'task_inspect',
	'memory_query',
	'memory_write',
]);

export type NestingDecision =
	| {
			allowed: true;
			reason: 'allowed';
			nextDepth: number;
			childGetsLease: boolean;
			info: NestingDecisionInfo;
	  }
	| {
			allowed: false;
			reason: Exclude<NestingDecisionReason, 'allowed'>;
			childGetsLease: false;
			errorCode: 'nesting_denied';
			message: string;
			info: NestingDecisionInfo;
	  };

export interface AssertCanNestInput {
	depth: number;
	maxDepth?: number;
	roleType: string | null | undefined;
	route: ExecutionRoute;
	readOnly: boolean;
	activeDescendants?: number;
	maxNestedRunsPerTask?: number;
}

function buildDecisionInfo(
	allowed: boolean,
	reason: NestingDecisionReason,
	input: AssertCanNestInput,
	maxDepth: number,
	maxNestedRunsPerTask: number,
): NestingDecisionInfo {
	return {
		allowed,
		reason,
		depth: input.depth,
		maxDepth,
		roleType: input.roleType ?? null,
		route: input.route,
		readOnly: input.readOnly,
		...(input.activeDescendants !== undefined
			? { activeDescendants: input.activeDescendants }
			: {}),
		maxNestedRunsPerTask,
	};
}

function denyNesting(
	reason: Exclude<NestingDecisionReason, 'allowed'>,
	message: string,
	input: AssertCanNestInput,
	maxDepth: number,
	maxNestedRunsPerTask: number,
): NestingDecision {
	return {
		allowed: false,
		reason,
		childGetsLease: false,
		errorCode: 'nesting_denied',
		message,
		info: buildDecisionInfo(false, reason, input, maxDepth, maxNestedRunsPerTask),
	};
}

/**
 * Pure capability-based guard determining whether a worker at `depth` can spawn nested delegations.
 * Only non-readOnly `orchestrator` roles running on the `durable` route below `maxDepth` (default 5)
 * and under the root task tree fan-out cap (default 32) may nest.
 */
export function assertCanNest(input: AssertCanNestInput): NestingDecision {
	const maxDepth = input.maxDepth ?? MAX_NESTING_DEPTH;
	const maxNested = input.maxNestedRunsPerTask ?? DEFAULT_MAX_NESTED_RUNS_PER_TASK;

	if (!Number.isInteger(input.depth) || input.depth < 0 || input.depth >= maxDepth) {
		return denyNesting(
			'denied_depth_limit',
			`Nesting denied: depth ${input.depth} reached or exceeded maxDepth ${maxDepth}.`,
			input,
			maxDepth,
			maxNested,
		);
	}
	if (input.readOnly) {
		return denyNesting(
			'denied_read_only',
			'Nesting denied: read_only roles cannot delegate child workers.',
			input,
			maxDepth,
			maxNested,
		);
	}
	if (input.roleType !== 'orchestrator') {
		return denyNesting(
			'denied_role_type',
			`Nesting denied: role_type "${input.roleType ?? 'unknown'}" is not orchestrator.`,
			input,
			maxDepth,
			maxNested,
		);
	}
	if (input.route !== 'durable') {
		return denyNesting(
			'denied_route',
			`Nesting denied: route "${input.route}" must be "durable" for recursive delegation.`,
			input,
			maxDepth,
			maxNested,
		);
	}
	if (input.activeDescendants !== undefined && input.activeDescendants >= maxNested) {
		return denyNesting(
			'denied_fanout_limit',
			`Nesting denied: root task tree reached maxNestedRunsPerTask (${input.activeDescendants}/${maxNested}).`,
			input,
			maxDepth,
			maxNested,
		);
	}

	const nextDepth = input.depth + 1;
	return {
		allowed: true,
		reason: 'allowed',
		nextDepth,
		childGetsLease: nextDepth < maxDepth,
		info: buildDecisionInfo(true, 'allowed', input, maxDepth, maxNested),
	};
}

export interface IssueLeaseInput {
	rootTaskId: string;
	taskId: string;
	workerRunId: string;
	parentRunId?: string | null;
	depth: number;
	maxDepth?: number;
	roleType: string | null | undefined;
	route: ExecutionRoute;
	readOnly: boolean;
	activeDescendants?: number;
	maxNestedRunsPerTask?: number;
	ttlMs?: number;
	abortController?: AbortController;
	nowMs?: number;
}

export interface VerifiedLease {
	workerRunId: string;
	rootTaskId: string;
	taskId: string;
	parentRunId: string | null;
	depth: number;
	roleType: string;
	route: ExecutionRoute;
	allowedTools: ReadonlySet<string>;
	issuedAt: number;
	expiresAt: number;
}

export interface IssuedLeaseHandle {
	rawToken: string;
	lease: VerifiedLease;
}

interface StoredLease extends VerifiedLease {
	tokenHash: string;
	abortController?: AbortController;
	childRunIds: Set<string>;
}

/**
 * In-memory registry of capability-based Nesting Leases keyed by SHA-256 token hash.
 * Raw tokens are Ed25519-signed, domain-separated capability tokens returned once at
 * spawn time and never persisted to SQLite or telemetry logs.
 */
export class ActiveLeaseRegistry {
	readonly #capabilityKeys = generateCapabilityKeyPair();
	readonly #byHash = new Map<string, StoredLease>();
	readonly #hashByRunId = new Map<string, string>();
	readonly #abortByRunId = new Map<string, AbortController>();
	readonly #childrenByParentRunId = new Map<string, Set<string>>();

	get size(): number {
		return this.#byHash.size;
	}

	/**
	 * Issues a scoped Nesting Lease only if the spawned worker passes all `orchestrator` + `durable`
	 * + `read_only: false` + `depth < maxDepth` invariants. Returns `null` when denied.
	 */
	issueLease(input: IssueLeaseInput): IssuedLeaseHandle | null {
		const check = assertCanNest({
			depth: input.depth,
			maxDepth: input.maxDepth,
			roleType: input.roleType,
			route: input.route,
			readOnly: input.readOnly,
			activeDescendants: input.activeDescendants,
			maxNestedRunsPerTask: input.maxNestedRunsPerTask,
		});
		if (!check.allowed) {
			return null;
		}

		const nowMs = input.nowMs ?? Date.now();
		const ttlMs = Math.max(1000, input.ttlMs ?? DEFAULT_LEASE_TTL_MS);
		const expiresAt = nowMs + ttlMs;
		const rawToken = signCapabilityToken(
			{
				v: 1,
				jti: randomCapabilityId(),
				sub: input.workerRunId,
				rootTaskId: input.rootTaskId,
				taskId: input.taskId,
				parentRunId: input.parentRunId ?? null,
				depth: input.depth,
				roleType: 'orchestrator',
				route: 'durable',
				allowedTools: [...NESTING_SCOPED_MCP_TOOLS],
				issuedAt: nowMs,
				expiresAt,
			},
			this.#capabilityKeys.privateKey,
		);
		const tokenHash = hashCapabilityToken(rawToken);

		const stored: StoredLease = {
			tokenHash,
			workerRunId: input.workerRunId,
			rootTaskId: input.rootTaskId,
			taskId: input.taskId,
			parentRunId: input.parentRunId ?? null,
			depth: input.depth,
			roleType: 'orchestrator',
			route: 'durable',
			allowedTools: NESTING_SCOPED_MCP_TOOLS,
			issuedAt: nowMs,
			expiresAt,
			abortController: input.abortController,
			childRunIds: new Set(),
		};

		this.#byHash.set(tokenHash, stored);
		this.#hashByRunId.set(input.workerRunId, tokenHash);
		if (input.abortController) {
			this.#abortByRunId.set(input.workerRunId, input.abortController);
		}
		if (input.parentRunId) {
			let siblings = this.#childrenByParentRunId.get(input.parentRunId);
			if (!siblings) {
				siblings = new Set();
				this.#childrenByParentRunId.set(input.parentRunId, siblings);
			}
			siblings.add(input.workerRunId);
			const parentHash = this.#hashByRunId.get(input.parentRunId);
			const parentLease = parentHash ? this.#byHash.get(parentHash) : undefined;
			parentLease?.childRunIds.add(input.workerRunId);
		}

		const {
			tokenHash: _omitHash,
			abortController: _omitCtrl,
			childRunIds: _omitChildren,
			...publicLease
		} = stored;
		return { rawToken, lease: publicLease };
	}

	/** Registers a child run's AbortController under a parent run so parent cancellation cascades. */
	registerAbortHandle(
		workerRunId: string,
		parentRunId: string | null,
		controller: AbortController,
	): void {
		this.#abortByRunId.set(workerRunId, controller);
		if (parentRunId) {
			let siblings = this.#childrenByParentRunId.get(parentRunId);
			if (!siblings) {
				siblings = new Set();
				this.#childrenByParentRunId.set(parentRunId, siblings);
			}
			siblings.add(workerRunId);
		}
	}

	/** Validates a presented `X-Agent-Hub-Run-Token`, pruning expired leases automatically. */
	validateToken(rawToken: string | undefined | null, nowMs = Date.now()): VerifiedLease | null {
		if (!rawToken || !rawToken.trim()) return null;
		const trimmed = rawToken.trim();
		const tokenHash = hashCapabilityToken(trimmed);
		const stored = this.#byHash.get(tokenHash);
		if (!stored) return null;
		if (nowMs >= stored.expiresAt) {
			this.revokeLeaseByRunId(stored.workerRunId);
			return null;
		}
		const claims = verifyCapabilityToken(trimmed, this.#capabilityKeys.publicKey, nowMs);
		if (!claims || claims.sub !== stored.workerRunId || claims.expiresAt !== stored.expiresAt) {
			return null;
		}
		const {
			tokenHash: _omitHash,
			abortController: _omitCtrl,
			childRunIds: _omitChildren,
			...publicLease
		} = stored;
		return publicLease;
	}

	/** Enforces tool allowlisting for requests authenticated by a worker Nesting Lease. */
	isToolAllowed(lease: VerifiedLease, toolName: string): boolean {
		return lease.allowedTools.has(toolName);
	}

	/** Revokes a worker lease by run ID and cascades abort to any active descendant runs. */
	revokeLeaseByRunId(workerRunId: string, cascadeAbort = true): boolean {
		const tokenHash = this.#hashByRunId.get(workerRunId);
		const hadLease = Boolean(tokenHash && this.#byHash.delete(tokenHash));
		this.#hashByRunId.delete(workerRunId);
		this.#abortByRunId.delete(workerRunId);

		const children = this.#childrenByParentRunId.get(workerRunId);
		this.#childrenByParentRunId.delete(workerRunId);
		if (children) {
			for (const childId of children) {
				if (cascadeAbort) {
					const childCtrl = this.#abortByRunId.get(childId);
					if (childCtrl && !childCtrl.signal.aborted) {
						childCtrl.abort();
					}
				}
				this.revokeLeaseByRunId(childId, cascadeAbort);
			}
		}

		for (const [parentId, set] of this.#childrenByParentRunId) {
			set.delete(workerRunId);
			if (set.size === 0 && !this.#hashByRunId.has(parentId)) {
				this.#childrenByParentRunId.delete(parentId);
			}
		}

		return hadLease;
	}

	clear(): void {
		this.#byHash.clear();
		this.#hashByRunId.clear();
		this.#abortByRunId.clear();
		this.#childrenByParentRunId.clear();
	}
}

export const defaultLeaseRegistry = new ActiveLeaseRegistry();
