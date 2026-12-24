// --- Claude Stream JSON Parser ---

export interface ClaudeStreamState {
	sawDelta: boolean;
	sawAssistant: boolean;
	nativeSessionId: string | null;
}

export function parseClaudeStreamLine(line: string, state: ClaudeStreamState): string {
	let obj: Record<string, unknown>;
	try {
		obj = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return '';
	}
	if (typeof obj.session_id === 'string' && obj.session_id) {
		state.nativeSessionId = obj.session_id;
	}
	const event = obj.event as Record<string, unknown> | undefined;
	const eventDelta = event?.delta as Record<string, unknown> | undefined;
	if (
		obj.type === 'stream_event'
		&& event?.type === 'content_block_delta'
		&& typeof eventDelta?.text === 'string'
	) {
		state.sawDelta = true;
		return eventDelta.text;
	}
	const delta = obj.delta as Record<string, unknown> | undefined;
	if (obj.type === 'content_block_delta' && typeof delta?.text === 'string') {
		state.sawDelta = true;
		return delta.text;
	}
	const message = obj.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
	if (!state.sawDelta && obj.type === 'assistant' && Array.isArray(message?.content)) {
		const text = message.content
			.filter((b) => b?.type === 'text' && typeof b.text === 'string')
			.map((b) => b.text ?? '')
			.join('');
		if (text) {
			state.sawAssistant = true;
			return text;
		}
	}
	if (
		!state.sawDelta
		&& !state.sawAssistant
		&& obj.type === 'result'
		&& typeof obj.result === 'string'
	) {
		return obj.result;
	}
	return '';
}
