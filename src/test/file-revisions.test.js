import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { FileRevisions } from '../main/file-revisions.js';

const original = Buffer.from('<mxfile><diagram name="original"/></mxfile>');
const edited = Buffer.from('<mxfile><diagram name="edited"/></mxfile>');
const other = Buffer.from('<mxfile><diagram name="other window"/></mxfile>');

async function fixture(t)
{
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'drawio-revisions-')));
	t.after(() => fs.rm(root, {recursive: true, force: true}));
	const file = path.join(root, 'diagram.drawio');
	await fs.writeFile(file, original);
	const io = Object.create(fs);
	const historyRoot = path.join(root, 'history');
	const store = new FileRevisions({historyRoot, io});
	const expected = (await store.snapshot(file)).stat;
	const authorize = async () => file;
	const save = (options = {}) => store.save({data: edited, expected, authorize, ...options});
	const revisions = async () => (await fs.readdir(store.historyDirectory(file))).sort()
		.map(name => path.join(store.historyDirectory(file), name));
	return {root, file, io, store, expected, save, revisions, historyRoot};
}

function gate()
{
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return {promise, resolve};
}

test('two windows with the same base retain both proposals but only one can save', async (t) =>
{
	const f = await fixture(t);
	const first = f.save();
	const second = f.save({data: other});
	const results = await Promise.allSettled([first, second]);
	assert.equal(results[0].status, 'fulfilled');
	assert.equal(results[1].reason.message, 'conflict');
	assert.deepEqual(await fs.readFile(f.file), edited);
	const history = await f.revisions();
	assert.equal(history.length, 2);
	assert.deepEqual(await fs.readFile(path.join(history[0], 'before.drawio')), original);
	assert.deepEqual(await fs.readFile(path.join(history[0], 'candidate.drawio')), edited);
	assert.deepEqual(await fs.readFile(path.join(history[1], 'candidate.drawio')), other);
	await fs.access(path.join(history[0], 'committed.json'));
	await fs.access(path.join(history[1], 'conflict.json'));
	assert.equal(f.store.queues.size, 0);
	// A rejected save must release the queue for a newly based save.
	await f.save({data: other, expected: results[0].value});
	assert.deepEqual(await fs.readFile(f.file), other);
});

test('same timestamps and size cannot hide different bytes', async (t) =>
{
	const f = await fixture(t);
	const replacement = Buffer.from(original.toString().replace('original', 'external'));
	await fs.writeFile(f.file, replacement);
	// Simulate a filesystem / sync client that reports unchanged metadata.
	f.io.stat = async (file) => file === f.file ? f.expected : fs.stat(file);
	await assert.rejects(f.save(), /conflict/);
	assert.deepEqual(await fs.readFile(f.file), replacement);
});

test('an external write during staging is detected without retrying over it', async (t) =>
{
	const f = await fixture(t);
	await assert.rejects(f.save({backup: () => fs.writeFile(f.file, other)}), /conflict/);
	assert.deepEqual(await fs.readFile(f.file), other);
	const [history] = await f.revisions();
	assert.deepEqual(await fs.readFile(path.join(history, 'candidate.drawio')), edited);
	assert.deepEqual((await fs.readdir(f.root)).sort(), ['diagram.drawio', 'history']);
	await assert.rejects(fs.access(path.join(history, 'committed.json')), {code: 'ENOENT'});
});

test('explicit overwrite preserves the current on-disk revision', async (t) =>
{
	const f = await fixture(t);
	await fs.writeFile(f.file, other);
	await f.save({overwrite: true});
	const [history] = await f.revisions();
	assert.deepEqual(await fs.readFile(path.join(history, 'before.drawio')), other);
	assert.deepEqual(await fs.readFile(f.file), edited);
});

test('an overwrite queued before an earlier save commits cannot erase that save', async (t) =>
{
	const f = await fixture(t);
	const entered = gate(), release = gate(), captured = gate();
	const first = f.save({backup: async () => { entered.resolve(); await release.promise; }});
	await entered.promise;
	const snapshot = f.store.snapshot.bind(f.store);
	f.store.snapshot = async (file) =>
	{
		const value = await snapshot(file);
		captured.resolve();
		return value;
	};
	const second = f.save({data: other, overwrite: true});
	const rejected = assert.rejects(second, /conflict/);
	await captured.promise;
	release.resolve();
	await first;
	await rejected;
	assert.deepEqual(await fs.readFile(f.file), edited);
});

test('deleting the original is a conflict, and a new Save As still works', async (t) =>
{
	const f = await fixture(t);
	await fs.unlink(f.file);
	await assert.rejects(f.save(), /conflict/);
	await assert.rejects(fs.access(f.file), {code: 'ENOENT'});
	await f.save({expected: null});
	assert.deepEqual(await fs.readFile(f.file), edited);
});

