import { afterEach, it, mock } from 'node:test';
import { strict as assert } from 'node:assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApiProvider } from '../src/providers/simperium-api.ts';
import { registerReadTools } from '../src/tools/read.ts';
import { registerWriteTools } from '../src/tools/write.ts';
import { GetNoteOutputSchema } from '../src/tools/results.ts';
import type { ToolRegistrationContext } from '../src/tools/common.ts';
import { captureFetch, useEnvVar } from './helpers/general.ts';
import { emptyIndexResponse, isNotePost, isRawNoteGet, notePostResponse, rawNoteResponse } from './helpers/simperium.ts';

useEnvVar('SIMPLENOTE_TOKEN', 'test-token');
afterEach(() => mock.restoreAll());

it('get_note after a completed update_note does not reuse an older in-flight snapshot', { timeout: 3000 }, async () => {
	let currentContent = 'Original note';
	let indexCalls = 0;
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => { markStarted = resolve; });
	let releaseRead!: (response: Response) => void;
	const pending = new Promise<Response>((resolve) => { releaseRead = resolve; });
	const indexResponse = () => Response.json({
		index: [{ id: 'note-1', d: { content: currentContent, tags: [], deleted: false } }],
	});
	const oldResponse = indexResponse();
	captureFetch((url, init) => {
		if (url.includes('/note/index')) {
			if (++indexCalls === 1) {
				markStarted();
				return pending;
			}
			return indexResponse();
		}
		if (url.includes('/tag/index')) return emptyIndexResponse();
		if (isNotePost(init?.method)) {
			currentContent = JSON.parse(String(init?.body)).content;
			return notePostResponse(2);
		}
		if (isRawNoteGet(url, init?.method)) {
			return rawNoteResponse({ content: currentContent }, { version: 1 });
		}
		throw new Error('Unexpected test request');
	});

	const server = new McpServer({ name: 'cache-test-server', version: '1.0.0' });
	const client = new Client({ name: 'cache-test-client', version: '1.0.0' });
	const context: ToolRegistrationContext = {
		server,
		provider: createApiProvider(),
		trackedTool: (_name, handler) => async (...args) => handler(...args),
	};
	registerReadTools(context);
	registerWriteTools(context);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const oldRead = client.callTool({ name: 'get_note', arguments: { id: 'note-1' } });
		await started;
		try {
			const updated = await client.callTool({
				name: 'update_note', arguments: { id: 'note-1', content: 'Updated note' },
			});
			assert.notEqual(updated.isError, true);
		} finally {
			releaseRead(oldResponse);
			await oldRead;
		}
		const result = await client.callTool({ name: 'get_note', arguments: { id: 'note-1' } });
		assert.notEqual(result.isError, true);
		const output = GetNoteOutputSchema.parse(result.structuredContent);
		assert.equal(output.note.content, 'Updated note');
		assert.equal(indexCalls, 2);
	} finally {
		await client.close();
		await server.close();
	}
});
