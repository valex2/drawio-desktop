import { promises as fs, constants } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';

const hash = (data) => createHash('sha256').update(data).digest('hex');
const conflict = () => new Error('conflict');
const identityFields = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];

function sameStat(a, b)
{
	return a == null || b == null ? a === b :
		identityFields.every((key) => a[key] === b[key]);
}

export function matchesRevision(expected, actual)
{
	if (expected == null || actual == null) return expected === actual;
	if (expected.drawioRevision != null)
	{
		return expected.drawioRevision === actual.drawioRevision && sameStat(expected, actual);
	}

	// Descriptors from older editor windows have no content fingerprint.
	return identityFields.every((key) => expected[key] == null || expected[key] === actual[key]);
}

// Main-process only. A rejected operation must not poison the next queued save.
export class FileRevisions
{
	constructor({historyRoot, io = fs})
	{
		this.historyRoot = historyRoot;
		this.io = io;
		this.queues = new Map();
		this.reads = new WeakMap();
	}

	enqueue(file, operation)
	{
		const previous = this.queues.get(file) || Promise.resolve();
		const result = previous.then(operation);
		const tail = result.then(() => {}, () => {});
		this.queues.set(file, tail);
		tail.then(() =>
		{
			if (this.queues.get(file) === tail) this.queues.delete(file);
		});
		return result;
	}

	async snapshot(file)
	{
		let before;
		try
		{
			before = await this.io.stat(file);
		}
		catch (e)
		{
			if (e.code === 'ENOENT') return null;
			throw e;
		}
		const data = await this.io.readFile(file);
		const after = await this.io.stat(file);
		if (!sameStat(before, after)) throw conflict();
		return {data, stat: {...after, drawioRevision: hash(data)}};
	}

	// Keep the descriptor paired with the bytes that this window actually read.
	// The editor asks for fileStat in a separate IPC message after reading data.
	rememberRead(owner, file, snapshot)
	{
		if (owner == null) return;
		let reads = this.reads.get(owner);
		if (reads == null)
		{
			reads = new Map();
			this.reads.set(owner, reads);
		}
		const pending = reads.get(file);
		reads.set(file, pending == null ? {stat: snapshot.stat, count: 1} :
			{...pending, count: pending.count + 1, overlapping: true});
	}

	async descriptor(owner, file)
	{
		const reads = owner == null ? null : this.reads.get(owner);
		if (reads?.has(file))
		{
			const pending = reads.get(file);
			if (--pending.count === 0) reads.delete(file);
			// The legacy IPC protocol has no read ID in fileStat. If reads
			// overlap, fail closed instead of pairing old bytes with a new base.
			return pending.overlapping ? {...pending.stat, drawioRevision: 'unpaired-read'} : pending.stat;
		}
		const snapshot = await this.snapshot(file);
		if (snapshot == null) throw Object.assign(new Error('File no longer exists'), {code: 'ENOENT'});
		return snapshot.stat;
	}

	historyDirectory(file)
	{
		return path.join(this.historyRoot, hash(file));
	}

	async record(file, before, data, overwrite)
	{
		const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
		const directory = path.join(this.historyDirectory(file), id);
		await this.io.mkdir(directory, {recursive: true, mode: 0o700});
		const ext = /\.[a-z0-9]{1,12}$/i.exec(file)?.[0].toLowerCase() || '.drawio';
		const write = async (name, contents) =>
		{
			const handle = await this.io.open(path.join(directory, name), 'wx', 0o600);
			try
			{
				await handle.writeFile(contents);
				await handle.sync();
				await handle.chmod(0o400);
			}
			finally
			{
				await handle.close();
			}
		};
		if (before != null) await write('before' + ext, before.data);
		await write('candidate' + ext, data);
		await write('prepared.json', JSON.stringify({
			version: 1, id, path: file, overwrite: Boolean(overwrite),
			before: before?.stat.drawioRevision ?? null, candidate: hash(data)
		}, null, 2) + '\n');
		return write;
	}

	// `authorize` revalidates the selected path and returns its canonical target.
	// Serialize the whole check/backup/replace transaction, not just the write.
	async save({data, expected, overwrite = false, history = true,
		authorize, backup = async () => {}})
	{
		const canonical = await authorize();
		// Capture the state when an explicit overwrite / Save As is requested.
		// It must not silently overwrite another save that finishes in the queue.
		// Convert rejection to a value now to avoid an unhandled queued promise.
		const requested = this.snapshot(canonical).then(value => ({value}), error => ({error}));
		return this.enqueue(canonical, async () =>
		{
			const request = await requested;
			if (request.error) throw request.error;
			if (await authorize() !== canonical) throw conflict();
			const before = await this.snapshot(canonical);
			const base = overwrite || expected == null ? request.value?.stat ?? null : expected;
			const record = history ? await this.record(canonical, before, data, overwrite) : null;
			if (!matchesRevision(base, before?.stat ?? null))
			{
				if (record != null) await record('conflict.json', '{"reason":"stale revision"}\n');
				throw conflict();
			}
			if (before != null)
			{
				// Atomic replacement cannot preserve hard-link identity or ACLs.
				if (before.stat.nlink > 1) throw new Error('Save As is required for hard-linked files');
				await this.io.access(canonical, constants.W_OK);
			}
			const temporary = path.join(path.dirname(canonical), '.drawio-save-' + randomUUID() + '.tmp');
			let handle;
			let created = false;
			try
			{
				if (before != null) await backup(before.data);
				handle = await this.io.open(temporary, 'wx', 0o600);
				created = true;
				await handle.writeFile(data);
				await handle.chmod(before == null ? 0o600 : before.stat.mode & 0o777);
				await handle.sync();
				await handle.close();
				handle = null;
				if (await authorize() !== canonical) throw conflict();
				const current = await this.snapshot(canonical);
				if (!matchesRevision(before?.stat ?? null, current?.stat ?? null)) throw conflict();
				// There is no portable filesystem compare-and-swap against external
				// processes. They must coordinate; do not claim this closes that race.
				await this.io.rename(temporary, canonical);
				created = false;
				const saved = await this.snapshot(canonical);
				if (saved == null || !saved.data.equals(data)) throw conflict();
				if (record != null)
				{
					await record('committed.json', JSON.stringify({
						at: new Date().toISOString(), revision: saved.stat.drawioRevision
					}) + '\n');
				}
				return saved.stat;
			}
			finally
			{
				try { await handle?.close(); }
				finally
				{
					if (created) await this.io.unlink(temporary).catch(() => {});
				}
			}
		});
	}
}