test('read descriptors belong to each window and to the bytes it read', async (t) =>
{
	const f = await fixture(t);
	const windowA = {}, windowB = {};
	const readA = await f.store.snapshot(f.file);
	f.store.rememberRead(windowA, f.file, readA);
	await f.save();
	const readB = await f.store.snapshot(f.file);
	f.store.rememberRead(windowB, f.file, readB);
	const statA = await f.store.descriptor(windowA, f.file);
	const statB = await f.store.descriptor(windowB, f.file);
	assert.equal(statA.drawioRevision, readA.stat.drawioRevision);
	assert.equal(statB.drawioRevision, readB.stat.drawioRevision);
	await assert.rejects(f.save({expected: statA}), /conflict/);
	await f.save({expected: statB, data: other});
});

test('overlapping legacy reads cannot pair old bytes with a newer base', async (t) =>
{
	const f = await fixture(t);
	const owner = {};
	f.store.rememberRead(owner, f.file, await f.store.snapshot(f.file));
	await f.save();
	f.store.rememberRead(owner, f.file, await f.store.snapshot(f.file));
	const first = await f.store.descriptor(owner, f.file);
	const second = await f.store.descriptor(owner, f.file);
	await assert.rejects(f.save({expected: first}), /conflict/);
	await assert.rejects(f.save({expected: second}), /conflict/);
	assert.deepEqual(await fs.readFile(f.file), edited);
});

for (const failure of ['write', 'rename', 'history'])
{
	test(failure + ' failure keeps the original intact and releases the queue', async (t) =>
	{
		const f = await fixture(t);
		if (failure === 'rename') f.io.rename = async () => { throw new Error('disk failure'); };
		if (failure === 'history') f.io.mkdir = async () => { throw new Error('disk failure'); };
		if (failure === 'write')
		{
			f.io.open = async (name, ...args) =>
			{
				const handle = await fs.open(name, ...args);
				if (path.basename(name).startsWith('.drawio-save-'))
				{
					handle.writeFile = async () => { throw new Error('disk failure'); };
				}
				return handle;
			};
		}
		await assert.rejects(f.save(), /disk failure/);
		assert.deepEqual(await fs.readFile(f.file), original);
		assert.equal(f.store.queues.size, 0);
		assert.equal((await fs.readdir(f.root)).some(name => name.startsWith('.drawio-save-')), false);
	});
}

test('binary saves and history keep exact bytes; disabling backups creates no history', async (t) =>
{
	const f = await fixture(t);
	const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 128]);
	const stat = await f.save({data: binary, history: false});
	assert.deepEqual(await fs.readFile(f.file), binary);
	await assert.rejects(fs.access(f.historyRoot), {code: 'ENOENT'});
	await f.save({expected: stat});
	const [history] = await f.revisions();
	assert.deepEqual(await fs.readFile(path.join(history, 'before.drawio')), binary);
});

test('canonical aliases share a queue and preserve the symlink', async (t) =>
{
	const f = await fixture(t);
	const alias = path.join(f.root, 'alias.drawio');
	try { await fs.symlink(f.file, alias); }
	catch (e)
	{
		if (e.code === 'EPERM') return t.skip('symlinks require Windows Developer Mode');
		throw e;
	}
	const results = await Promise.allSettled([
		f.save(), f.save({data: other, authorize: () => fs.realpath(alias)})
	]);
	assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
	assert.equal(results.find(r => r.status === 'rejected').reason.message, 'conflict');
	assert.equal((await fs.lstat(alias)).isSymbolicLink(), true);
});

test('changing the authorized target during staging aborts the save', async (t) =>
{
	const f = await fixture(t);
	let target = f.file;
	await assert.rejects(f.save({authorize: async () => target,
		backup: async () => { target = path.join(f.root, 'elsewhere'); }}), /conflict/);
	assert.deepEqual(await fs.readFile(f.file), original);
	await assert.rejects(fs.access(target), {code: 'ENOENT'});
});

test('hard links require Save As rather than silently losing shared identity', async (t) =>
{
	const f = await fixture(t);
	await fs.link(f.file, path.join(f.root, 'hard-link.drawio'));
	await assert.rejects(f.save({overwrite: true}), /Save As.*hard-linked/);
	assert.deepEqual(await fs.readFile(f.file), original);
});

test('a new writer after rename is reported as conflict, never automatically overwritten', async (t) =>
{
	const f = await fixture(t);
	f.io.rename = async (from, to) =>
	{
		await fs.rename(from, to);
		await fs.writeFile(to, other);
	};
	await assert.rejects(f.save(), /conflict/);
	assert.deepEqual(await fs.readFile(f.file), other);
});
