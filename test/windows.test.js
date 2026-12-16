/* eslint no-shadow: ["error", {"allow": ["t"]}] -- Nested node:test contexts use the same conventional name. */
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {test} from 'node:test';

const {execa: realExeca} = await import('execa');

test('Windows speech backend', async t => {
	const calls = [];
	let shouldExecute = false;

	t.mock.module('execa', {
		namedExports: {
			execa(command, arguments_, options) {
				calls.push({command, arguments_, options});
				return shouldExecute
					? realExeca(command, arguments_, options)
					: Promise.resolve({exitCode: 0, stdout: '', stderr: ''});
			},
		},
	});

	const {say} = await import('../distribution/source/backends/windows.js');

	await t.test('passes all caller values as JSON, not PowerShell source', async t => {
		const text = 'Quotes: \' " \u{2018} \u{2019} \u{201C} \u{201D}; $() `\nUnicode: \u{4F60}\u{597D} \u{1F30D}';
		const voice = 'Voice \u{2019}; $(not-a-command)';
		const outputFile = 'speech \u{2019}; $(not-a-command).wav';
		await say(text, {
			voice,
			rate: -2,
			volume: 42,
			outputFile,
			skipRunningCheck: true,
		});

		const {command, arguments_, options} = calls.at(-1);
		t.assert.strictEqual(command, 'powershell.exe');
		t.assert.deepStrictEqual(JSON.parse(options.input), {
			text,
			voice,
			rate: -2,
			volume: 42,
			outputFile: path.resolve(outputFile),
		});
		t.assert.ok([text, voice, outputFile].every(value => !arguments_.join('\n').includes(value)));

		await say('Different text', {skipRunningCheck: true});
		t.assert.deepStrictEqual(calls.at(-1).arguments_, arguments_);
		t.assert.deepStrictEqual(JSON.parse(calls.at(-1).options.input), {text: 'Different text'});
	});

	await t.test('rejects invalid numeric options before starting a process', async t => {
		const initialCalls = calls.length;
		await Promise.all([-11, 11, 0.5, NaN, Infinity, '0; unexpected'].map(
			rate => t.assert.rejects(say('Hello', {rate, skipRunningCheck: true}), /rate/v),
		));
		await Promise.all([-1, 101, 0.5, NaN, Infinity, '100; unexpected'].map(
			volume => t.assert.rejects(say('Hello', {volume, skipRunningCheck: true}), /volume/v),
		));
		t.assert.strictEqual(calls.length, initialCalls);
	});

	await t.test('preserves zero and numeric boundary options', async t => {
		const initialCalls = calls.length;
		const cases = [{rate: -10, volume: 0}, {rate: 0, volume: 100}, {rate: 10, volume: 50}];
		await Promise.all(cases.map(options => say('Hello', {...options, skipRunningCheck: true})));
		t.assert.deepStrictEqual(
			calls.slice(initialCalls).map(call => JSON.parse(call.options.input)),
			cases.map(options => ({text: 'Hello', ...options})),
		);
	});

	// These tests exercise Windows PowerShell, which is not available on the other CI runners.

	await t.test('PowerShell receives Unicode strings literally through stdin', {skip: process.platform !== 'win32'}, async t => {
		const text = 'Quotes: \' " \u{2018} \u{2019} \u{201C} \u{201D}; $() `\r\nUnicode: \u{4F60}\u{597D} \u{1F30D}';
		const voice = 'Voice \u{2019}; $(not-a-command)';
		const outputFile = 'speech \u{2019}; $(not-a-command).wav';
		await say(text, {
			voice,
			rate: 0,
			volume: 0,
			outputFile,
			skipRunningCheck: true,
		});
		const call = calls.at(-1);
		const script = call.arguments_.at(-1);
		/* eslint-disable unicorn/no-incorrect-template-string-interpolation -- This template contains PowerShell member access. */
		const stub = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Add-Type {}
function New-Object {
	$synthesizer = [PSCustomObject]@{Rate = 1; Volume = 1}
	$synthesizer | Add-Member ScriptMethod SelectVoice { param($value) $script:receivedVoice = $value }
	$synthesizer | Add-Member ScriptMethod SetOutputToWaveFile { param($value) $script:receivedOutput = $value }
	$synthesizer | Add-Member ScriptMethod Speak {
		param($value)
		@{text = $value; voice = $script:receivedVoice; outputFile = $script:receivedOutput; rate = $this.Rate; volume = $this.Volume} | ConvertTo-Json -Compress
	}
	$synthesizer | Add-Member ScriptMethod Dispose {}
	return $synthesizer
}
`;
		/* eslint-enable unicorn/no-incorrect-template-string-interpolation */
		const {stdout} = await realExeca(call.command, [...call.arguments_.slice(0, -1), `${stub}\n${script}`], call.options);
		t.assert.deepStrictEqual(JSON.parse(stdout), {
			text,
			voice,
			outputFile: path.resolve(outputFile),
			rate: 0,
			volume: 0,
		});
	});

	await t.test('writes a WAV file without playing audio', {skip: process.platform !== 'win32'}, async t => {
		const directory = await mkdtemp(path.join(tmpdir(), 'native-say-test-'));
		t.after(async () => {
			shouldExecute = false;
			await rm(directory, {recursive: true, force: true});
		});
		shouldExecute = true;
		const outputFile = path.join(directory, 'speech \u{2019} \u{4F60}\u{597D}.wav');
		await say('Hello from native say.', {
			rate: 0,
			volume: 0,
			outputFile,
			skipRunningCheck: true,
		});
		const wave = await readFile(outputFile);
		t.assert.strictEqual(wave.toString('ascii', 0, 4), 'RIFF');
		t.assert.strictEqual(wave.toString('ascii', 8, 12), 'WAVE');
		t.assert.ok(wave.length > 44);
	});
});
