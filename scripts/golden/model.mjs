// Deterministic OpenAI-compatible model for golden runs. Echoes any codeword found anywhere in the conversation;
// if the last user message contains RUN:<cmd>, it asks for that shell command once, then reports its output.
import http from 'node:http';
const port = Number(process.argv[2] ?? 4555),
	delay = Number(process.env.MOCK_DELAY ?? 0);
const txt = (c) =>
	typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('') : '';
http
	.createServer((q, s) => {
		let b = '';
		q.on('data', (d) => (b += d));
		q.on('end', async () => {
			if (q.url.includes('/v1/messages')) {
				if (q.url.includes('count_tokens')) {
					s.setHeader('content-type', 'application/json');
					return s.end('{"input_tokens":10}');
				}
				const r = JSON.parse(b),
					m = r.messages,
					flat = (c) =>
						typeof c === 'string'
							? c
							: (c ?? [])
									.map((p) => p.text ?? (p.type === 'tool_result' ? flat(p.content) : ''))
									.join('\n');
				const all = m.map((x) => flat(x.content)).join('\n'),
					lastC = m[m.length - 1].content,
					isRes = Array.isArray(lastC) && lastC.some((p) => p.type === 'tool_result');
				const users = m
						.filter(
							(x) =>
								x.role === 'user'
								&& !(Array.isArray(x.content) && x.content.some((p) => p.type === 'tool_result')),
						)
						.map((x) => flat(x.content)),
					run = (users[users.length - 1] ?? '').match(/RUN:(.+)/),
					bash = (r.tools ?? []).find((t) => t.name === 'Bash');
				if (delay) await new Promise((z) => setTimeout(z, delay));
				const useTool = run && bash && !isRes,
					text = isRes
						? 'TOOL:' + flat(lastC).slice(0, 400)
						: 'WORDS:' + [...new Set(all.match(/KOLIBRI-\d+/g) ?? [])].join(',');
				const block = useTool
					? {
							type: 'tool_use',
							id: 'toolu_' + Date.now(),
							name: 'Bash',
							input: { command: run[1], description: 'golden step' },
						}
					: { type: 'text', text };
				const msg = {
					id: 'msg_' + Date.now(),
					type: 'message',
					role: 'assistant',
					model: r.model,
					content: [block],
					stop_reason: useTool ? 'tool_use' : 'end_turn',
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 5 },
				};
				if (!r.stream) {
					s.setHeader('content-type', 'application/json');
					return s.end(JSON.stringify(msg));
				}
				s.setHeader('content-type', 'text/event-stream');
				const ev = (t, d) => s.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
				ev('message_start', { message: { ...msg, content: [], stop_reason: null } });
				ev('content_block_start', {
					index: 0,
					content_block: useTool ? { ...block, input: {} } : { type: 'text', text: '' },
				});
				ev('content_block_delta', {
					index: 0,
					delta: useTool
						? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
						: { type: 'text_delta', text },
				});
				ev('content_block_stop', { index: 0 });
				ev('message_delta', {
					delta: { stop_reason: msg.stop_reason, stop_sequence: null },
					usage: { output_tokens: 5 },
				});
				ev('message_stop', {});
				return s.end();
			}
			if (!q.url.includes('chat/completions')) {
				s.setHeader('content-type', 'application/json');
				return s.end(JSON.stringify({ object: 'list', data: [{ id: 'mock', object: 'model' }] }));
			}
			const r = JSON.parse(b);
			const m = r.messages;
			const last = m[m.length - 1];
			const lastUser = m.toReversed().find((x) => x.role === 'user');
			const all = m.map((x) => txt(x.content)).join('\n');
			const run = txt(lastUser?.content).match(/RUN:(.+?)(?:"|$)/m);
			const tool = (r.tools ?? [])
				.map((t) => t.function.name)
				.find((n) => /^(bash|shell|execute)$/.test(n));
			if (delay) await new Promise((z) => setTimeout(z, delay));
			let delta,
				fin = 'stop';
			if (run && tool && last.role !== 'tool') {
				delta = {
					role: 'assistant',
					tool_calls: [
						{
							index: 0,
							id: 'call_' + Date.now(),
							type: 'function',
							function: {
								name: tool,
								arguments: JSON.stringify({ command: run[1], description: 'golden step' }),
							},
						},
					],
				};
				fin = 'tool_calls';
			} else if (last.role === 'tool')
				delta = { role: 'assistant', content: 'TOOL:' + txt(last.content).slice(0, 400) };
			else
				delta = {
					role: 'assistant',
					content: 'WORDS:' + [...new Set(all.match(/KOLIBRI-\d+/g) ?? [])].join(','),
				};
			const base = {
					id: 'c1',
					object: r.stream ? 'chat.completion.chunk' : 'chat.completion',
					created: 1,
					model: 'mock',
				},
				usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
			if (!r.stream) {
				s.setHeader('content-type', 'application/json');
				return s.end(
					JSON.stringify({
						...base,
						choices: [{ index: 0, message: delta, finish_reason: fin }],
						usage,
					}),
				);
			}
			s.setHeader('content-type', 'text/event-stream');
			s.write(
				`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
			);
			s.write(
				`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: fin }], usage })}\n\n`,
			);
			s.end('data: [DONE]\n\n');
		});
	})
	.listen(port, '127.0.0.1', () => console.log('mock on ' + port));
