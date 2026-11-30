import assert from 'node:assert/strict';

// Fixtures own their Agent registration; fresh installations only seed Manager and Wiki.
async function registerConnectorFixture(base, agent) {
	const response = await fetch(`${base}/api/agents`, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ description: 'Installed protocol fixture', enabled: true, ...agent }),
	});
	const result = await response.json();
	assert.equal(response.status, 200, JSON.stringify(result));
}

export async function registerPiWorkerFixture(base) {
	await registerConnectorFixture(base, { name: 'pi-b',
		connector: { extensionId: 'pi', connectorId: 'pi', transport: 'sdk', config: {} } });
}

export async function registerCodexFixture(base, command = 'codex') {
	await registerConnectorFixture(base, { name: 'codex',
		connector: { extensionId: 'codex', connectorId: 'codex', transport: 'spawn', config: { command } } });
}

export async function registerPuddingClawFixture(base, command = 'puddingclaw') {
	await registerConnectorFixture(base, { name: 'puddingclaw',
		connector: { extensionId: 'puddingclaw', connectorId: 'puddingclaw', transport: 'spawn', config: { command } } });
}
